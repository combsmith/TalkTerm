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

interface PersistedWorkspaceTrust {
  readonly decision: WorkspaceTrustDecision;
  readonly fingerprints: Record<string, string>;
}

interface WorkspaceTrustScannerOptions {
  homeDir?: string;
}

interface CandidateConfigSpec {
  readonly segments: readonly string[];
  readonly kind: AgentConfigKind;
  readonly inspectCommands: 'none' | 'always' | 'settings-hooks';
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
  { segments: ['CLAUDE.md'], kind: 'claude-instructions', inspectCommands: 'none' },
  { segments: ['.mcp.json'], kind: 'mcp-config', inspectCommands: 'always' },
  { segments: ['AGENTS.md'], kind: 'agents-instructions', inspectCommands: 'none' },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDirectoryNoFollow(dirPath: string): boolean {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// O_NOFOLLOW is undefined on Windows at runtime despite the Node typings.
const NO_FOLLOW_FLAG: number =
  (fs.constants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;

function readRegularFile(filePath: string): Buffer | null {
  let fd: number | null = null;
  try {
    // Open without following symlinks, then check and read via the same descriptor
    // so the file cannot change between the check and the read (TOCTOU).
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW_FLAG);
    if (!fs.fstatSync(fd).isFile()) {
      return null;
    }
    return fs.readFileSync(fd);
  } catch {
    return null;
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

function scanRulesDirectory(
  dir: string,
  resolvedWorkspace: string,
  findings: UntrustedConfigFinding[],
): void {
  const claudeDir = path.join(dir, '.claude');
  const rulesDir = path.join(claudeDir, 'rules');
  if (!isDirectoryNoFollow(claudeDir) || !isDirectoryNoFollow(rulesDir)) {
    return;
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(rulesDir).sort();
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.md')) {
      continue;
    }
    const filePath = path.join(rulesDir, entry);
    const content = readRegularFile(filePath);
    if (content === null) {
      continue;
    }
    findings.push({
      filePath,
      relativePath: path.relative(resolvedWorkspace, filePath),
      kind: 'claude-rules',
      sha256: computeSha256(content),
      plainSummary: describeFinding('claude-rules', false),
      executesCommands: false,
    });
  }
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

    if (allMatched) {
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
      for (const spec of CANDIDATE_CONFIGS) {
        if (spec.segments[0] === '.claude' && !isDirectoryNoFollow(path.join(dir, '.claude'))) {
          continue;
        }
        const filePath = path.join(dir, ...spec.segments);
        const content = readRegularFile(filePath);
        if (content === null) {
          continue;
        }
        const executesCommands =
          spec.inspectCommands === 'always'
            ? true
            : spec.inspectCommands === 'settings-hooks'
              ? hasNonEmptyHooks(content)
              : false;

        findings.push({
          filePath,
          relativePath: path.relative(resolvedWorkspace, filePath),
          kind: spec.kind,
          sha256: computeSha256(content),
          plainSummary: describeFinding(spec.kind, executesCommands),
          executesCommands,
        });
      }

      scanRulesDirectory(dir, resolvedWorkspace, findings);
    }

    return findings;
  }
}
