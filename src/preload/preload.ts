import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AuditEntry } from '../shared/types/domain/audit-entry';
import { IPC_CHANNELS } from '../shared/types/domain/ipc-channels';
import type { Preference } from '../shared/types/domain/preference';
import type { UpdateStatus } from '../shared/types/domain/updater';
import type {
  WorkspaceTrustAssessment,
  WorkspaceTrustDecision,
} from '../shared/types/domain/workspace-trust';
import type {
  SessionOrigin,
  WritebackResult,
  WritebackTarget,
} from '../shared/types/domain/writeback';

contextBridge.exposeInMainWorld('electronAPI', {
  // Agent
  sendAgentMessage: (sessionId: string, message: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_ACTION, sessionId, message) as Promise<void>,
  cancelAgent: (): void => {
    ipcRenderer.send(IPC_CHANNELS.AGENT_CANCEL);
  },
  respondToConfirmation: (approved: boolean, requestId: string): void => {
    ipcRenderer.send(IPC_CHANNELS.AGENT_CONFIRM, approved, requestId);
  },
  answerAgentQuestions: (answers: Record<string, string>, requestId: string): void => {
    ipcRenderer.send(IPC_CHANNELS.AGENT_ANSWER_QUESTIONS, answers, requestId);
  },
  getSessionAuditHistory: (sessionId: string): Promise<AuditEntry[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIT_GET_SESSION_HISTORY, sessionId) as Promise<AuditEntry[]>,
  onAgentEvent: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_ipcEvent: unknown, data: unknown): void => {
      callback(data);
    };
    ipcRenderer.on(IPC_CHANNELS.AGENT_MESSAGE, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AGENT_MESSAGE, handler);
    };
  },

  // Session
  startSession: (workspacePath: string): Promise<string> =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_START, workspacePath) as Promise<string>,
  resumeSession: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_RESUME, sessionId) as Promise<void>,

  // Settings
  validateApiKey: (key: string): Promise<{ valid: boolean; message?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_VALIDATE_KEY, key) as Promise<{
      valid: boolean;
      message?: string;
    }>,
  storeApiKey: (key: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_STORE_KEY, key) as Promise<void>,
  getKeyState: (): Promise<'none' | 'valid' | 'expired'> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET_KEY_STATE) as Promise<
      'none' | 'valid' | 'expired'
    >,
  setAuthMode: (mode: 'api-key' | 'claude-subscription'): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET_AUTH_MODE, mode) as Promise<void>,
  getAuthMode: (): Promise<'api-key' | 'claude-subscription'> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET_AUTH_MODE) as Promise<
      'api-key' | 'claude-subscription'
    >,
  getSetting: (key: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET, key) as Promise<unknown>,
  setSetting: (key: string, value: unknown): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET, key, value) as Promise<void>,

  // Profile
  getProfile: (): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.PROFILE_GET) as Promise<unknown>,
  setProfile: (name: string, role?: string): Promise<void> =>
    role !== undefined
      ? (ipcRenderer.invoke(IPC_CHANNELS.PROFILE_SET, name, role) as Promise<void>)
      : (ipcRenderer.invoke(IPC_CHANNELS.PROFILE_SET, name) as Promise<void>),

  // Avatar
  getAvatarRoster: (): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.AVATAR_GET_ROSTER) as Promise<unknown>,
  selectAvatar: (personaId: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AVATAR_SELECT, personaId) as Promise<void>,

  // Workspace
  browseWorkspace: (): Promise<string | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_BROWSE) as Promise<string | null>,
  setWorkspace: (path: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SET, path) as Promise<void>,
  getWorkspace: (): Promise<string | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET, 'workspacePath') as Promise<string | null>,
  openFileUploadDialog: (): Promise<string[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.FILE_UPLOAD_DIALOG) as Promise<string[]>,
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  assessWorkspaceTrust: (workspacePath: string): Promise<WorkspaceTrustAssessment> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.WORKSPACE_ASSESS_TRUST,
      workspacePath,
    ) as Promise<WorkspaceTrustAssessment>,
  setWorkspaceTrust: (
    workspacePath: string,
    decision: WorkspaceTrustDecision,
    sessionId?: string,
    expectedSnapshotSha256?: string,
  ): Promise<WorkspaceTrustAssessment> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.WORKSPACE_SET_TRUST,
      workspacePath,
      decision,
      sessionId,
      expectedSnapshotSha256,
    ) as Promise<WorkspaceTrustAssessment>,

  // Launch
  assessLaunchState: (): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.LAUNCH_ASSESS_STATE) as Promise<unknown>,

  // Audio / STT
  startAudioCapture: (): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_START) as Promise<void>,
  stopAudioCapture: (): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_STOP) as Promise<void>,
  sendAudioData: (pcmFloat32: Float32Array): void => {
    ipcRenderer.send(IPC_CHANNELS.AUDIO_DATA, pcmFloat32.buffer);
  },
  onAudioResult: (
    callback: (result: { transcript: string; isFinal: boolean }) => void,
  ): (() => void) => {
    const handler = (_ipcEvent: unknown, data: unknown): void => {
      callback(data as { transcript: string; isFinal: boolean });
    };
    ipcRenderer.on(IPC_CHANNELS.AUDIO_RESULT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AUDIO_RESULT, handler);
    };
  },
  onAudioError: (callback: (error: string) => void): (() => void) => {
    const handler = (_ipcEvent: unknown, data: unknown): void => {
      callback(data as string);
    };
    ipcRenderer.on(IPC_CHANNELS.AUDIO_ERROR, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AUDIO_ERROR, handler);
    };
  },
  onAudioEnd: (callback: () => void): (() => void) => {
    const handler = (): void => {
      callback();
    };
    ipcRenderer.on(IPC_CHANNELS.AUDIO_END, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AUDIO_END, handler);
    };
  },

  // Admin check
  onAdminCheckResult: (
    callback: (result: { isAdmin: boolean; platform: string; instructions?: string }) => void,
  ): (() => void) => {
    const handler = (_ipcEvent: unknown, result: unknown): void => {
      callback(result as { isAdmin: boolean; platform: string; instructions?: string });
    };
    ipcRenderer.on(IPC_CHANNELS.ADMIN_CHECK_RESULT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.ADMIN_CHECK_RESULT, handler);
    };
  },
  retryAdminCheck: (): Promise<{ isAdmin: boolean; platform: string; instructions?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.ADMIN_RETRY_CHECK) as Promise<{
      isAdmin: boolean;
      platform: string;
      instructions?: string;
    }>,
  quitApp: (): void => {
    ipcRenderer.send(IPC_CHANNELS.QUIT_APP);
  },

  // Session
  getIncompleteSessions: (
    workspacePath: string,
  ): Promise<Array<{ id: string; workspacePath: string; updatedAt: string }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_INCOMPLETE, workspacePath) as Promise<
      Array<{ id: string; workspacePath: string; updatedAt: string }>
    >,

  // Preferences
  recordPreferenceChoice: (params: {
    sessionId?: string;
    agentType: string;
    workspacePath: string;
    key: string;
    value: string;
  }): Promise<{ established: string | null; shifted: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFERENCE_RECORD, params) as Promise<{
      established: string | null;
      shifted: boolean;
    }>,
  listPreferences: (agentType: string, workspacePath: string): Promise<Preference[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFERENCE_LIST, agentType, workspacePath) as Promise<
      Preference[]
    >,
  resetPreferences: (workspacePath?: string, agentType?: string): Promise<number> => {
    if (workspacePath !== undefined && agentType !== undefined) {
      return ipcRenderer.invoke(
        IPC_CHANNELS.PREFERENCE_RESET,
        workspacePath,
        agentType,
      ) as Promise<number>;
    }
    return workspacePath !== undefined
      ? (ipcRenderer.invoke(IPC_CHANNELS.PREFERENCE_RESET, workspacePath) as Promise<number>)
      : (ipcRenderer.invoke(IPC_CHANNELS.PREFERENCE_RESET) as Promise<number>);
  },

  // Writeback
  detectWritebackOrigin: (sessionId?: string): Promise<SessionOrigin> =>
    ipcRenderer.invoke(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN, sessionId) as Promise<SessionOrigin>,
  executeWriteback: (
    target: WritebackTarget,
    content: string,
    sessionId?: string,
  ): Promise<WritebackResult> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.WRITEBACK_EXECUTE,
      target,
      content,
      sessionId,
    ) as Promise<WritebackResult>,

  // Auto-updater
  getUpdateStatus: (): Promise<UpdateStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.UPDATER_GET_STATUS) as Promise<UpdateStatus>,
  checkForUpdates: (): Promise<UpdateStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.UPDATER_CHECK) as Promise<UpdateStatus>,
  installUpdate: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.UPDATER_INSTALL) as Promise<boolean>,
  onUpdateStatusChange: (callback: (status: UpdateStatus) => void): (() => void) => {
    const handler = (_ipcEvent: unknown, data: unknown): void => {
      callback(data as UpdateStatus);
    };
    ipcRenderer.on(IPC_CHANNELS.UPDATER_STATUS_CHANGED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.UPDATER_STATUS_CHANGED, handler);
    };
  },
});
