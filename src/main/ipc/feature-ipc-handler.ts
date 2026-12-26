import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import type { Preference } from '../../shared/types/domain/preference';
import type { UpdateStatus } from '../../shared/types/domain/updater';
import type {
  SessionOrigin,
  WritebackResult,
  WritebackTarget,
} from '../../shared/types/domain/writeback';
import type { RecordChoiceParams, RecordChoiceResult } from '../storage/preference-tracker';
import type { IPCMain, IPCRegistrar } from './ipc-registrar';
import { validateString } from './validate-string';

export interface PreferenceTrackerPort {
  recordChoice(params: RecordChoiceParams): RecordChoiceResult;
  listPreferences(agentType: string, workspacePath: string): Preference[];
  resetPreferences(workspacePath?: string): number;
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
}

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

export class FeatureIPCHandler implements IPCRegistrar {
  constructor(
    private readonly preferenceTracker: PreferenceTrackerPort,
    private readonly writebackDeps: WritebackDeps,
    private readonly updater: UpdaterPort,
  ) {}

  register(ipcMain: IPCMain): void {
    ipcMain.handle(IPC_CHANNELS.PREFERENCE_RECORD, (_event: unknown, payload: unknown) => {
      const params = validateRecordChoiceParams(payload);
      return this.preferenceTracker.recordChoice(params);
    });

    ipcMain.handle(
      IPC_CHANNELS.PREFERENCE_LIST,
      (_event: unknown, agentType: unknown, workspacePath: unknown) => {
        const validAgentType = validateString(agentType, 'agentType');
        const validWorkspacePath = validateString(workspacePath, 'workspacePath');
        return this.preferenceTracker.listPreferences(validAgentType, validWorkspacePath);
      },
    );

    ipcMain.handle(IPC_CHANNELS.PREFERENCE_RESET, (_event: unknown, workspacePath?: unknown) => {
      if (workspacePath === undefined || workspacePath === null) {
        return this.preferenceTracker.resetPreferences();
      }
      const validWorkspacePath = validateString(workspacePath, 'workspacePath');
      return this.preferenceTracker.resetPreferences(validWorkspacePath);
    });

    ipcMain.handle(
      IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN,
      (_event: unknown, workspacePath: unknown) => {
        const validWorkspacePath = validateString(workspacePath, 'workspacePath');
        return this.writebackDeps.detectOrigin(validWorkspacePath);
      },
    );

    ipcMain.handle(
      IPC_CHANNELS.WRITEBACK_EXECUTE,
      (_event: unknown, workspacePath: unknown, target: unknown, content: unknown) => {
        const validWorkspacePath = validateString(workspacePath, 'workspacePath');
        const validTarget = validateWritebackTarget(target);
        if (typeof content !== 'string') {
          throw new Error('content must be a string');
        }
        return this.writebackDeps.execute(validWorkspacePath, validTarget, content);
      },
    );

    ipcMain.handle(IPC_CHANNELS.UPDATER_GET_STATUS, () => {
      return this.updater.getStatus();
    });

    ipcMain.handle(IPC_CHANNELS.UPDATER_CHECK, () => {
      return this.updater.checkForUpdates();
    });
  }
}
