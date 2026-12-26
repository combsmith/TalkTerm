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

type InspectCommandsMode = 'none' | 'always' | 'settings-hooks';

interface CandidateConfigSpec {
  readonly segments: readonly string[];
  readonly kind: AgentConfigKind;
  readonly inspectCommands: InspectCommandsMode;
}

const CANDIDATE_CONFIGS: readonly CandidateConfigSpec[] = [
  {
    segments: ['.claude', 'settings.json'],
    kind: 'claude-settings-hooks',
    inspectCommands: 'settings-hooks',
  },
  {
    segments: ['.claude', 'settings.local.json'],
    kind: 'claude-settings-hooks',
    inspectCommands: 'settings-hooks',
  },
  { segments: ['.claude', 'CLAUDE.md'], kind: 'claude-instructions', inspectCommands: 'none' },
  { segments: ['CLAUDE.md'], kind: 'claude-instructions', inspectCommands: 'none' },
  { segments: ['.mcp.json'], kind: 'mcp-config', inspectCommands: 'always' },
  { segments: ['AGENTS.md'], kind: 'agents-instructions', inspectCommands: 'none' },
];

type DirectoryInspection =
  | { readonly status: 'directory' }
  | { readonly status: 'symlink'; readonly linkTarget: string }
  | { readonly status: 'missing' };

type CandidateReadResult =
  | { readonly status: 'file'; readonly content: Buffer }
  | { readonly status: 'oversized'; readonly size: number; readonly mtimeMs: number }
  | { readonly status: 'symlink'; readonly linkTarget: string }
  | { readonly status: 'skip' };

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
  } catch {
    return { status: 'missing' };
  }
}

// O_NOFOLLOW and O_NONBLOCK are undefined on Windows at runtime despite the Node typings.
const NO_FOLLOW_FLAG: number =
  (fs.constants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;
const NON_BLOCK_FLAG: number =
  (fs.constants as Record<string, number | undefined>)['O_NONBLOCK'] ?? 0;

function inspectSymlinkFallback(filePath: string): CandidateReadResult {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      return { status: 'symlink', linkTarget: tryReadlink(filePath) };
    }
  } catch {
    // Missing or unreadable path
  }
  return { status: 'skip' };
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
      return inspectSymlinkFallback(filePath);
    }
    return { status: 'skip' };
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

function hasNonEmptyHooks(content: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(content.toString('utf-8'));
    if (!isRecord(parsed)) {
      return false;
    }
    const hooks = parsed['hooks'];
    return isRecord(hooks) && Object.keys(hooks).length > 0;
  } catch {
    return false;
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
  if (relativeToHome.startsWith('..') || path.isAbsolute(relativeToHome)) {
    return [resolvedWorkspace];
  }

  const directories: string[] = [resolvedWorkspace];
  let current = resolvedWorkspace;
  while (current !== homeDir) {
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

function fingerprintSymlink(filePath: string, linkTarget: string): string {
  const resolvedTarget = path.resolve(path.dirname(filePath), linkTarget);
  let fd: number | null = null;
  try {
    fd = fs.openSync(resolvedTarget, fs.constants.O_RDONLY | NON_BLOCK_FLAG);
    const fstat = fs.fstatSync(fd);
    if (fstat.isFile()) {
      if (fstat.size > MAX_CONFIG_FILE_BYTES) {
        return `symlink:${linkTarget}:oversized:${String(fstat.size)}:${String(fstat.mtimeMs)}`;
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
        return `symlink:${linkTarget}:oversized:${String(postStat.size)}:${String(postStat.mtimeMs)}`;
      }
      return `symlink:${linkTarget}:sha256:${computeSha256(buffer.subarray(0, totalRead))}`;
    }
    return `symlink:${linkTarget}:stat:${String(fstat.dev)}:${String(fstat.ino)}:${String(fstat.mtimeMs)}`;
  } catch {
    return `symlink:${linkTarget}:unreadable`;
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

function recordCandidateFile(
  filePath: string,
  resolvedWorkspace: string,
  kind: AgentConfigKind,
  inspectCommands: InspectCommandsMode,
  findings: UntrustedConfigFinding[],
): void {
  const result = readCandidateFile(filePath);
  if (result.status === 'skip') {
    return;
  }
  const failClosedExecutes = inspectCommands !== 'none';
  if (result.status === 'symlink') {
    findings.push(
      buildSentinelFinding(
        filePath,
        resolvedWorkspace,
        kind,
        fingerprintSymlink(filePath, result.linkTarget),
        failClosedExecutes,
        failClosedExecutes
          ? 'Linked assistant setup that could point to instructions or automatic commands from another location.'
          : 'Linked instruction file pointing to another location.',
      ),
    );
    return;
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
    return;
  }
  const executesCommands =
    inspectCommands === 'always'
      ? true
      : inspectCommands === 'settings-hooks'
        ? hasNonEmptyHooks(result.content)
        : false;
  findings.push({
    filePath,
    relativePath: normalizeRelativePath(resolvedWorkspace, filePath),
    kind,
    sha256: computeSha256(result.content),
    plainSummary: describeFinding(kind, executesCommands),
    executesCommands,
  });
}

function readSortedEntries(dirPath: string): string[] | null {
  try {
    return fs.readdirSync(dirPath).sort((a, b) => a.localeCompare(b, 'en'));
  } catch {
    return null;
  }
}

function walkRulesDirectory(
  currentDir: string,
  resolvedWorkspace: string,
  depth: number,
  budget: ScanBudget,
  findings: UntrustedConfigFinding[],
): void {
  const entries = readSortedEntries(currentDir);
  if (entries === null) {
    return;
  }
  for (const entry of entries) {
    if (budget.remaining <= 0) {
      if (!budget.truncated) {
        budget.truncated = true;
        findings.push(
          buildSentinelFinding(
            currentDir,
            resolvedWorkspace,
            'claude-rules',
            `truncated:${currentDir}`,
            false,
            'Too many rule files were found to inspect every file completely.',
          ),
        );
      }
      return;
    }
    budget.remaining -= 1;
    const entryPath = path.join(currentDir, entry);
    const inspection = inspectDirectory(entryPath);
    if (inspection.status === 'symlink') {
      findings.push(
        buildSentinelFinding(
          entryPath,
          resolvedWorkspace,
          'claude-rules',
          fingerprintSymlink(entryPath, inspection.linkTarget),
          false,
          'Linked rule entry pointing to another location.',
        ),
      );
      continue;
    }
    if (inspection.status === 'directory') {
      if (depth < MAX_SCAN_DEPTH) {
        walkRulesDirectory(entryPath, resolvedWorkspace, depth + 1, budget, findings);
      }
      continue;
    }
    if (entry.endsWith('.md')) {
      recordCandidateFile(entryPath, resolvedWorkspace, 'claude-rules', 'none', findings);
    }
  }
}

function scanRulesDirectory(
  claudeDir: string,
  resolvedWorkspace: string,
  findings: UntrustedConfigFinding[],
): void {
  const rulesDir = path.join(claudeDir, 'rules');
  const rulesState = inspectDirectory(rulesDir);
  if (rulesState.status === 'symlink') {
    findings.push(
      buildSentinelFinding(
        rulesDir,
        resolvedWorkspace,
        'claude-rules',
        fingerprintSymlink(rulesDir, rulesState.linkTarget),
        false,
        'Linked rules folder pointing to another location.',
      ),
    );
    return;
  }
  if (rulesState.status !== 'directory') {
    return;
  }
  walkRulesDirectory(
    rulesDir,
    resolvedWorkspace,
    0,
    { remaining: MAX_SCAN_ENTRIES, truncated: false },
    findings,
  );
  // Propagate truncation via finding summary check in assess()
}

function walkBmadSkills(
  currentDir: string,
  resolvedWorkspace: string,
  depth: number,
  budget: ScanBudget,
  findings: UntrustedConfigFinding[],
): void {
  const entries = readSortedEntries(currentDir);
  if (entries === null) {
    return;
  }
  for (const entry of entries) {
    if (budget.remaining <= 0) {
      if (!budget.truncated) {
        budget.truncated = true;
        findings.push(
          buildSentinelFinding(
            currentDir,
            resolvedWorkspace,
            'agents-instructions',
            `truncated:${currentDir}`,
            false,
            'Too many instruction files were found to inspect every file completely.',
          ),
        );
      }
      return;
    }
    budget.remaining -= 1;
    if (depth === 0 && entry === 'agents') {
      continue;
    }
    const entryPath = path.join(currentDir, entry);
    const inspection = inspectDirectory(entryPath);
    if (inspection.status === 'symlink') {
      findings.push(
        buildSentinelFinding(
          entryPath,
          resolvedWorkspace,
          'agents-instructions',
          fingerprintSymlink(entryPath, inspection.linkTarget),
          false,
          'Linked assistant instruction entry pointing to another location.',
        ),
      );
      continue;
    }
    if (inspection.status === 'directory') {
      if (depth < MAX_BMAD_DEPTH) {
        walkBmadSkills(entryPath, resolvedWorkspace, depth + 1, budget, findings);
      }
      continue;
    }
    if (entry === 'SKILL.md') {
      recordCandidateFile(entryPath, resolvedWorkspace, 'agents-instructions', 'none', findings);
    }
  }
}

function scanBmadDirectory(resolvedWorkspace: string, findings: UntrustedConfigFinding[]): void {
  const bmadDir = path.join(resolvedWorkspace, '_bmad');
  const bmadState = inspectDirectory(bmadDir);
  if (bmadState.status === 'symlink') {
    findings.push(
      buildSentinelFinding(
        bmadDir,
        resolvedWorkspace,
        'agents-instructions',
        fingerprintSymlink(bmadDir, bmadState.linkTarget),
        false,
        'Linked assistant instruction folder pointing to another location.',
      ),
    );
    return;
  }
  if (bmadState.status !== 'directory') {
    return;
  }

  const bmmDir = path.join(bmadDir, 'bmm');
  const bmmState = inspectDirectory(bmmDir);
  if (bmmState.status === 'symlink') {
    findings.push(
      buildSentinelFinding(
        bmmDir,
        resolvedWorkspace,
        'agents-instructions',
        fingerprintSymlink(bmmDir, bmmState.linkTarget),
        false,
        'Linked assistant instruction folder pointing to another location.',
      ),
    );
    return;
  }
  if (bmmState.status !== 'directory') {
    return;
  }

  recordCandidateFile(
    path.join(bmmDir, 'config.yaml'),
    resolvedWorkspace,
    'agents-instructions',
    'none',
    findings,
  );

  const budget: ScanBudget = { remaining: MAX_SCAN_ENTRIES, truncated: false };
  const agentsDir = path.join(bmmDir, 'agents');
  const agentsState = inspectDirectory(agentsDir);
  if (agentsState.status === 'symlink') {
    findings.push(
      buildSentinelFinding(
        agentsDir,
        resolvedWorkspace,
        'agents-instructions',
        fingerprintSymlink(agentsDir, agentsState.linkTarget),
        false,
        'Linked assistant instruction folder pointing to another location.',
      ),
    );
  } else if (agentsState.status === 'directory') {
    const entries = readSortedEntries(agentsDir);
    if (entries !== null) {
      for (const entry of entries) {
        if (budget.remaining <= 0) {
          if (!budget.truncated) {
            budget.truncated = true;
            findings.push(
              buildSentinelFinding(
                agentsDir,
                resolvedWorkspace,
                'agents-instructions',
                `truncated:${agentsDir}`,
                false,
                'Too many instruction files were found to inspect every file completely.',
              ),
            );
          }
          break;
        }
        budget.remaining -= 1;
        if (!entry.endsWith('.md')) {
          continue;
        }
        recordCandidateFile(
          path.join(agentsDir, entry),
          resolvedWorkspace,
          'agents-instructions',
          'none',
          findings,
        );
      }
    }
  }

  walkBmadSkills(bmmDir, resolvedWorkspace, 0, budget, findings);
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
    const findings = this.discoverFindings(resolvedWorkspace);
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

    const isTruncated = findings.some((f) => f.plainSummary.startsWith('Too many '));
    if (allMatched && !(saved.decision === 'trust' && isTruncated)) {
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
    const findings = this.discoverFindings(resolvedWorkspace);
    const fingerprints: Record<string, string> = {};
    for (const finding of findings) {
      fingerprints[finding.filePath] = finding.sha256;
    }

    const existing = readTrustStore(this.configStore);
    const updated: Record<string, PersistedWorkspaceTrust> = {
      ...existing,
      [resolvedWorkspace]: { decision, fingerprints },
    };
    this.configStore.set(TRUST_STORE_KEY, updated);

    const actionType =
      decision === 'trust' ? 'security:workspace-trusted' : 'security:workspace-config-ignored';
    const plainIntent =
      decision === 'trust'
        ? 'User trusted AI assistant instructions in this folder'
        : 'User chose to ignore AI assistant instructions in this folder';

    this.auditRepo.append(
      createAuditEntry(sessionId, actionType, 'success', plainIntent, {
        workspacePath: resolvedWorkspace,
        findingCount: findings.length,
      }),
    );

    return {
      workspacePath: resolvedWorkspace,
      requiresPrompt: false,
      decision,
      settingSources: decision === 'trust' ? ['project'] : [],
      findings,
    };
  }

  private discoverFindings(resolvedWorkspace: string): UntrustedConfigFinding[] {
    const findings: UntrustedConfigFinding[] = [];
    const directories = getDirectoriesToScan(resolvedWorkspace, this.homeDir);

    for (const dir of directories) {
      const claudeDir = path.join(dir, '.claude');
      const claudeState = inspectDirectory(claudeDir);
      if (claudeState.status === 'symlink') {
        findings.push(
          buildSentinelFinding(
            claudeDir,
            resolvedWorkspace,
            'claude-settings-hooks',
            fingerprintSymlink(claudeDir, claudeState.linkTarget),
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
        recordCandidateFile(filePath, resolvedWorkspace, spec.kind, spec.inspectCommands, findings);
      }

      if (claudeState.status === 'directory') {
        scanRulesDirectory(claudeDir, resolvedWorkspace, findings);
      }

      if (dir === resolvedWorkspace) {
        scanBmadDirectory(resolvedWorkspace, findings);
      }
    }

    return findings;
  }
}
