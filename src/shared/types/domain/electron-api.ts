import type { AgentEvent } from './agent-event';
import type { AuditEntry } from './audit-entry';
import type { AvatarPersona } from './avatar-persona';
import type { LaunchState } from './launch-state';
import type { Preference } from './preference';
import type { UpdateStatus } from './updater';
import type { UserProfile } from './user-profile';
import type { WorkspaceTrustAssessment, WorkspaceTrustDecision } from './workspace-trust';
import type { SessionOrigin, WritebackResult, WritebackTarget } from './writeback';

export interface ElectronAPI {
  // Agent
  sendAgentMessage: (sessionId: string, message: string) => Promise<void>;
  cancelAgent: () => void;
  /** Approve or decline the on-screen tool-permission confirm-request bound to `requestId` */
  respondToConfirmation: (approved: boolean, requestId: string) => void;
  answerAgentQuestions: (answers: Record<string, string>, requestId: string) => void;
  getSessionAuditHistory: (sessionId: string) => Promise<AuditEntry[]>;
  onAgentEvent: (callback: (event: AgentEvent) => void) => () => void;

  // Session
  startSession: (workspacePath: string) => Promise<string>;
  resumeSession: (sessionId: string) => Promise<void>;

  // Settings
  validateApiKey: (key: string) => Promise<{ valid: boolean; message?: string }>;
  storeApiKey: (key: string) => Promise<void>;
  getKeyState: () => Promise<'none' | 'valid' | 'expired'>;
  setAuthMode: (mode: 'api-key' | 'claude-subscription') => Promise<void>;
  getAuthMode: () => Promise<'api-key' | 'claude-subscription'>;
  getSetting?: (key: string) => Promise<unknown>;
  setSetting?: (key: string, value: unknown) => Promise<void>;

  // Profile
  getProfile: () => Promise<UserProfile | null>;
  setProfile: (name: string, role?: string) => Promise<void>;

  // Avatar
  getAvatarRoster: () => Promise<readonly AvatarPersona[]>;
  selectAvatar: (personaId: string) => Promise<void>;

  // Workspace
  browseWorkspace: () => Promise<string | null>;
  setWorkspace: (path: string) => Promise<void>;
  getWorkspace?: () => Promise<string | null>;
  openFileUploadDialog: () => Promise<string[]>;
  getPathForFile?: (file: File) => string;
  assessWorkspaceTrust: (workspacePath: string) => Promise<WorkspaceTrustAssessment>;
  setWorkspaceTrust: (
    workspacePath: string,
    decision: WorkspaceTrustDecision,
    sessionId?: string,
    expectedSnapshotSha256?: string,
  ) => Promise<WorkspaceTrustAssessment>;

  // Launch
  assessLaunchState: () => Promise<LaunchState>;

  // Admin
  onAdminCheckResult: (
    callback: (result: { isAdmin: boolean; platform: string; instructions?: string }) => void,
  ) => () => void;
  retryAdminCheck: () => Promise<{ isAdmin: boolean; platform: string; instructions?: string }>;
  quitApp: () => void;

  // Session resume
  getIncompleteSessions: (
    workspacePath: string,
  ) => Promise<Array<{ id: string; workspacePath: string; updatedAt: string }>>;

  // Audio / STT
  startAudioCapture: () => Promise<void>;
  stopAudioCapture: () => Promise<void>;
  sendAudioData: (pcmFloat32: Float32Array) => void;
  onAudioResult: (
    callback: (result: { transcript: string; isFinal: boolean }) => void,
  ) => () => void;
  onAudioError: (callback: (error: string) => void) => () => void;
  onAudioEnd: (callback: () => void) => () => void;

  // Preferences
  recordPreferenceChoice: (params: {
    sessionId?: string;
    agentType: string;
    workspacePath: string;
    key: string;
    value: string;
  }) => Promise<{ established: string | null; shifted: boolean }>;
  listPreferences: (agentType: string, workspacePath: string) => Promise<Preference[]>;
  resetPreferences: (workspacePath?: string, agentType?: string) => Promise<number>;

  // Writeback
  detectWritebackOrigin: (sessionId?: string) => Promise<SessionOrigin>;
  executeWriteback: (
    target: WritebackTarget,
    content: string,
    sessionId?: string,
  ) => Promise<WritebackResult>;

  // Auto-updater
  getUpdateStatus: () => Promise<UpdateStatus>;
  checkForUpdates: () => Promise<UpdateStatus>;
  installUpdate?: () => Promise<boolean>;
  onUpdateStatusChange?: (callback: (status: UpdateStatus) => void) => () => void;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
