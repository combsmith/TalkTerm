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
import {
  collectShellCommandRefs,
  extractPulledInReferences,
  hasExecutableFrontmatter,
  isExecutableScriptPath,
  type PulledInReference,
  type ScriptLanguage,
} from './workspace-config-references';
import { extractScriptLoadedReferences, isAnalyzableScript } from './workspace-script-analyzer';

const TRUST_STORE_KEY = 'trustedWorkspaceConfigs';
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_SCAN_DEPTH = 8;
const MAX_BMAD_DEPTH = 5;
const MAX_SCAN_ENTRIES = 1000;
const MAX_REFERENCE_DEPTH = 5;
const MAX_REFERENCE_BUDGET = 256;

interface PersistedWorkspaceTrust {
  readonly decision: WorkspaceTrustDecision;
  readonly fingerprints: Record<string, string>;
}

interface WorkspaceTrustScannerOptions {
  homeDir?: string;
}

type InspectCommandsMode = 'none' | 'always' | 'settings';

interface Classification {
  readonly kind: AgentConfigKind;
  readonly inspectCommands: InspectCommandsMode;
}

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
  readonly canonicalTarget?: string;
  readonly content?: Buffer;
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

interface ScanContext {
  readonly resolvedWorkspace: string;
  readonly homeDir: string;
  readonly findings: UntrustedConfigFinding[];
  readonly recordedPaths: Set<string>;
  readonly analyzedScriptModes: Set<string>;
  readonly refBudget: ScanBudget;
  unverified: boolean;
}

interface PendingReferenceScan {
  readonly sourceFilePath: string;
  readonly content: Buffer;
  readonly kind: AgentConfigKind;
  readonly anchorRoot: string;
  readonly refDepth: number;
  readonly pulledInAsExecutable: boolean;
  readonly configFormatPath?: string | undefined;
  readonly explicitLanguage?: ScriptLanguage | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWithinPath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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
    return { status: 'file', content: Buffer.from(buffer.subarray(0, totalRead)) };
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

function computeSnapshotSha256(
  findings: readonly UntrustedConfigFinding[],
  unverified: boolean,
): string {
  const sorted = [...findings]
    .sort((a, b) => a.filePath.localeCompare(b.filePath, 'en'))
    .map((finding) => ({
      filePath: finding.filePath,
      relativePath: finding.relativePath,
      kind: finding.kind,
      sha256: finding.sha256,
      executesCommands: finding.executesCommands,
    }));
  return computeSha256(Buffer.from(JSON.stringify({ unverified, findings: sorted }), 'utf-8'));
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
  const insideHome = isWithinPath(homeDir, resolvedWorkspace);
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

function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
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
      const canonicalTarget = tryRealpath(filePath);
      if (canonicalTarget === null) {
        return { sentinel: `symlink:${linkTarget}:unreadable`, unverifiable: true };
      }
      const content = Buffer.from(buffer.subarray(0, totalRead));
      return {
        sentinel: `symlink:${linkTarget}:sha256:${computeSha256(content)}`,
        unverifiable: false,
        canonicalTarget,
        content,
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

function symlinkEscapesRoot(anchorRoot: string, targetPath: string): boolean {
  try {
    const canonicalRoot = fs.realpathSync(anchorRoot);
    const canonicalTarget = fs.realpathSync(targetPath);
    return !isWithinPath(canonicalRoot, canonicalTarget);
  } catch {
    return true;
  }
}

function upgradeFindingToExecutable(ctx: ScanContext, filePath: string): void {
  for (let i = 0; i < ctx.findings.length; i += 1) {
    const existing = ctx.findings[i];
    if (existing !== undefined && existing.filePath === filePath && !existing.executesCommands) {
      ctx.findings[i] = {
        ...existing,
        executesCommands: true,
        plainSummary:
          existing.plainSummary === describeLinkedFinding(false)
            ? describeLinkedFinding(true)
            : describeFinding(existing.kind, true),
      };
      return;
    }
  }
}

function pushFinding(ctx: ScanContext, finding: UntrustedConfigFinding): void {
  if (ctx.recordedPaths.has(finding.filePath)) {
    return;
  }
  ctx.recordedPaths.add(finding.filePath);
  ctx.findings.push(finding);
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

function classifyClaudePath(relSegments: readonly string[]): Classification {
  const first = (relSegments[0] ?? '').toLowerCase();
  if (first === 'rules') {
    const leaf = (relSegments[relSegments.length - 1] ?? '').toLowerCase();
    return {
      kind: 'claude-rules',
      inspectCommands: relSegments.length > 1 && !leaf.endsWith('.md') ? 'always' : 'none',
    };
  }
  if (first === 'skills') {
    return { kind: 'claude-skills', inspectCommands: 'always' };
  }
  if (first === 'agents') {
    return { kind: 'claude-agents', inspectCommands: 'always' };
  }
  if (first === 'commands') {
    return { kind: 'claude-commands', inspectCommands: 'always' };
  }
  if (relSegments.length === 1) {
    if (first === 'settings.json' || first === 'settings.local.json') {
      return { kind: 'claude-settings-hooks', inspectCommands: 'settings' };
    }
    if (first === 'claude.md' || first === 'claude.local.md') {
      return { kind: 'claude-instructions', inspectCommands: 'none' };
    }
  }
  return { kind: 'claude-settings-hooks', inspectCommands: 'always' };
}

function classifyClaudeEntry(relSegments: readonly string[]): Classification {
  const first = (relSegments[0] ?? '').toLowerCase();
  if (first === 'rules') {
    return { kind: 'claude-rules', inspectCommands: 'none' };
  }
  return classifyClaudePath(relSegments);
}

function isSettingsJsonPath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base === 'settings.json' || base === 'settings.local.json';
}

const INSPECT_MODE_RANK: Record<InspectCommandsMode, number> = {
  none: 0,
  settings: 1,
  always: 2,
};

const COMMAND_CAPABLE_KINDS: ReadonlySet<AgentConfigKind> = new Set([
  'claude-settings-hooks',
  'mcp-config',
  'claude-skills',
  'claude-agents',
  'claude-commands',
]);

function classifyWorkspaceTarget(
  targetPath: string,
  anchorRoot: string,
  resolvedWorkspace: string,
): Classification | null {
  const claudeDir = path.join(anchorRoot, '.claude');
  if (targetPath !== claudeDir && isWithinPath(claudeDir, targetPath)) {
    return classifyClaudePath(path.relative(claudeDir, targetPath).split(path.sep));
  }
  if (path.dirname(targetPath) === anchorRoot) {
    return TOP_LEVEL_FILE_SPECS.get(path.basename(targetPath).toLowerCase()) ?? null;
  }
  if (
    anchorRoot === resolvedWorkspace &&
    isWithinPath(path.join(resolvedWorkspace, '_bmad'), targetPath)
  ) {
    return {
      kind: 'agents-instructions',
      inspectCommands: isExecutableScriptPath(targetPath) ? 'always' : 'none',
    };
  }
  return null;
}

function mergeTargetAndLinkClassification(
  targetOwn: Classification | null,
  linkClass: Classification,
): { readonly classification: Classification; readonly useLinkFormat: boolean } {
  if (targetOwn === null) {
    return { classification: linkClass, useLinkFormat: true };
  }
  const targetInspect = INSPECT_MODE_RANK[targetOwn.inspectCommands];
  const linkInspect = INSPECT_MODE_RANK[linkClass.inspectCommands];
  if (targetInspect > linkInspect) {
    return { classification: targetOwn, useLinkFormat: false };
  }
  if (targetInspect === linkInspect) {
    const targetKindRank = COMMAND_CAPABLE_KINDS.has(targetOwn.kind) ? 1 : 0;
    const linkKindRank = COMMAND_CAPABLE_KINDS.has(linkClass.kind) ? 1 : 0;
    if (targetKindRank >= linkKindRank) {
      return { classification: targetOwn, useLinkFormat: false };
    }
  }
  return { classification: linkClass, useLinkFormat: true };
}

function recordSymlinkEntry(
  filePath: string,
  linkTarget: string,
  classification: Classification,
  anchorRoot: string,
  refDepth: number,
  ctx: ScanContext,
  pendingRefs: PendingReferenceScan[],
  enforceContainmentForSymlink: boolean,
  explicitLanguage?: ScriptLanguage,
): void {
  const failClosedExecutes = classification.inspectCommands !== 'none';
  const fp = fingerprintSymlink(filePath, linkTarget);
  const hasExecFrontmatter = fp.content !== undefined && hasExecutableFrontmatter(fp.content);
  const canonicalWorkspace = tryRealpath(ctx.resolvedWorkspace) ?? ctx.resolvedWorkspace;
  const inWorkspace =
    !fp.unverifiable &&
    fp.canonicalTarget !== undefined &&
    isWithinPath(canonicalWorkspace, fp.canonicalTarget);
  const normalizedTarget =
    fp.canonicalTarget !== undefined && inWorkspace
      ? path.join(ctx.resolvedWorkspace, path.relative(canonicalWorkspace, fp.canonicalTarget))
      : fp.canonicalTarget;
  const targetOwn =
    normalizedTarget !== undefined && inWorkspace
      ? classifyWorkspaceTarget(normalizedTarget, anchorRoot, ctx.resolvedWorkspace)
      : null;
  const merged = mergeTargetAndLinkClassification(targetOwn, classification);
  const targetExecutes =
    fp.content !== undefined &&
    (merged.classification.inspectCommands === 'always' ||
      (merged.classification.inspectCommands === 'settings' &&
        hasCommandCapableSettings(fp.content)));
  const symlinkExecutes = failClosedExecutes || hasExecFrontmatter || targetExecutes;
  if (
    fp.unverifiable ||
    (enforceContainmentForSymlink && symlinkEscapesRoot(anchorRoot, filePath))
  ) {
    ctx.unverified = true;
  }
  pushFinding(
    ctx,
    buildSentinelFinding(
      filePath,
      ctx.resolvedWorkspace,
      merged.classification.kind,
      fp.sentinel,
      symlinkExecutes,
      describeLinkedFinding(symlinkExecutes),
    ),
  );
  if (!fp.unverifiable && fp.content !== undefined && normalizedTarget !== undefined) {
    if (inWorkspace && !ctx.recordedPaths.has(normalizedTarget)) {
      recordCandidateFile(
        normalizedTarget,
        merged.classification,
        anchorRoot,
        refDepth,
        ctx,
        pendingRefs,
        enforceContainmentForSymlink,
        merged.useLinkFormat ? filePath : undefined,
        explicitLanguage,
      );
      if (!merged.useLinkFormat) {
        pendingRefs.push({
          sourceFilePath: normalizedTarget,
          content: fp.content,
          kind: classification.kind,
          anchorRoot,
          refDepth,
          pulledInAsExecutable: symlinkExecutes,
          configFormatPath: filePath,
          explicitLanguage,
        });
      } else if (targetOwn !== null) {
        pendingRefs.push({
          sourceFilePath: normalizedTarget,
          content: fp.content,
          kind: targetOwn.kind,
          anchorRoot,
          refDepth,
          pulledInAsExecutable: targetExecutes || symlinkExecutes,
        });
      }
    } else {
      pendingRefs.push({
        sourceFilePath: normalizedTarget,
        content: fp.content,
        kind: classification.kind,
        anchorRoot,
        refDepth,
        pulledInAsExecutable: symlinkExecutes,
        configFormatPath: filePath,
        explicitLanguage,
      });
      if (targetOwn !== null) {
        pendingRefs.push({
          sourceFilePath: normalizedTarget,
          content: fp.content,
          kind: targetOwn.kind,
          anchorRoot,
          refDepth,
          pulledInAsExecutable: targetExecutes || symlinkExecutes,
        });
      }
    }
  }
}

function recordCandidateFile(
  filePath: string,
  classification: Classification,
  anchorRoot: string,
  refDepth: number,
  ctx: ScanContext,
  pendingRefs: PendingReferenceScan[],
  enforceContainmentForSymlink: boolean,
  configFormatPath?: string,
  explicitLanguage?: ScriptLanguage,
): void {
  if (ctx.recordedPaths.has(filePath)) {
    return;
  }
  const result = readCandidateFile(filePath);
  if (result.status === 'skip') {
    return;
  }
  const failClosedExecutes = classification.inspectCommands !== 'none';
  if (result.status === 'unreadable') {
    ctx.unverified = true;
    pushFinding(
      ctx,
      buildUnreadableFinding(
        filePath,
        ctx.resolvedWorkspace,
        classification.kind,
        result.code,
        failClosedExecutes,
      ),
    );
    return;
  }
  if (result.status === 'symlink') {
    recordSymlinkEntry(
      filePath,
      result.linkTarget,
      classification,
      anchorRoot,
      refDepth,
      ctx,
      pendingRefs,
      enforceContainmentForSymlink,
      explicitLanguage,
    );
    return;
  }
  if (result.status === 'oversized') {
    ctx.unverified = true;
    pushFinding(
      ctx,
      buildSentinelFinding(
        filePath,
        ctx.resolvedWorkspace,
        classification.kind,
        `oversized:${String(result.size)}:${String(result.mtimeMs)}`,
        failClosedExecutes,
        failClosedExecutes
          ? 'Folder setup file is too large to inspect safely and could include automatic commands.'
          : 'Instruction file is too large to inspect completely.',
      ),
    );
    return;
  }
  const hasExecFrontmatter = hasExecutableFrontmatter(result.content);
  const executesCommands =
    classification.inspectCommands === 'always'
      ? true
      : classification.inspectCommands === 'settings'
        ? hasCommandCapableSettings(result.content)
        : hasExecFrontmatter;
  pushFinding(ctx, {
    filePath,
    relativePath: normalizeRelativePath(ctx.resolvedWorkspace, filePath),
    kind: classification.kind,
    sha256: computeSha256(result.content),
    plainSummary: describeFinding(classification.kind, executesCommands),
    executesCommands,
  });
  if (
    explicitLanguage !== undefined ||
    isAnalyzableScript(configFormatPath ?? filePath, result.content, executesCommands)
  ) {
    ctx.analyzedScriptModes.add(`${filePath}\0${explicitLanguage ?? 'auto'}`);
  }
  pendingRefs.push({
    sourceFilePath: filePath,
    content: result.content,
    kind: classification.kind,
    anchorRoot,
    refDepth,
    pulledInAsExecutable: executesCommands,
    configFormatPath,
    explicitLanguage,
  });
}

function ensureScriptModeQueued(
  targetPath: string,
  explicitLanguage: ScriptLanguage | undefined,
  item: PendingReferenceScan,
  ctx: ScanContext,
  pendingRefs: PendingReferenceScan[],
): void {
  const modeKey = `${targetPath}\0${explicitLanguage ?? 'auto'}`;
  const result = readCandidateFile(targetPath);
  if (result.status === 'file') {
    ctx.analyzedScriptModes.add(modeKey);
    pendingRefs.push({
      sourceFilePath: targetPath,
      content: result.content,
      kind: item.kind,
      anchorRoot: item.anchorRoot,
      refDepth: item.refDepth + 1,
      pulledInAsExecutable: true,
      explicitLanguage,
    });
    return;
  }
  if (result.status === 'symlink') {
    const fp = fingerprintSymlink(targetPath, result.linkTarget);
    if (!fp.unverifiable && fp.content !== undefined && fp.canonicalTarget !== undefined) {
      const canonicalWorkspace = tryRealpath(ctx.resolvedWorkspace) ?? ctx.resolvedWorkspace;
      const normalizedTarget = isWithinPath(canonicalWorkspace, fp.canonicalTarget)
        ? path.join(ctx.resolvedWorkspace, path.relative(canonicalWorkspace, fp.canonicalTarget))
        : fp.canonicalTarget;
      upgradeFindingToExecutable(ctx, normalizedTarget);
      ctx.analyzedScriptModes.add(modeKey);
      ctx.analyzedScriptModes.add(`${normalizedTarget}\0${explicitLanguage ?? 'auto'}`);
      pendingRefs.push({
        sourceFilePath: normalizedTarget,
        content: fp.content,
        kind: item.kind,
        anchorRoot: item.anchorRoot,
        refDepth: item.refDepth + 1,
        pulledInAsExecutable: true,
        configFormatPath: targetPath,
        explicitLanguage,
      });
      return;
    }
  }
  ctx.unverified = true;
  pushFinding(
    ctx,
    buildSentinelFinding(
      `${targetPath}#reread:${explicitLanguage ?? 'auto'}`,
      ctx.resolvedWorkspace,
      item.kind,
      `reread-unverified:${targetPath}:${result.status}`,
      true,
      'Referenced script changed or could not be re-inspected completely.',
    ),
  );
}

function inspectIntermediateDirectories(
  anchorRoot: string,
  targetPath: string,
  kind: AgentConfigKind,
  executesCommands: boolean,
  ctx: ScanContext,
): 'ok' | 'stopped' {
  const relDir = path.relative(anchorRoot, path.dirname(targetPath));
  let current = anchorRoot;
  for (const segment of relDir.split(path.sep)) {
    if (segment === '' || segment === '.') {
      continue;
    }
    current = path.join(current, segment);
    const inspection = inspectDirectory(current);
    if (inspection.status === 'unreadable') {
      ctx.unverified = true;
      pushFinding(
        ctx,
        buildUnreadableFinding(
          current,
          ctx.resolvedWorkspace,
          kind,
          inspection.code,
          executesCommands,
        ),
      );
      return 'stopped';
    }
    if (inspection.status === 'symlink') {
      const fp = fingerprintSymlink(current, inspection.linkTarget);
      if (fp.unverifiable || symlinkEscapesRoot(anchorRoot, current)) {
        ctx.unverified = true;
      }
      pushFinding(
        ctx,
        buildSentinelFinding(
          current,
          ctx.resolvedWorkspace,
          kind,
          fp.sentinel,
          executesCommands,
          describeLinkedFinding(executesCommands),
        ),
      );
      return 'stopped';
    }
  }
  return 'ok';
}

function resolveCandidateRefPaths(ref: PulledInReference, anchorRoot: string): string[] {
  const bases = [ref.resolvedPath];
  if (ref.fallbackBaseDir !== undefined) {
    const altBase = path.resolve(ref.fallbackBaseDir, ref.rawToken);
    if (altBase !== ref.resolvedPath && isWithinPath(anchorRoot, altBase)) {
      bases.push(altBase);
    }
  }
  const existing: string[] = [];
  const seen = new Set<string>();
  const addExisting = (candidate: string): void => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      existing.push(candidate);
    }
  };
  for (const base of bases) {
    if (inspectDirectory(base).status !== 'directory') {
      try {
        fs.lstatSync(base);
        addExisting(base);
      } catch {
        // continue probing extensions
      }
    }
    if (ref.probeExtensions !== undefined) {
      for (const ext of ref.probeExtensions) {
        const candidate = `${base}${ext}`;
        try {
          fs.lstatSync(candidate);
          addExisting(candidate);
        } catch {
          // continue probing
        }
      }
    }
  }
  return existing.length > 0 ? existing : [ref.resolvedPath];
}

function processPulledInReferences(ctx: ScanContext, pendingRefs: PendingReferenceScan[]): void {
  while (pendingRefs.length > 0) {
    const item = pendingRefs.shift();
    if (item === undefined) {
      break;
    }
    const formatPath = item.configFormatPath ?? item.sourceFilePath;
    const isJsonConfig = path.extname(formatPath).toLowerCase() === '.json';
    const allowShellBangBlocks = item.kind === 'claude-commands' || item.kind === 'claude-skills';
    const isScript =
      item.explicitLanguage !== undefined ||
      isAnalyzableScript(formatPath, item.content, item.pulledInAsExecutable);
    if (isScript) {
      ctx.analyzedScriptModes.add(`${item.sourceFilePath}\0${item.explicitLanguage ?? 'auto'}`);
    }
    const refs = isScript
      ? extractScriptLoadedReferences({
          sourceFilePath: item.sourceFilePath,
          formatFilePath: formatPath,
          content: item.content,
          scanDir: item.anchorRoot,
          homeDir: ctx.homeDir,
          collectShellCommandRefs,
          ...(item.explicitLanguage !== undefined
            ? { explicitLanguage: item.explicitLanguage }
            : {}),
        })
      : extractPulledInReferences({
          sourceFilePath: item.sourceFilePath,
          content: item.content,
          isJsonConfig,
          isSettingsJson: isSettingsJsonPath(formatPath),
          allowShellBangBlocks,
          workspaceRoot: ctx.resolvedWorkspace,
          scanDir: item.anchorRoot,
          homeDir: ctx.homeDir,
          isBenignSettingEntry,
        });

    if (item.refDepth >= MAX_REFERENCE_DEPTH) {
      if (
        refs.length > 0 &&
        (isScript || refs.some((ref) => ref.executesCommands || ref.unverifiable === true))
      ) {
        ctx.unverified = true;
        pushFinding(
          ctx,
          buildSentinelFinding(
            `${item.sourceFilePath}#ref-depth`,
            ctx.resolvedWorkspace,
            item.kind,
            `ref-depth-truncated:${item.sourceFilePath}`,
            true,
            'Too many nested script or command references were found to inspect completely.',
          ),
        );
      }
      continue;
    }

    for (const ref of refs) {
      if (ctx.refBudget.remaining <= 0) {
        if (!ctx.refBudget.truncated) {
          ctx.refBudget.truncated = true;
          ctx.unverified = true;
          pushFinding(
            ctx,
            buildSentinelFinding(
              `${item.sourceFilePath}#ref-budget`,
              ctx.resolvedWorkspace,
              item.kind,
              `ref-truncated:${item.sourceFilePath}`,
              ref.executesCommands,
              'Too many linked instruction or script files were found to inspect completely.',
            ),
          );
        }
        return;
      }
      ctx.refBudget.remaining -= 1;

      if (ref.unverifiable === true) {
        ctx.unverified = true;
        pushFinding(
          ctx,
          buildSentinelFinding(
            `${item.sourceFilePath}#unverifiable:${ref.rawToken}`,
            ctx.resolvedWorkspace,
            item.kind,
            `unverifiable-ref:${item.sourceFilePath}:${ref.reason ?? 'dynamic'}:${ref.rawToken}`,
            true,
            'Includes dynamic or external commands whose loaded files cannot be verified completely.',
          ),
        );
        continue;
      }

      for (const resolvedTargetPath of resolveCandidateRefPaths(ref, item.anchorRoot)) {
        if (!isWithinPath(item.anchorRoot, resolvedTargetPath)) {
          ctx.unverified = true;
          pushFinding(
            ctx,
            buildSentinelFinding(
              `${item.sourceFilePath}#ref:${ref.rawToken}`,
              ctx.resolvedWorkspace,
              item.kind,
              `external-ref:${item.sourceFilePath}:${resolvedTargetPath}`,
              ref.executesCommands,
              'References instructions or scripts outside this folder.',
            ),
          );
          continue;
        }

        if (
          inspectIntermediateDirectories(
            item.anchorRoot,
            resolvedTargetPath,
            item.kind,
            ref.executesCommands,
            ctx,
          ) === 'stopped'
        ) {
          continue;
        }

        const targetClassification: Classification = {
          kind: item.kind,
          inspectCommands: ref.executesCommands ? 'always' : 'none',
        };
        const beforeCount = ctx.findings.length;
        const alreadyRecorded = ctx.recordedPaths.has(resolvedTargetPath);
        recordCandidateFile(
          resolvedTargetPath,
          targetClassification,
          item.anchorRoot,
          item.refDepth + 1,
          ctx,
          pendingRefs,
          true,
          undefined,
          ref.explicitLanguage,
        );
        if (ref.executesCommands && alreadyRecorded) {
          upgradeFindingToExecutable(ctx, resolvedTargetPath);
        }
        if (
          ref.executesCommands &&
          ctx.recordedPaths.has(resolvedTargetPath) &&
          !ctx.analyzedScriptModes.has(`${resolvedTargetPath}\0${ref.explicitLanguage ?? 'auto'}`)
        ) {
          ensureScriptModeQueued(resolvedTargetPath, ref.explicitLanguage, item, ctx, pendingRefs);
        }
        if (!alreadyRecorded && ctx.findings.length === beforeCount) {
          const dirState = inspectDirectory(resolvedTargetPath);
          if (dirState.status === 'directory') {
            if (ref.explicit && ref.executesCommands) {
              ctx.unverified = true;
              pushFinding(
                ctx,
                buildSentinelFinding(
                  resolvedTargetPath,
                  ctx.resolvedWorkspace,
                  item.kind,
                  `dir-ref:${resolvedTargetPath}`,
                  true,
                  'References a script folder that could not be verified completely.',
                ),
              );
            }
          } else if (ref.explicit && ref.executesCommands) {
            ctx.unverified = true;
            pushFinding(
              ctx,
              buildSentinelFinding(
                resolvedTargetPath,
                ctx.resolvedWorkspace,
                item.kind,
                `missing-ref:${resolvedTargetPath}`,
                true,
                'References a script or helper file that could not be verified.',
              ),
            );
          }
        }
      }
    }
  }
}

interface TreeWalkOptions {
  readonly currentDir: string;
  readonly relSegments: readonly string[];
  readonly anchorRoot: string;
  readonly maxDepth: number;
  readonly depth: number;
  readonly budget: ScanBudget;
  readonly classifyEntry: (
    relSegments: readonly string[],
    isDirectoryOrLink: boolean,
  ) => Classification;
  readonly nextDepthForDir: (relSegments: readonly string[], currentDepth: number) => number;
}

function walkTree(
  options: TreeWalkOptions,
  ctx: ScanContext,
  pendingRefs: PendingReferenceScan[],
): void {
  const folderClass = options.classifyEntry(options.relSegments, true);
  const folderFailClosed = folderClass.inspectCommands !== 'none';
  const entriesResult = readSortedEntries(options.currentDir);
  if (entriesResult.status === 'unreadable') {
    ctx.unverified = true;
    pushFinding(
      ctx,
      buildUnreadableFinding(
        options.currentDir,
        ctx.resolvedWorkspace,
        folderClass.kind,
        entriesResult.code,
        folderFailClosed,
      ),
    );
    return;
  }

  for (const entry of entriesResult.entries) {
    if (options.budget.remaining <= 0) {
      if (!options.budget.truncated) {
        options.budget.truncated = true;
        ctx.unverified = true;
        pushFinding(
          ctx,
          buildSentinelFinding(
            options.currentDir,
            ctx.resolvedWorkspace,
            folderClass.kind,
            `truncated:${options.currentDir}`,
            folderFailClosed,
            describeTruncationFinding(folderClass.kind),
          ),
        );
      }
      return;
    }
    options.budget.remaining -= 1;
    const entryPath = path.join(options.currentDir, entry);
    const nextRel = [...options.relSegments, entry];
    const inspection = inspectDirectory(entryPath);
    if (inspection.status === 'unreadable') {
      const cls = options.classifyEntry(nextRel, true);
      ctx.unverified = true;
      pushFinding(
        ctx,
        buildUnreadableFinding(
          entryPath,
          ctx.resolvedWorkspace,
          cls.kind,
          inspection.code,
          cls.inspectCommands !== 'none',
        ),
      );
      continue;
    }
    if (inspection.status === 'symlink') {
      const cls = options.classifyEntry(nextRel, true);
      recordSymlinkEntry(
        entryPath,
        inspection.linkTarget,
        cls,
        options.anchorRoot,
        0,
        ctx,
        pendingRefs,
        false,
      );
      continue;
    }
    if (inspection.status === 'directory') {
      const cls = options.classifyEntry(nextRel, true);
      if (options.depth < options.maxDepth) {
        walkTree(
          {
            ...options,
            currentDir: entryPath,
            relSegments: nextRel,
            depth: options.nextDepthForDir(nextRel, options.depth),
          },
          ctx,
          pendingRefs,
        );
      } else {
        ctx.unverified = true;
        pushFinding(
          ctx,
          buildSentinelFinding(
            entryPath,
            ctx.resolvedWorkspace,
            cls.kind,
            `depth-truncated:${entryPath}`,
            cls.inspectCommands !== 'none',
            'Too many nested folders were found to inspect every file completely.',
          ),
        );
      }
      continue;
    }
    const fileClass = options.classifyEntry(nextRel, false);
    recordCandidateFile(entryPath, fileClass, options.anchorRoot, 0, ctx, pendingRefs, false);
  }
}

const CLAUDE_TOP_LEVEL_SUBDIRS = new Set(['rules', 'skills', 'agents', 'commands']);

const TOP_LEVEL_FILE_SPECS: ReadonlyMap<string, Classification> = new Map([
  ['claude.md', { kind: 'claude-instructions', inspectCommands: 'none' }],
  ['claude.local.md', { kind: 'claude-instructions', inspectCommands: 'none' }],
  ['.mcp.json', { kind: 'mcp-config', inspectCommands: 'always' }],
  ['agents.md', { kind: 'agents-instructions', inspectCommands: 'none' }],
]);

function inspectConfigRootDirectory(
  rootDir: string,
  kind: AgentConfigKind,
  executesCommands: boolean,
  linkedSummary: string,
  ctx: ScanContext,
): boolean {
  const state = inspectDirectory(rootDir);
  if (state.status === 'unreadable') {
    ctx.unverified = true;
    pushFinding(
      ctx,
      buildUnreadableFinding(rootDir, ctx.resolvedWorkspace, kind, state.code, executesCommands),
    );
    return false;
  }
  if (state.status === 'symlink') {
    const fp = fingerprintSymlink(rootDir, state.linkTarget);
    if (fp.unverifiable) {
      ctx.unverified = true;
    }
    pushFinding(
      ctx,
      buildSentinelFinding(
        rootDir,
        ctx.resolvedWorkspace,
        kind,
        fp.sentinel,
        executesCommands,
        linkedSummary,
      ),
    );
    return false;
  }
  return state.status === 'directory';
}

function scanClaudeRoot(
  claudeDir: string,
  anchorRoot: string,
  ctx: ScanContext,
  pendingRefs: PendingReferenceScan[],
): void {
  if (
    !inspectConfigRootDirectory(
      claudeDir,
      'claude-settings-hooks',
      true,
      'Linked assistant settings folder that could include instructions or automatic commands from another location.',
      ctx,
    )
  ) {
    return;
  }

  const budget: ScanBudget = { remaining: MAX_SCAN_ENTRIES, truncated: false };
  walkTree(
    {
      currentDir: claudeDir,
      relSegments: [],
      anchorRoot,
      maxDepth: MAX_SCAN_DEPTH,
      depth: 0,
      budget,
      classifyEntry: (rel, isDirOrLink) =>
        isDirOrLink ? classifyClaudeEntry(rel) : classifyClaudePath(rel),
      nextDepthForDir: (rel, currentDepth) =>
        rel.length === 1 && CLAUDE_TOP_LEVEL_SUBDIRS.has((rel[0] ?? '').toLowerCase())
          ? 0
          : currentDepth + 1,
    },
    ctx,
    pendingRefs,
  );
}

function scanBmadRoot(
  bmadDir: string,
  ctx: ScanContext,
  pendingRefs: PendingReferenceScan[],
): void {
  if (
    !inspectConfigRootDirectory(
      bmadDir,
      'agents-instructions',
      false,
      describeLinkedFinding(false),
      ctx,
    )
  ) {
    return;
  }

  const budget: ScanBudget = { remaining: MAX_SCAN_ENTRIES, truncated: false };
  walkTree(
    {
      currentDir: bmadDir,
      relSegments: [],
      anchorRoot: ctx.resolvedWorkspace,
      maxDepth: MAX_BMAD_DEPTH,
      depth: 0,
      budget,
      classifyEntry: (rel, isDirOrLink) => ({
        kind: 'agents-instructions',
        inspectCommands:
          !isDirOrLink && isExecutableScriptPath(rel[rel.length - 1] ?? '') ? 'always' : 'none',
      }),
      nextDepthForDir: (_rel, currentDepth) => currentDepth + 1,
    },
    ctx,
    pendingRefs,
  );
}

export class WorkspaceTrustScanner {
  private readonly homeDir: string;
  private readonly canonicalHomeDir: string;
  private readonly canonicalClaudeConfigDir: string | null;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly auditRepo: AuditRepository,
    options?: WorkspaceTrustScannerOptions,
  ) {
    this.homeDir = path.resolve(options?.homeDir ?? os.homedir());
    this.canonicalHomeDir = tryRealpath(this.homeDir) ?? this.homeDir;
    const rawConfigDir = process.env['CLAUDE_CONFIG_DIR']?.trim() ?? '';
    if (rawConfigDir !== '') {
      const resolvedConfigDir = path.resolve(rawConfigDir);
      this.canonicalClaudeConfigDir = tryRealpath(resolvedConfigDir) ?? resolvedConfigDir;
    } else {
      this.canonicalClaudeConfigDir = null;
    }
  }

  private isUserHomeDirectory(dirPath: string): boolean {
    return (tryRealpath(dirPath) ?? dirPath) === this.canonicalHomeDir;
  }

  private isUserClaudeConfigDir(dirPath: string): boolean {
    if (this.canonicalClaudeConfigDir === null) {
      return false;
    }
    return (tryRealpath(dirPath) ?? path.resolve(dirPath)) === this.canonicalClaudeConfigDir;
  }

  assess(workspacePath: string, _sessionId?: string): WorkspaceTrustAssessment {
    const resolvedWorkspace = path.resolve(workspacePath);
    const { findings, unverified } = this.discoverFindings(resolvedWorkspace);
    const snapshotSha256 = computeSnapshotSha256(findings, unverified);
    if (findings.length === 0) {
      return {
        workspacePath: resolvedWorkspace,
        requiresPrompt: false,
        decision: 'ignore',
        settingSources: [],
        snapshotSha256,
        findings: [],
      };
    }

    const store = readTrustStore(this.configStore);
    const saved = Object.hasOwn(store, resolvedWorkspace) ? store[resolvedWorkspace] : undefined;
    const allMatched =
      saved !== undefined &&
      Object.keys(saved.fingerprints).length === findings.length &&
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
        snapshotSha256,
        findings,
      };
    }

    return {
      workspacePath: resolvedWorkspace,
      requiresPrompt: true,
      decision: 'ignore',
      settingSources: [],
      snapshotSha256,
      findings,
    };
  }

  recordDecision(
    workspacePath: string,
    decision: WorkspaceTrustDecision,
    sessionId = 'workspace-trust',
    expectedSnapshotSha256?: string,
  ): WorkspaceTrustAssessment {
    const resolvedWorkspace = path.resolve(workspacePath);
    const { findings, unverified } = this.discoverFindings(resolvedWorkspace);
    const snapshotSha256 = computeSnapshotSha256(findings, unverified);

    if (decision === 'trust' && unverified) {
      return this.refuseTrust(
        resolvedWorkspace,
        sessionId,
        snapshotSha256,
        findings,
        'Could not trust folder because some AI instructions could not be inspected completely',
      );
    }

    if (decision === 'trust' && expectedSnapshotSha256 !== snapshotSha256) {
      return this.refuseTrust(
        resolvedWorkspace,
        sessionId,
        snapshotSha256,
        findings,
        'Could not trust folder because AI instruction files changed while awaiting confirmation',
      );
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
      snapshotSha256,
      findings,
    };
  }

  private refuseTrust(
    resolvedWorkspace: string,
    sessionId: string,
    snapshotSha256: string,
    findings: UntrustedConfigFinding[],
    userIntent: string,
  ): WorkspaceTrustAssessment {
    this.auditRepo.append(
      createAuditEntry(sessionId, 'security:workspace-config-ignored', 'failure', userIntent, {
        workspacePath: resolvedWorkspace,
        findingCount: findings.length,
      }),
    );
    return {
      workspacePath: resolvedWorkspace,
      requiresPrompt: true,
      decision: 'ignore',
      settingSources: [],
      snapshotSha256,
      findings,
    };
  }

  private discoverFindings(resolvedWorkspace: string): DiscoveryResult {
    const ctx: ScanContext = {
      resolvedWorkspace,
      homeDir: this.homeDir,
      findings: [],
      recordedPaths: new Set<string>(),
      analyzedScriptModes: new Set<string>(),
      refBudget: { remaining: MAX_REFERENCE_BUDGET, truncated: false },
      unverified: false,
    };
    const pendingRefs: PendingReferenceScan[] = [];
    const directories = getDirectoriesToScan(resolvedWorkspace, this.homeDir);

    for (const dir of directories) {
      const entriesResult = readSortedEntries(dir);
      if (entriesResult.status === 'unreadable') {
        if (!isMissingErrno(entriesResult.code)) {
          ctx.unverified = true;
          pushFinding(
            ctx,
            buildUnreadableFinding(
              dir,
              resolvedWorkspace,
              'claude-settings-hooks',
              entriesResult.code,
              true,
            ),
          );
        }
        continue;
      }

      for (const entry of entriesResult.entries) {
        const lower = entry.toLowerCase();
        const entryPath = path.join(dir, entry);
        const topLevelSpec = TOP_LEVEL_FILE_SPECS.get(lower);
        if (lower === '.claude') {
          if (this.isUserHomeDirectory(dir) || this.isUserClaudeConfigDir(entryPath)) {
            continue;
          }
          scanClaudeRoot(entryPath, dir, ctx, pendingRefs);
        } else if (topLevelSpec !== undefined) {
          recordCandidateFile(entryPath, topLevelSpec, dir, 0, ctx, pendingRefs, false);
        } else if (dir === resolvedWorkspace && lower === '_bmad') {
          scanBmadRoot(entryPath, ctx, pendingRefs);
        }
      }
    }

    processPulledInReferences(ctx, pendingRefs);
    return { findings: ctx.findings, unverified: ctx.unverified };
  }
}
