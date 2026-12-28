import path from 'node:path';
import { createAuditEntry, type AuditOutcome } from '../../shared/types/domain/audit-entry';
import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import type { Preference } from '../../shared/types/domain/preference';
import type { UpdateStatus } from '../../shared/types/domain/updater';
import type {
  SessionOrigin,
  WritebackResult,
  WritebackTarget,
} from '../../shared/types/domain/writeback';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import type { SessionRepository } from '../../shared/types/ports/session-repository';
import type { ConfigStore } from '../storage/electron-config-store';
import type { RecordChoiceParams, RecordChoiceResult } from '../storage/preference-tracker';
import type { WebContents } from './agent-ipc-handler';
import type { IPCMain, IPCRegistrar } from './ipc-registrar';
import { validateString } from './validate-string';

export interface PreferenceTrackerPort {
  recordChoice(params: RecordChoiceParams): RecordChoiceResult;
  listPreferences(agentType: string, workspacePath: string): Preference[];
  resetPreferences(workspacePath?: string, agentType?: string): number;
}

export interface WritebackDeps {
  readonly detectOrigin: (workspacePath: string) => SessionOrigin;
  readonly execute: (
    workspacePath: string,
    target: WritebackTarget,
    content: string,
  ) => Promise<WritebackResult>;
}

export interface UpdaterPort {
  getStatus(): UpdateStatus;
  checkForUpdates(): UpdateStatus;
  quitAndInstall(): boolean;
  onStatusChange?(listener: (status: UpdateStatus) => void): () => void;
}

interface ApprovedWorkspace {
  readonly workspacePath: string;
  readonly sessionId: string | undefined;
}

const WRITEBACK_POLICY_REJECTIONS = new Set<string>([
  'Files can only be saved inside your project folder.',
  'Pull request output files must stay inside your project folder.',
  'Please choose a valid file path inside your project folder.',
  'That branch name cannot be used. Please use letters, numbers, dashes, or slashes.',
]);

const WRITEBACK_INTENT_LABELS: Record<WritebackTarget['type'], string> = {
  'local-file': 'Save output to project file',
  'pull-request': 'Open pull request with output',
  'ado-work-item': 'Update work item with output',
  'mcp-system': 'Send output to connected system',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateRecordChoiceParams(raw: unknown): RecordChoiceParams {
  if (!isPlainObject(raw)) {
    throw new Error('Preference payload must be a plain object');
  }
  const agentType = validateString(raw['agentType'], 'agentType');
  const workspacePath = validateString(raw['workspacePath'], 'workspacePath');
  const key = validateString(raw['key'], 'key');
  const value = validateString(raw['value'], 'value');
  const rawSessionId = raw['sessionId'];
  if (rawSessionId !== undefined) {
    const sessionId = validateString(rawSessionId, 'sessionId');
    return { sessionId, agentType, workspacePath, key, value };
  }
  return { agentType, workspacePath, key, value };
}

function validateWritebackTarget(raw: unknown): WritebackTarget {
  if (!isPlainObject(raw)) {
    throw new Error('Writeback target must be a plain object');
  }
  switch (raw['type']) {
    case 'local-file':
      return {
        type: 'local-file',
        filePath: validateString(raw['filePath'], 'filePath'),
      };
    case 'pull-request':
      return {
        type: 'pull-request',
        repoPath: validateString(raw['repoPath'], 'repoPath'),
        branchName: validateString(raw['branchName'], 'branchName'),
        prTitle: validateString(raw['prTitle'], 'prTitle'),
      };
    case 'ado-work-item':
      return {
        type: 'ado-work-item',
        workItemId: validateString(raw['workItemId'], 'workItemId'),
        project: validateString(raw['project'], 'project'),
      };
    case 'mcp-system':
      return {
        type: 'mcp-system',
        systemName: validateString(raw['systemName'], 'systemName'),
        targetPath: validateString(raw['targetPath'], 'targetPath'),
      };
    default:
      throw new Error('Invalid writeback target type');
  }
}

function getTargetLocation(target: WritebackTarget): string {
  switch (target.type) {
    case 'local-file':
      return target.filePath;
    case 'pull-request':
      return target.branchName;
    case 'ado-work-item':
      return `${target.project} / #${target.workItemId}`;
    case 'mcp-system':
      return `${target.systemName} → ${target.targetPath}`;
  }
}

function formatWritebackIntent(
  targetType: WritebackTarget['type'],
  outcome: AuditOutcome,
  denied: boolean,
): string {
  if (denied) {
    return 'Writeback request rejected because the destination is not allowed';
  }
  const base = WRITEBACK_INTENT_LABELS[targetType];
  return outcome === 'success' ? base : `${base} (could not complete)`;
}

export class FeatureIPCHandler implements IPCRegistrar {
  constructor(
    private readonly preferenceTracker: PreferenceTrackerPort,
    private readonly writebackDeps: WritebackDeps,
    private readonly updater: UpdaterPort,
    private readonly sessionRepo: Pick<SessionRepository, 'findById'>,
    private readonly configStore: Pick<ConfigStore, 'get'>,
    private readonly auditRepo: Pick<AuditRepository, 'append'>,
    private readonly getWebContents?: () => WebContents | null,
  ) {}

  private resolveAuthoritativeWorkspace(sessionId?: string): ApprovedWorkspace {
    if (sessionId !== undefined) {
      const session = this.sessionRepo.findById(sessionId);
      if (session === null || session.workspacePath.trim().length === 0) {
        throw new Error('No approved workspace found for session');
      }
      return { workspacePath: session.workspacePath, sessionId: session.id };
    }
    const stored = this.configStore.get('workspacePath');
    if (typeof stored !== 'string' || stored.trim().length === 0) {
      throw new Error('No approved workspace is configured');
    }
    return { workspacePath: stored.trim(), sessionId: undefined };
  }

  private assertWorkspaceMatches(requestedPath: string, approvedPath: string): void {
    if (path.resolve(requestedPath) !== path.resolve(approvedPath)) {
      throw new Error('Workspace path is not approved');
    }
  }

  private auditWriteback(
    sessionId: string | undefined,
    target: WritebackTarget,
    outcome: AuditOutcome,
    location: string,
    denied: boolean,
  ): void {
    // audit_entries.session_id has a foreign key referencing sessions(id), so only
    // persist audit rows when a real session was resolved.
    if (sessionId === undefined) {
      return;
    }
    const actionType = target.type === 'local-file' ? 'agent:file-write' : 'agent:command';
    const userIntent = formatWritebackIntent(target.type, outcome, denied);
    const details: Record<string, unknown> = denied
      ? { targetType: target.type, location, reason: 'denied' }
      : { targetType: target.type, location };
    this.auditRepo.append(createAuditEntry(sessionId, actionType, outcome, userIntent, details));
  }

  private async executeAndAuditWriteback(
    approved: ApprovedWorkspace,
    target: WritebackTarget,
    content: string,
  ): Promise<WritebackResult> {
    let result: WritebackResult;
    try {
      result = await this.writebackDeps.execute(approved.workspacePath, target, content);
    } catch {
      this.auditWriteback(approved.sessionId, target, 'failure', getTargetLocation(target), false);
      throw new Error('Could not complete writeback right now.');
    }
    const outcome: AuditOutcome = result.success ? 'success' : 'failure';
    const denied = !result.success && WRITEBACK_POLICY_REJECTIONS.has(result.summary);
    this.auditWriteback(approved.sessionId, target, outcome, result.location, denied);
    return result;
  }

  private sendUpdateStatus(status: UpdateStatus): void {
    const wc = this.getWebContents?.() ?? null;
    if (wc === null || wc.isDestroyed?.() === true) {
      return;
    }
    wc.send(IPC_CHANNELS.UPDATER_STATUS_CHANGED, status);
  }

  register(ipcMain: IPCMain): void {
    ipcMain.handle(IPC_CHANNELS.PREFERENCE_RECORD, (_event: unknown, payload: unknown) => {
      const params = validateRecordChoiceParams(payload);
      const approved = this.resolveAuthoritativeWorkspace(params.sessionId);
      this.assertWorkspaceMatches(params.workspacePath, approved.workspacePath);
      return this.preferenceTracker.recordChoice({
        ...params,
        workspacePath: approved.workspacePath,
      });
    });

    ipcMain.handle(
      IPC_CHANNELS.PREFERENCE_LIST,
      (_event: unknown, agentType: unknown, workspacePath: unknown, sessionId?: unknown) => {
        const validAgentType = validateString(agentType, 'agentType');
        const validWorkspacePath = validateString(workspacePath, 'workspacePath');
        const validSessionId =
          sessionId === undefined ? undefined : validateString(sessionId, 'sessionId');
        const approved = this.resolveAuthoritativeWorkspace(validSessionId);
        this.assertWorkspaceMatches(validWorkspacePath, approved.workspacePath);
        return this.preferenceTracker.listPreferences(validAgentType, approved.workspacePath);
      },
    );

    ipcMain.handle(
      IPC_CHANNELS.PREFERENCE_RESET,
      (_event: unknown, workspacePath?: unknown, agentType?: unknown) => {
        const approved = this.resolveAuthoritativeWorkspace(undefined);
        if (workspacePath !== undefined && workspacePath !== null) {
          const validWorkspacePath = validateString(workspacePath, 'workspacePath');
          this.assertWorkspaceMatches(validWorkspacePath, approved.workspacePath);
        }
        if (agentType === undefined || agentType === null) {
          return this.preferenceTracker.resetPreferences(approved.workspacePath);
        }
        const validAgentType = validateString(agentType, 'agentType');
        return this.preferenceTracker.resetPreferences(approved.workspacePath, validAgentType);
      },
    );

    ipcMain.handle(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN, (_event: unknown, sessionId?: unknown) => {
      const validSessionId =
        sessionId === undefined ? undefined : validateString(sessionId, 'sessionId');
      const approved = this.resolveAuthoritativeWorkspace(validSessionId);
      return this.writebackDeps.detectOrigin(approved.workspacePath);
    });

    ipcMain.handle(
      IPC_CHANNELS.WRITEBACK_EXECUTE,
      (_event: unknown, target: unknown, content: unknown, sessionId?: unknown) => {
        const validTarget = validateWritebackTarget(target);
        if (typeof content !== 'string') {
          throw new Error('content must be a string');
        }
        const validSessionId =
          sessionId === undefined ? undefined : validateString(sessionId, 'sessionId');
        const approved = this.resolveAuthoritativeWorkspace(validSessionId);
        return this.executeAndAuditWriteback(approved, validTarget, content);
      },
    );

    ipcMain.handle(IPC_CHANNELS.UPDATER_GET_STATUS, () => {
      return this.updater.getStatus();
    });

    ipcMain.handle(IPC_CHANNELS.UPDATER_CHECK, () => {
      return this.updater.checkForUpdates();
    });

    ipcMain.handle(IPC_CHANNELS.UPDATER_INSTALL, () => {
      return this.updater.quitAndInstall();
    });

    if (this.getWebContents !== undefined) {
      this.updater.onStatusChange?.((status) => {
        this.sendUpdateStatus(status);
      });
    }
  }
}
