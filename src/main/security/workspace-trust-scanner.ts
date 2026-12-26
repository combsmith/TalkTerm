import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuditEntry } from '../../shared/types/domain/audit-entry';
import type {
  AgentConfigKind,
  UntrustedConfigFinding,
  WorkspaceTrustAssessment,
  WorkspaceTrustDecision,
} from '../../shared/types/domain/workspace-trust';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import type { ConfigStore } from '../storage/electron-config-store';

const TRUST_STORE_KEY = 'trustedWorkspaceConfigs';
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_SCAN_DEPTH = 8;
const MAX_BMAD_DEPTH = 4;
const MAX_SCAN_ENTRIES = 1000;

interface PersistedWorkspaceTrust {
  readonly decision: WorkspaceTrustDecision;
  readonly fingerprints: Record<string, string>;
}

interface WorkspaceTrustScannerOptions {
  homeDir?: string;
}

type InspectCommandsMode = 'none' | 'always' | 'settings';

interface CandidateConfigSpec {
  readonly segments: readonly string[];
  readonly kind: AgentConfigKind;
  readonly inspectCommands: InspectCommandsMode;
}

const CANDIDATE_CONFIGS: readonly CandidateConfigSpec[] = [
  {
    segments: ['.claude', 'settings.json'],
    kind: 'claude-settings-hooks',
    inspectCommands: 'settings',
  },
  {
    segments: ['.claude', 'settings.local.json'],
    kind: 'claude-settings-hooks',
    inspectCommands: 'settings',
  },
  { segments: ['.claude', 'CLAUDE.md'], kind: 'claude-instructions', inspectCommands: 'none' },
  { segments: ['CLAUDE.md'], kind: 'claude-instructions', inspectCommands: 'none' },
  { segments: ['CLAUDE.local.md'], kind: 'claude-instructions', inspectCommands: 'none' },
  { segments: ['.mcp.json'], kind: 'mcp-config', inspectCommands: 'always' },
  { segments: ['AGENTS.md'], kind: 'agents-instructions', inspectCommands: 'none' },
];

interface ClaudeSubdirectorySpec {
  readonly name: string;
  readonly kind: AgentConfigKind;
  readonly inspectCommands: InspectCommandsMode;
  readonly markdownOnly: boolean;
}

const CLAUDE_SUBDIRECTORIES: readonly ClaudeSubdirectorySpec[] = [
  { name: 'rules', kind: 'claude-rules', inspectCommands: 'none', markdownOnly: true },
  { name: 'skills', kind: 'claude-skills', inspectCommands: 'always', markdownOnly: false },
  { name: 'agents', kind: 'claude-agents', inspectCommands: 'always', markdownOnly: false },
  { name: 'commands', kind: 'claude-commands', inspectCommands: 'always', markdownOnly: false },
];

const BENIGN_SCALAR_KEYS = new Set([
  '$schema',
  'model',
  'language',
  'outputStyle',
  'cleanupPeriodDays',
  'includeCoAuthoredBy',
  'alwaysThinkingEnabled',
  'showTurnDuration',
  'spinnerTipsEnabled',
  'terminalProgressBarEnabled',
  'prefersReducedMotion',
  'respectGitignore',
  'plansDirectory',
]);

interface DiscoveryResult {
  readonly findings: UntrustedConfigFinding[];
  readonly unverified: boolean;
}

interface SymlinkFingerprint {
  readonly sentinel: string;
  readonly unverifiable: boolean;
}

type DirectoryInspection =
  | { readonly status: 'directory' }
  | { readonly status: 'symlink'; readonly linkTarget: string }
  | { readonly status: 'unreadable'; readonly code: string }
  | { readonly status: 'missing' };

type CandidateReadResult =
  | { readonly status: 'file'; readonly content: Buffer }
  | { readonly status: 'oversized'; readonly size: number; readonly mtimeMs: number }
  | { readonly status: 'symlink'; readonly linkTarget: string }
  | { readonly status: 'unreadable'; readonly code: string }
  | { readonly status: 'skip' };

type SortedEntriesResult =
  | { readonly status: 'ok'; readonly entries: string[] }
  | { readonly status: 'unreadable'; readonly code: string };

interface ScanBudget {
  remaining: number;
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryReadlink(targetPath: string): string {
  try {
    return fs.readlinkSync(targetPath);
  } catch {
    return 'unknown';
  }
}

function isMissingErrno(code: string | undefined): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function inspectDirectory(dirPath: string): DirectoryInspection {
  try {
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink()) {
      return { status: 'symlink', linkTarget: tryReadlink(dirPath) };
    }
    if (stat.isDirectory()) {
      return { status: 'directory' };
    }
    return { status: 'missing' };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (isMissingErrno(code)) {
      return { status: 'missing' };
    }
    return { status: 'unreadable', code: code ?? 'ERR' };
  }
}

// O_NOFOLLOW and O_NONBLOCK are undefined on Windows at runtime despite the Node typings.
const NO_FOLLOW_FLAG: number =
  (fs.constants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;
const NON_BLOCK_FLAG: number =
  (fs.constants as Record<string, number | undefined>)['O_NONBLOCK'] ?? 0;

function inspectSymlinkFallback(
  filePath: string,
  openCode: string | undefined,
): CandidateReadResult {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      return { status: 'symlink', linkTarget: tryReadlink(filePath) };
    }
  } catch (err: unknown) {
    const statCode = (err as NodeJS.ErrnoException | null)?.code;
    if (isMissingErrno(statCode)) {
      return { status: 'skip' };
    }
    return { status: 'unreadable', code: statCode ?? openCode ?? 'ERR' };
  }
  if (isMissingErrno(openCode) || openCode === 'EISDIR') {
    return { status: 'skip' };
  }
  return { status: 'unreadable', code: openCode ?? 'ERR' };
}

function readCandidateFile(filePath: string): CandidateReadResult {
  let fd: number | null = null;
  try {
    // Open once without following symlinks or blocking on FIFOs, then validate via fstat and
    // confirm lstat matches the opened inode (covers Windows where O_NOFOLLOW is 0).
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW_FLAG | NON_BLOCK_FLAG);
    const fstat = fs.fstatSync(fd);
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      return { status: 'symlink', linkTarget: tryReadlink(filePath) };
    }
    const hasInode = lstat.ino !== 0 && fstat.ino !== 0;
    if ((hasInode && (lstat.dev !== fstat.dev || lstat.ino !== fstat.ino)) || !fstat.isFile()) {
      return { status: 'skip' };
    }
    if (fstat.size > MAX_CONFIG_FILE_BYTES) {
      return { status: 'oversized', size: fstat.size, mtimeMs: fstat.mtimeMs };
    }
    // Read at most one byte past the cap from the descriptor in case the file grows after fstat.
    const maxPlusOne = MAX_CONFIG_FILE_BYTES + 1;
    const buffer = Buffer.alloc(maxPlusOne);
    let totalRead = 0;
    while (totalRead < maxPlusOne) {
      const bytesRead = fs.readSync(fd, buffer, totalRead, maxPlusOne - totalRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }
    if (totalRead > MAX_CONFIG_FILE_BYTES) {
      const postStat = fs.fstatSync(fd);
      return { status: 'oversized', size: postStat.size, mtimeMs: postStat.mtimeMs };
    }
    return { status: 'file', content: buffer.subarray(0, totalRead) };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ELOOP' || NO_FOLLOW_FLAG === 0) {
      return inspectSymlinkFallback(filePath, code);
    }
    if (isMissingErrno(code) || code === 'EISDIR') {
      return { status: 'skip' };
    }
    return { status: 'unreadable', code: code ?? 'ERR' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function computeSha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function isBenignPermissions(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'allow') {
      if (!Array.isArray(entry) || entry.length > 0) {
        return false;
      }
    } else if (key === 'deny' || key === 'ask') {
      if (!Array.isArray(entry) || !entry.every((item) => typeof item === 'string')) {
        return false;
      }
    } else if (key === 'defaultMode') {
      if (entry !== 'default' && entry !== 'plan') {
        return false;
      }
    } else if (key === 'disableBypassPermissionsMode') {
      if (entry !== 'disable') {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isBenignSettingEntry(key: string, value: unknown): boolean {
  if (BENIGN_SCALAR_KEYS.has(key)) {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
  }
  if (key === 'attribution') {
    return isRecord(value) && Object.values(value).every((v) => typeof v === 'string');
  }
  if (key === 'hooks' || key === 'env' || key === 'mcpServers') {
    return isRecord(value) && Object.keys(value).length === 0;
  }
  if (key === 'enabledMcpjsonServers') {
    return Array.isArray(value) && value.length === 0;
  }
  if (key === 'enableAllProjectMcpServers') {
    return value === false;
  }
  if (key === 'permissions') {
    return isBenignPermissions(value);
  }
  return false;
}

function hasCommandCapableSettings(content: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(content.toString('utf-8'));
    if (!isRecord(parsed)) {
      return true;
    }
    return Object.entries(parsed).some(([key, value]) => !isBenignSettingEntry(key, value));
  } catch {
    return true;
  }
}

function describeFinding(kind: AgentConfigKind, executesCommands: boolean): string {
  switch (kind) {
    case 'claude-settings-hooks':
      return executesCommands
        ? 'Folder settings that include automatic commands to run on your computer.'
        : 'Folder settings for AI assistant behavior.';
    case 'claude-instructions':
      return 'Written instructions telling the AI assistant how to behave in this folder.';
    case 'claude-rules':
      return 'Extra rule instructions for the AI assistant in this folder.';
    case 'claude-skills':
      return 'Custom assistant skill files that can guide behavior or include scripts to run.';
    case 'claude-agents':
      return 'Custom sub-assistant definitions that can run specialized tools or instructions.';
    case 'claude-commands':
      return 'Custom slash-command files that can trigger instructions or commands in this folder.';
    case 'mcp-config':
      return 'External tool setup that can start programs or connect to outside services.';
    case 'agents-instructions':
      return 'Shared instructions written for AI assistants working in this folder.';
  }
}

function parsePersistedEntry(value: unknown): PersistedWorkspaceTrust | null {
  if (!isRecord(value)) {
    return null;
  }
  const decision = value['decision'];
  const fingerprintsRaw = value['fingerprints'];
  if ((decision !== 'trust' && decision !== 'ignore') || !isRecord(fingerprintsRaw)) {
    return null;
  }
  const fingerprints: Record<string, string> = {};
  for (const [key, digest] of Object.entries(fingerprintsRaw)) {
    if (typeof digest !== 'string') {
      return null;
    }
    fingerprints[key] = digest;
  }
  return { decision, fingerprints };
}

function readTrustStore(configStore: ConfigStore): Record<string, PersistedWorkspaceTrust> {
  const raw = configStore.get(TRUST_STORE_KEY);
  if (!isRecord(raw)) {
    return {};
  }
  const parsed: Record<string, PersistedWorkspaceTrust> = {};
  for (const [workspaceKey, entry] of Object.entries(raw)) {
    const validEntry = parsePersistedEntry(entry);
    if (validEntry !== null) {
      parsed[workspaceKey] = validEntry;
    }
  }
  return parsed;
}

function getDirectoriesToScan(resolvedWorkspace: string, homeDir: string): string[] {
  const relativeToHome = path.relative(homeDir, resolvedWorkspace);
  const insideHome =
    relativeToHome !== '..' &&
    !relativeToHome.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativeToHome);

  const directories: string[] = [resolvedWorkspace];
  let current = resolvedWorkspace;
  while (!insideHome || current !== homeDir) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    directories.push(parent);
    current = parent;
  }
  return directories;
}

function normalizeRelativePath(resolvedWorkspace: string, filePath: string): string {
  return path.relative(resolvedWorkspace, filePath).replace(/\\/g, '/');
}

function fingerprintSymlink(filePath: string, linkTarget: string): SymlinkFingerprint {
  const resolvedTarget = path.resolve(path.dirname(filePath), linkTarget);
  let fd: number | null = null;
  try {
    fd = fs.openSync(resolvedTarget, fs.constants.O_RDONLY | NON_BLOCK_FLAG);
    const fstat = fs.fstatSync(fd);
    if (fstat.isFile()) {
      if (fstat.size > MAX_CONFIG_FILE_BYTES) {
        return {
          sentinel: `symlink:${linkTarget}:oversized:${String(fstat.size)}:${String(fstat.mtimeMs)}`,
          unverifiable: true,
        };
      }
      const maxPlusOne = MAX_CONFIG_FILE_BYTES + 1;
      const buffer = Buffer.alloc(maxPlusOne);
      let totalRead = 0;
      while (totalRead < maxPlusOne) {
        const bytesRead = fs.readSync(fd, buffer, totalRead, maxPlusOne - totalRead, totalRead);
        if (bytesRead === 0) {
          break;
        }
        totalRead += bytesRead;
      }
      if (totalRead > MAX_CONFIG_FILE_BYTES) {
        const postStat = fs.fstatSync(fd);
        return {
          sentinel: `symlink:${linkTarget}:oversized:${String(postStat.size)}:${String(postStat.mtimeMs)}`,
          unverifiable: true,
        };
      }
      return {
        sentinel: `symlink:${linkTarget}:sha256:${computeSha256(buffer.subarray(0, totalRead))}`,
        unverifiable: false,
      };
    }
    return {
      sentinel: `symlink:${linkTarget}:stat:${String(fstat.dev)}:${String(fstat.ino)}:${String(fstat.mtimeMs)}`,
      unverifiable: true,
    };
  } catch {
    return { sentinel: `symlink:${linkTarget}:unreadable`, unverifiable: true };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function buildSentinelFinding(
  filePath: string,
  resolvedWorkspace: string,
  kind: AgentConfigKind,
  sentinel: string,
  executesCommands: boolean,
  plainSummary: string,
): UntrustedConfigFinding {
  return {
    filePath,
    relativePath: normalizeRelativePath(resolvedWorkspace, filePath),
    kind,
    sha256: computeSha256(Buffer.from(sentinel, 'utf-8')),
    plainSummary,
    executesCommands,
  };
}

function describeLinkedFinding(executesCommands: boolean): string {
  return executesCommands
    ? 'Linked assistant setup that could point to instructions or automatic commands from another location.'
    : 'Linked instruction file pointing to another location.';
}

function describeTruncationFinding(kind: AgentConfigKind): string {
  return kind === 'claude-rules'
    ? 'Too many rule files were found to inspect every file completely.'
    : 'Too many instruction files were found to inspect every file completely.';
}

function buildUnreadableFinding(
  targetPath: string,
  resolvedWorkspace: string,
  kind: AgentConfigKind,
  code: string,
  executesCommands: boolean,
): UntrustedConfigFinding {
  return buildSentinelFinding(
    targetPath,
    resolvedWorkspace,
    kind,
    `unreadable:${targetPath}:${code}`,
    executesCommands,
    'Some assistant instructions in this folder could not be read.',
  );
}

function recordCandidateFile(
  filePath: string,
  resolvedWorkspace: string,
  kind: AgentConfigKind,
  inspectCommands: InspectCommandsMode,
  findings: UntrustedConfigFinding[],
): boolean {
  const result = readCandidateFile(filePath);
  if (result.status === 'skip') {
    return false;
  }
  const failClosedExecutes = inspectCommands !== 'none';
  if (result.status === 'unreadable') {
    findings.push(
      buildUnreadableFinding(filePath, resolvedWorkspace, kind, result.code, failClosedExecutes),
    );
    return true;
  }
  if (result.status === 'symlink') {
    const fp = fingerprintSymlink(filePath, result.linkTarget);
    findings.push(
      buildSentinelFinding(
        filePath,
        resolvedWorkspace,
        kind,
        fp.sentinel,
        failClosedExecutes,
        describeLinkedFinding(failClosedExecutes),
      ),
    );
    return fp.unverifiable;
  }
  if (result.status === 'oversized') {
    findings.push(
      buildSentinelFinding(
        filePath,
        resolvedWorkspace,
        kind,
        `oversized:${String(result.size)}:${String(result.mtimeMs)}`,
        failClosedExecutes,
        failClosedExecutes
          ? 'Folder setup file is too large to inspect safely and could include automatic commands.'
          : 'Instruction file is too large to inspect completely.',
      ),
    );
    return true;
  }
  const executesCommands =
    inspectCommands === 'always'
      ? true
      : inspectCommands === 'settings'
        ? hasCommandCapableSettings(result.content)
        : false;
  findings.push({
    filePath,
    relativePath: normalizeRelativePath(resolvedWorkspace, filePath),
    kind,
    sha256: computeSha256(result.content),
    plainSummary: describeFinding(kind, executesCommands),
    executesCommands,
  });
  return false;
}

function readSortedEntries(dirPath: string): SortedEntriesResult {
  try {
    return {
      status: 'ok',
      entries: fs.readdirSync(dirPath).sort((a, b) => a.localeCompare(b, 'en')),
    };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { status: 'unreadable', code: code ?? 'ERR' };
  }
}

interface SubtreeWalkConfig {
  readonly kind: AgentConfigKind;
  readonly inspectCommands: InspectCommandsMode;
  readonly maxDepth: number;
  readonly acceptFile: (entry: string, currentDir: string) => boolean;
  readonly canDescend?: (currentDir: string) => boolean;
}

function walkSubtree(
  currentDir: string,
  resolvedWorkspace: string,
  config: SubtreeWalkConfig,
  depth: number,
  budget: ScanBudget,
  findings: UntrustedConfigFinding[],
): void {
  const failClosedExecutes = config.inspectCommands !== 'none';
  const entriesResult = readSortedEntries(currentDir);
  if (entriesResult.status === 'unreadable') {
    budget.truncated = true;
    findings.push(
      buildUnreadableFinding(
        currentDir,
        resolvedWorkspace,
        config.kind,
        entriesResult.code,
        failClosedExecutes,
      ),
    );
    return;
  }
  for (const entry of entriesResult.entries) {
    if (budget.remaining <= 0) {
      if (!budget.truncated) {
        budget.truncated = true;
        findings.push(
          buildSentinelFinding(
            currentDir,
            resolvedWorkspace,
            config.kind,
            `truncated:${currentDir}`,
            failClosedExecutes,
            describeTruncationFinding(config.kind),
          ),
        );
      }
      return;
    }
    budget.remaining -= 1;
    const entryPath = path.join(currentDir, entry);
    const inspection = inspectDirectory(entryPath);
    if (inspection.status === 'unreadable') {
      budget.truncated = true;
      findings.push(
        buildUnreadableFinding(
          entryPath,
          resolvedWorkspace,
          config.kind,
          inspection.code,
          failClosedExecutes,
        ),
      );
      continue;
    }
    if (inspection.status === 'symlink') {
      const fp = fingerprintSymlink(entryPath, inspection.linkTarget);
      if (fp.unverifiable) {
        budget.truncated = true;
      }
      findings.push(
        buildSentinelFinding(
          entryPath,
          resolvedWorkspace,
          config.kind,
          fp.sentinel,
          failClosedExecutes,
          describeLinkedFinding(failClosedExecutes),
        ),
      );
      continue;
    }
    if (inspection.status === 'directory') {
      if (config.canDescend !== undefined && !config.canDescend(currentDir)) {
        continue;
      }
      if (depth < config.maxDepth) {
        walkSubtree(entryPath, resolvedWorkspace, config, depth + 1, budget, findings);
      } else {
        budget.truncated = true;
        findings.push(
          buildSentinelFinding(
            entryPath,
            resolvedWorkspace,
            config.kind,
            `depth-truncated:${entryPath}`,
            failClosedExecutes,
            'Too many nested folders were found to inspect every file completely.',
          ),
        );
      }
      continue;
    }
    if (config.acceptFile(entry, currentDir)) {
      if (
        recordCandidateFile(
          entryPath,
          resolvedWorkspace,
          config.kind,
          config.inspectCommands,
          findings,
        )
      ) {
        budget.truncated = true;
      }
    }
  }
}

function scanClaudeSubdirectory(
  claudeDir: string,
  resolvedWorkspace: string,
  spec: ClaudeSubdirectorySpec,
  findings: UntrustedConfigFinding[],
): boolean {
  const targetDir = path.join(claudeDir, spec.name);
  const targetState = inspectDirectory(targetDir);
  const failClosedExecutes = spec.inspectCommands !== 'none';
  if (targetState.status === 'symlink') {
    const fp = fingerprintSymlink(targetDir, targetState.linkTarget);
    findings.push(
      buildSentinelFinding(
        targetDir,
        resolvedWorkspace,
        spec.kind,
        fp.sentinel,
        failClosedExecutes,
        describeLinkedFinding(failClosedExecutes),
      ),
    );
    return fp.unverifiable;
  }
  if (targetState.status === 'unreadable') {
    findings.push(
      buildUnreadableFinding(
        targetDir,
        resolvedWorkspace,
        spec.kind,
        targetState.code,
        failClosedExecutes,
      ),
    );
    return true;
  }
  if (targetState.status !== 'directory') {
    return false;
  }
  const budget: ScanBudget = { remaining: MAX_SCAN_ENTRIES, truncated: false };
  walkSubtree(
    targetDir,
    resolvedWorkspace,
    {
      kind: spec.kind,
      inspectCommands: spec.inspectCommands,
      maxDepth: MAX_SCAN_DEPTH,
      acceptFile: (entry) => !spec.markdownOnly || entry.endsWith('.md'),
    },
    0,
    budget,
    findings,
  );
  return budget.truncated;
}

function scanBmadDirectory(resolvedWorkspace: string, findings: UntrustedConfigFinding[]): boolean {
  const bmadDir = path.join(resolvedWorkspace, '_bmad');
  const bmadState = inspectDirectory(bmadDir);
  if (bmadState.status === 'symlink') {
    const fp = fingerprintSymlink(bmadDir, bmadState.linkTarget);
    findings.push(
      buildSentinelFinding(
        bmadDir,
        resolvedWorkspace,
        'agents-instructions',
        fp.sentinel,
        false,
        describeLinkedFinding(false),
      ),
    );
    return fp.unverifiable;
  }
  if (bmadState.status === 'unreadable') {
    findings.push(
      buildUnreadableFinding(
        bmadDir,
        resolvedWorkspace,
        'agents-instructions',
        bmadState.code,
        false,
      ),
    );
    return true;
  }
  if (bmadState.status !== 'directory') {
    return false;
  }

  const bmmDir = path.join(bmadDir, 'bmm');
  const bmmState = inspectDirectory(bmmDir);
  if (bmmState.status === 'symlink') {
    const fp = fingerprintSymlink(bmmDir, bmmState.linkTarget);
    findings.push(
      buildSentinelFinding(
        bmmDir,
        resolvedWorkspace,
        'agents-instructions',
        fp.sentinel,
        false,
        describeLinkedFinding(false),
      ),
    );
    return fp.unverifiable;
  }
  if (bmmState.status === 'unreadable') {
    findings.push(
      buildUnreadableFinding(
        bmmDir,
        resolvedWorkspace,
        'agents-instructions',
        bmmState.code,
        false,
      ),
    );
    return true;
  }
  if (bmmState.status !== 'directory') {
    return false;
  }

  const configUnverified = recordCandidateFile(
    path.join(bmmDir, 'config.yaml'),
    resolvedWorkspace,
    'agents-instructions',
    'none',
    findings,
  );

  const agentsDir = path.join(bmmDir, 'agents');
  const budget: ScanBudget = { remaining: MAX_SCAN_ENTRIES, truncated: configUnverified };
  walkSubtree(
    bmmDir,
    resolvedWorkspace,
    {
      kind: 'agents-instructions',
      inspectCommands: 'none',
      maxDepth: MAX_BMAD_DEPTH,
      acceptFile: (entry, currentDir) =>
        currentDir === agentsDir ? entry.endsWith('.md') : entry === 'SKILL.md',
      canDescend: (currentDir) => currentDir !== agentsDir,
    },
    0,
    budget,
    findings,
  );
  return budget.truncated;
}

export class WorkspaceTrustScanner {
  private readonly homeDir: string;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly auditRepo: AuditRepository,
    options?: WorkspaceTrustScannerOptions,
  ) {
    this.homeDir = path.resolve(options?.homeDir ?? os.homedir());
  }

  assess(workspacePath: string, _sessionId?: string): WorkspaceTrustAssessment {
    const resolvedWorkspace = path.resolve(workspacePath);
    const { findings, unverified } = this.discoverFindings(resolvedWorkspace);
    if (findings.length === 0) {
      return {
        workspacePath: resolvedWorkspace,
        requiresPrompt: false,
        decision: 'ignore',
        settingSources: [],
        findings: [],
      };
    }

    const store = readTrustStore(this.configStore);
    const saved = Object.hasOwn(store, resolvedWorkspace) ? store[resolvedWorkspace] : undefined;
    const allMatched =
      saved !== undefined &&
      findings.every(
        (finding) =>
          Object.hasOwn(saved.fingerprints, finding.filePath) &&
          saved.fingerprints[finding.filePath] === finding.sha256,
      );

    if (allMatched && !(saved.decision === 'trust' && unverified)) {
      return {
        workspacePath: resolvedWorkspace,
        requiresPrompt: false,
        decision: saved.decision,
        settingSources: saved.decision === 'trust' ? ['project'] : [],
        findings,
      };
    }

    return {
      workspacePath: resolvedWorkspace,
      requiresPrompt: true,
      decision: 'ignore',
      settingSources: [],
      findings,
    };
  }

  recordDecision(
    workspacePath: string,
    decision: WorkspaceTrustDecision,
    sessionId = 'workspace-trust',
  ): WorkspaceTrustAssessment {
    const resolvedWorkspace = path.resolve(workspacePath);
    const { findings, unverified } = this.discoverFindings(resolvedWorkspace);

    if (decision === 'trust' && unverified) {
      this.auditRepo.append(
        createAuditEntry(
          sessionId,
          'security:workspace-config-ignored',
          'failure',
          'Could not trust folder because some AI instructions could not be inspected completely',
          {
            workspacePath: resolvedWorkspace,
            findingCount: findings.length,
          },
        ),
      );
      return {
        workspacePath: resolvedWorkspace,
        requiresPrompt: true,
        decision: 'ignore',
        settingSources: [],
        findings,
      };
    }

    const fingerprints: Record<string, string> = {};
    for (const finding of findings) {
      fingerprints[finding.filePath] = finding.sha256;
    }

    const existing = readTrustStore(this.configStore);
    const updated: Record<string, PersistedWorkspaceTrust> = {
      ...existing,
      [resolvedWorkspace]: { decision, fingerprints },
    };

    const actionType =
      decision === 'trust' ? 'security:workspace-trusted' : 'security:workspace-config-ignored';
    const plainIntent =
      decision === 'trust'
        ? 'User trusted AI assistant instructions in this folder'
        : 'User chose to ignore AI assistant instructions in this folder';

    // Persist audit record before saving trust so a failed audit leaves the workspace untrusted.
    this.auditRepo.append(
      createAuditEntry(sessionId, actionType, 'success', plainIntent, {
        workspacePath: resolvedWorkspace,
        findingCount: findings.length,
      }),
    );

    this.configStore.set(TRUST_STORE_KEY, updated);

    return {
      workspacePath: resolvedWorkspace,
      requiresPrompt: false,
      decision,
      settingSources: decision === 'trust' ? ['project'] : [],
      findings,
    };
  }

  private discoverFindings(resolvedWorkspace: string): DiscoveryResult {
    const findings: UntrustedConfigFinding[] = [];
    let unverified = false;
    const directories = getDirectoriesToScan(resolvedWorkspace, this.homeDir);

    for (const dir of directories) {
      const claudeDir = path.join(dir, '.claude');
      const claudeState = inspectDirectory(claudeDir);
      if (claudeState.status === 'unreadable') {
        unverified = true;
        findings.push(
          buildUnreadableFinding(
            claudeDir,
            resolvedWorkspace,
            'claude-settings-hooks',
            claudeState.code,
            true,
          ),
        );
      }

      if (claudeState.status === 'symlink') {
        const fp = fingerprintSymlink(claudeDir, claudeState.linkTarget);
        if (fp.unverifiable) {
          unverified = true;
        }
        findings.push(
          buildSentinelFinding(
            claudeDir,
            resolvedWorkspace,
            'claude-settings-hooks',
            fp.sentinel,
            true,
            'Linked assistant settings folder that could include instructions or automatic commands from another location.',
          ),
        );
      }

      for (const spec of CANDIDATE_CONFIGS) {
        if (spec.segments[0] === '.claude' && claudeState.status !== 'directory') {
          continue;
        }
        const filePath = path.join(dir, ...spec.segments);
        if (
          recordCandidateFile(
            filePath,
            resolvedWorkspace,
            spec.kind,
            spec.inspectCommands,
            findings,
          )
        ) {
          unverified = true;
        }
      }

      if (claudeState.status === 'directory') {
        for (const subSpec of CLAUDE_SUBDIRECTORIES) {
          if (scanClaudeSubdirectory(claudeDir, resolvedWorkspace, subSpec, findings)) {
            unverified = true;
          }
        }
      }

      if (dir === resolvedWorkspace && scanBmadDirectory(resolvedWorkspace, findings)) {
        unverified = true;
      }
    }

    return { findings, unverified };
  }
}
