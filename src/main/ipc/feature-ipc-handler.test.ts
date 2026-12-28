/* eslint-disable @typescript-eslint/unbound-method -- vi.fn() mocks */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AuditEntry } from '../../shared/types/domain/audit-entry';
import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import type { Preference } from '../../shared/types/domain/preference';
import type { Session } from '../../shared/types/domain/session';
import type { UpdateStatus } from '../../shared/types/domain/updater';
import type { WritebackResult } from '../../shared/types/domain/writeback';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import type { SessionRepository } from '../../shared/types/ports/session-repository';
import type { ConfigStore } from '../storage/electron-config-store';
import type { WebContents } from './agent-ipc-handler';
import {
  FeatureIPCHandler,
  type PreferenceTrackerPort,
  type UpdaterPort,
  type WritebackDeps,
} from './feature-ipc-handler';
import type { IPCMain } from './ipc-registrar';

interface MockBundle {
  preferenceTracker: PreferenceTrackerPort;
  writebackDeps: WritebackDeps;
  updater: UpdaterPort;
  sessionRepo: Pick<SessionRepository, 'findById'>;
  configStore: Pick<ConfigStore, 'get'>;
  auditRepo: Pick<AuditRepository, 'append'>;
  appendedAudits: AuditEntry[];
  webContents: WebContents;
  getWebContents: () => WebContents | null;
  emitStatusChange: (status: UpdateStatus) => void;
}

const SAMPLE_SESSION: Session = {
  id: 'sess-1',
  sdkSessionId: null,
  workspacePath: '/session-repo',
  status: 'active',
  avatarPersonaId: 'mary',
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
};

function createMocks(options?: {
  configuredWorkspace?: unknown;
  sessions?: Record<string, Session>;
  webContents?: WebContents | null;
  withOnStatusChange?: boolean;
}): MockBundle {
  const configuredWorkspace =
    options !== undefined && 'configuredWorkspace' in options
      ? options.configuredWorkspace
      : '/repo';
  const sessions = options?.sessions ?? { 'sess-1': SAMPLE_SESSION };
  const appendedAudits: AuditEntry[] = [];
  const statusListeners: Array<(status: UpdateStatus) => void> = [];

  const samplePref: Preference = {
    agentType: 'mary',
    workspacePath: '/repo',
    key: 'menu-choice',
    value: 'Brainstorm',
    consecutiveCount: 3,
    updatedAt: '2026-12-26T00:00:00.000Z',
  };
  const sampleResult: WritebackResult = {
    success: true,
    targetType: 'local-file',
    location: '/repo/out.md',
    summary: 'Saved output to out.md.',
  };
  const sampleStatus: UpdateStatus = {
    state: 'idle',
    currentVersion: '0.1.0',
    message: 'Auto-updates are enabled.',
  };
  const webContents: WebContents = {
    send: vi.fn(),
    isDestroyed: vi.fn().mockReturnValue(false),
  };

  const updater: UpdaterPort = {
    getStatus: vi.fn().mockReturnValue(sampleStatus),
    checkForUpdates: vi.fn().mockReturnValue({
      ...sampleStatus,
      state: 'up-to-date',
      message: 'TalkTerm is up to date.',
    }),
    quitAndInstall: vi.fn().mockReturnValue(true),
    ...(options?.withOnStatusChange === false
      ? {}
      : {
          onStatusChange: vi.fn((listener: (status: UpdateStatus) => void) => {
            statusListeners.push(listener);
            return (): void => {
              const idx = statusListeners.indexOf(listener);
              if (idx >= 0) {
                statusListeners.splice(idx, 1);
              }
            };
          }),
        }),
  };

  return {
    preferenceTracker: {
      recordChoice: vi.fn().mockReturnValue({ established: 'Brainstorm', shifted: false }),
      listPreferences: vi.fn().mockReturnValue([samplePref]),
      resetPreferences: vi.fn().mockReturnValue(2),
    },
    writebackDeps: {
      detectOrigin: vi.fn().mockReturnValue('git-repo'),
      execute: vi.fn().mockResolvedValue(sampleResult),
    },
    updater,
    sessionRepo: {
      findById: vi.fn((id: string) => sessions[id] ?? null),
    },
    configStore: {
      get: vi.fn((key: string) => (key === 'workspacePath' ? configuredWorkspace : undefined)),
    },
    auditRepo: {
      append: vi.fn((entry: AuditEntry) => {
        appendedAudits.push(entry);
      }),
    },
    appendedAudits,
    webContents,
    getWebContents: vi.fn(() =>
      options !== undefined && 'webContents' in options
        ? (options.webContents ?? null)
        : webContents,
    ),
    emitStatusChange: (status: UpdateStatus): void => {
      for (const listener of statusListeners) {
        listener(status);
      }
    },
  };
}

function createHandler(mocks: MockBundle, includeGetWebContents = true): FeatureIPCHandler {
  return includeGetWebContents
    ? new FeatureIPCHandler(
        mocks.preferenceTracker,
        mocks.writebackDeps,
        mocks.updater,
        mocks.sessionRepo,
        mocks.configStore,
        mocks.auditRepo,
        mocks.getWebContents,
      )
    : new FeatureIPCHandler(
        mocks.preferenceTracker,
        mocks.writebackDeps,
        mocks.updater,
        mocks.sessionRepo,
        mocks.configStore,
        mocks.auditRepo,
      );
}

describe('FeatureIPCHandler', () => {
  let handlers: Map<string, (...args: unknown[]) => unknown>;
  let ipcMain: IPCMain;

  beforeEach(() => {
    handlers = new Map();
    ipcMain = {
      handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler);
      }),
      on: vi.fn(),
    };
  });

  it('registers all preference, writeback, and updater channels', () => {
    const mocks = createMocks();
    createHandler(mocks).register(ipcMain);

    expect(handlers.has(IPC_CHANNELS.PREFERENCE_RECORD)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.PREFERENCE_LIST)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.PREFERENCE_RESET)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.WRITEBACK_EXECUTE)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.UPDATER_GET_STATUS)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.UPDATER_CHECK)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.UPDATER_INSTALL)).toBe(true);
    expect(handlers.size).toBe(8);
  });

  describe('preference:record', () => {
    it('forwards valid payload matching session workspace or configured workspace', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const record = handlers.get(IPC_CHANNELS.PREFERENCE_RECORD);

      expect(
        record?.(
          {},
          {
            sessionId: 'sess-1',
            agentType: 'mary',
            workspacePath: '/session-repo',
            key: 'menu-choice',
            value: 'Brainstorm',
          },
        ),
      ).toEqual({ established: 'Brainstorm', shifted: false });
      expect(mocks.preferenceTracker.recordChoice).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        agentType: 'mary',
        workspacePath: '/session-repo',
        key: 'menu-choice',
        value: 'Brainstorm',
      });

      record?.(
        {},
        {
          agentType: 'john',
          workspacePath: '/repo/',
          key: 'menu-choice',
          value: 'Plan',
        },
      );
      expect(mocks.preferenceTracker.recordChoice).toHaveBeenLastCalledWith({
        agentType: 'john',
        workspacePath: '/repo',
        key: 'menu-choice',
        value: 'Plan',
      });

      // Null-prototype plain objects are accepted
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto['agentType'] = 'bob';
      nullProto['workspacePath'] = '/repo';
      nullProto['key'] = 'menu-choice';
      nullProto['value'] = 'Build';
      record?.({}, nullProto);
      expect(mocks.preferenceTracker.recordChoice).toHaveBeenLastCalledWith({
        agentType: 'bob',
        workspacePath: '/repo',
        key: 'menu-choice',
        value: 'Build',
      });
    });

    it('rejects mismatched, traversal, unknown-session, and unconfigured workspaces', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const record = handlers.get(IPC_CHANNELS.PREFERENCE_RECORD);

      expect(() =>
        record?.(
          {},
          {
            agentType: 'mary',
            workspacePath: '/other-repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('Workspace path is not approved');
      expect(() =>
        record?.(
          {},
          {
            agentType: 'mary',
            workspacePath: '/repo/../other-repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('Workspace path is not approved');
      expect(() =>
        record?.(
          {},
          {
            sessionId: 'sess-1',
            agentType: 'mary',
            workspacePath: '/repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('Workspace path is not approved');
      expect(() =>
        record?.(
          {},
          {
            sessionId: 'missing-session',
            agentType: 'mary',
            workspacePath: '/repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('No approved workspace found for session');

      const unconfigured = createMocks({ configuredWorkspace: '' });
      const unconfiguredHandlers = new Map<string, (...args: unknown[]) => unknown>();
      createHandler(unconfigured).register({
        handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
          unconfiguredHandlers.set(channel, handler);
        }),
        on: vi.fn(),
      });
      expect(() =>
        unconfiguredHandlers.get(IPC_CHANNELS.PREFERENCE_RECORD)?.(
          {},
          {
            agentType: 'mary',
            workspacePath: '/repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('No approved workspace is configured');
      expect(unconfigured.preferenceTracker.recordChoice).not.toHaveBeenCalled();
      expect(mocks.preferenceTracker.recordChoice).not.toHaveBeenCalled();
    });

    it('rejects non-plain objects and invalid fields', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const record = handlers.get(IPC_CHANNELS.PREFERENCE_RECORD);

      expect(() => record?.({}, null)).toThrow('Preference payload must be a plain object');
      expect(() => record?.({}, 'string')).toThrow('Preference payload must be a plain object');
      expect(() => record?.({}, [])).toThrow('Preference payload must be a plain object');
      expect(() => record?.({}, new Date())).toThrow('Preference payload must be a plain object');

      expect(() =>
        record?.(
          {},
          {
            sessionId: '',
            agentType: 'mary',
            workspacePath: '/repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('sessionId must be a non-empty string');

      expect(() =>
        record?.(
          {},
          {
            sessionId: 42,
            agentType: 'mary',
            workspacePath: '/repo',
            key: 'menu-choice',
            value: 'Plan',
          },
        ),
      ).toThrow('sessionId must be a non-empty string');

      expect(() =>
        record?.({}, { agentType: '', workspacePath: '/repo', key: 'k', value: 'v' }),
      ).toThrow('agentType must be a non-empty string');
      expect(() =>
        record?.({}, { agentType: 'mary', workspacePath: '', key: 'k', value: 'v' }),
      ).toThrow('workspacePath must be a non-empty string');
      expect(() =>
        record?.({}, { agentType: 'mary', workspacePath: '/repo', key: '', value: 'v' }),
      ).toThrow('key must be a non-empty string');
      expect(() =>
        record?.({}, { agentType: 'mary', workspacePath: '/repo', key: 'k', value: '' }),
      ).toThrow('value must be a non-empty string');
    });
  });

  describe('preference:list', () => {
    it('validates inputs and workspace match against configured or session workspace', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const list = handlers.get(IPC_CHANNELS.PREFERENCE_LIST);

      const result = list?.({}, 'mary', '/repo') as Preference[];
      expect(result).toHaveLength(1);
      expect(mocks.preferenceTracker.listPreferences).toHaveBeenCalledWith('mary', '/repo');

      list?.({}, 'mary', '/session-repo', 'sess-1');
      expect(mocks.preferenceTracker.listPreferences).toHaveBeenLastCalledWith(
        'mary',
        '/session-repo',
      );

      expect(() => list?.({}, '', '/repo')).toThrow('agentType must be a non-empty string');
      expect(() => list?.({}, 'mary', 123)).toThrow('workspacePath must be a non-empty string');
      expect(() => list?.({}, 'mary', '/other')).toThrow('Workspace path is not approved');
      expect(() => list?.({}, 'mary', '/repo', 'sess-1')).toThrow('Workspace path is not approved');
      expect(() => list?.({}, 'mary', '/repo', 'missing')).toThrow(
        'No approved workspace found for session',
      );
      expect(() => list?.({}, 'mary', '/repo', 99)).toThrow('sessionId must be a non-empty string');
    });
  });

  describe('preference:reset', () => {
    it('scopes omitted workspacePath to configured workspace and forwards optional agentType', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const reset = handlers.get(IPC_CHANNELS.PREFERENCE_RESET);

      expect(reset?.({})).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith('/repo');

      expect(reset?.({}, null)).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith('/repo');

      expect(reset?.({}, undefined, 'mary')).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith('/repo', 'mary');

      expect(reset?.({}, '/repo/', 'mary')).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith('/repo', 'mary');

      expect(reset?.({}, '/repo', null)).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith('/repo');

      expect(() => reset?.({}, '')).toThrow('workspacePath must be a non-empty string');
      expect(() => reset?.({}, 42)).toThrow('workspacePath must be a non-empty string');
      expect(() => reset?.({}, '/repo', '')).toThrow('agentType must be a non-empty string');
      expect(() => reset?.({}, '/repo', 123)).toThrow('agentType must be a non-empty string');
      expect(() => reset?.({}, '/other')).toThrow('Workspace path is not approved');
      expect(() => reset?.({}, '/repo/../other')).toThrow('Workspace path is not approved');
    });

    it('rejects reset when no workspace is configured', () => {
      const mocks = createMocks({ configuredWorkspace: undefined });
      createHandler(mocks).register(ipcMain);
      const reset = handlers.get(IPC_CHANNELS.PREFERENCE_RESET);

      expect(() => reset?.({})).toThrow('No approved workspace is configured');
      expect(() => reset?.({}, '/repo')).toThrow('No approved workspace is configured');
      expect(mocks.preferenceTracker.resetPreferences).not.toHaveBeenCalled();
    });
  });

  describe('writeback:detect-origin', () => {
    it('resolves authoritative workspace from sessionId or configured workspace', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const detect = handlers.get(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN);

      expect(detect?.({}, 'sess-1')).toBe('git-repo');
      expect(mocks.writebackDeps.detectOrigin).toHaveBeenLastCalledWith('/session-repo');

      expect(detect?.({})).toBe('git-repo');
      expect(mocks.writebackDeps.detectOrigin).toHaveBeenLastCalledWith('/repo');

      expect(() => detect?.({}, '')).toThrow('sessionId must be a non-empty string');
      expect(() => detect?.({}, null)).toThrow('sessionId must be a non-empty string');
      expect(() => detect?.({}, 'unknown')).toThrow('No approved workspace found for session');
    });

    it('throws when no workspace is configured and sessionId is omitted', () => {
      const mocks = createMocks({ configuredWorkspace: 42 });
      createHandler(mocks).register(ipcMain);
      const detect = handlers.get(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN);

      expect(() => detect?.({})).toThrow('No approved workspace is configured');
    });

    it('rejects session whose workspacePath is blank', () => {
      const mocks = createMocks({
        sessions: { 'blank-ws': { ...SAMPLE_SESSION, id: 'blank-ws', workspacePath: '   ' } },
      });
      createHandler(mocks).register(ipcMain);
      const detect = handlers.get(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN);

      expect(() => detect?.({}, 'blank-ws')).toThrow('No approved workspace found for session');
    });
  });

  describe('writeback:execute', () => {
    it('resolves authoritative workspace and forwards all four target shapes', async () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const execute = handlers.get(IPC_CHANNELS.WRITEBACK_EXECUTE);

      const localTarget = { type: 'local-file', filePath: 'out.md' };
      await expect(execute?.({}, localTarget, '# Secret content', 'sess-1')).resolves.toMatchObject(
        {
          success: true,
          targetType: 'local-file',
        },
      );
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith(
        '/session-repo',
        localTarget,
        '# Secret content',
      );
      expect(mocks.appendedAudits).toHaveLength(1);
      expect(mocks.appendedAudits[0]).toMatchObject({
        sessionId: 'sess-1',
        actionType: 'agent:file-write',
        outcome: 'success',
        details: {
          targetType: 'local-file',
          location: '/repo/out.md',
        },
      });
      expect(JSON.stringify(mocks.appendedAudits[0])).not.toContain('Secret content');

      // Omitted sessionId uses configured workspace and skips audit append (FK requires real session)
      await execute?.({}, localTarget, '');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith('/repo', localTarget, '');
      expect(mocks.appendedAudits).toHaveLength(1);

      const prTarget = {
        type: 'pull-request',
        repoPath: '/session-repo',
        branchName: 'talkterm/docs',
        prTitle: 'Add docs',
      };
      await execute?.({}, prTarget, 'body', 'sess-1');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith(
        '/session-repo',
        prTarget,
        'body',
      );
      expect(mocks.appendedAudits[1]).toMatchObject({
        sessionId: 'sess-1',
        actionType: 'agent:command',
        outcome: 'success',
      });

      const adoTarget = {
        type: 'ado-work-item',
        workItemId: '1234',
        project: 'TalkTerm',
      };
      await execute?.({}, adoTarget, 'body', 'sess-1');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith(
        '/session-repo',
        adoTarget,
        'body',
      );
      expect(mocks.appendedAudits[2]?.actionType).toBe('agent:command');

      const mcpTarget = {
        type: 'mcp-system',
        systemName: 'Confluence',
        targetPath: '/spaces/eng',
      };
      await execute?.({}, mcpTarget, 'body', 'sess-1');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith(
        '/session-repo',
        mcpTarget,
        'body',
      );
      expect(mocks.appendedAudits[3]?.actionType).toBe('agent:command');
    });

    it('records failure audit entry for containment rejections and generic failures without raw content', async () => {
      const mocks = createMocks();
      vi.mocked(mocks.writebackDeps.execute)
        .mockResolvedValueOnce({
          success: false,
          targetType: 'local-file',
          location: '../escape.md',
          summary: 'Files can only be saved inside your project folder.',
        })
        .mockResolvedValueOnce({
          success: false,
          targetType: 'pull-request',
          location: 'talkterm/docs',
          summary: 'Could not upload the new branch to your remote repository.',
        });
      createHandler(mocks).register(ipcMain);
      const execute = handlers.get(IPC_CHANNELS.WRITEBACK_EXECUTE);

      await execute?.({}, { type: 'local-file', filePath: '../escape.md' }, 'TOP_SECRET', 'sess-1');
      await execute?.(
        {},
        {
          type: 'pull-request',
          repoPath: '/session-repo',
          branchName: 'talkterm/docs',
          prTitle: 'Docs',
        },
        'TOP_SECRET_2',
        'sess-1',
      );

      expect(mocks.appendedAudits).toHaveLength(2);
      expect(mocks.appendedAudits[0]).toMatchObject({
        sessionId: 'sess-1',
        actionType: 'agent:file-write',
        outcome: 'failure',
        details: {
          targetType: 'local-file',
          location: '../escape.md',
          reason: 'denied',
        },
      });
      expect(mocks.appendedAudits[1]).toMatchObject({
        sessionId: 'sess-1',
        actionType: 'agent:command',
        outcome: 'failure',
        details: {
          targetType: 'pull-request',
          location: 'talkterm/docs',
        },
      });
      expect(JSON.stringify(mocks.appendedAudits)).not.toContain('TOP_SECRET');
    });

    it('records failure audit entry and rethrows sanitized error when execute throws', async () => {
      const mocks = createMocks();
      vi.mocked(mocks.writebackDeps.execute)
        .mockRejectedValueOnce(new Error('EACCES: permission denied /private/secret.key'))
        .mockRejectedValueOnce(new Error('git failed'))
        .mockRejectedValueOnce(new Error('ado failed'))
        .mockRejectedValueOnce(new Error('mcp failed'));
      createHandler(mocks).register(ipcMain);
      const execute = handlers.get(IPC_CHANNELS.WRITEBACK_EXECUTE);

      await expect(
        execute?.({}, { type: 'local-file', filePath: 'out.md' }, 'RAW_BODY', 'sess-1'),
      ).rejects.toThrow('Could not complete writeback right now.');
      await expect(
        execute?.(
          {},
          {
            type: 'pull-request',
            repoPath: '/session-repo',
            branchName: 'talkterm/docs',
            prTitle: 'Docs',
          },
          'RAW_BODY',
          'sess-1',
        ),
      ).rejects.toThrow('Could not complete writeback right now.');
      await expect(
        execute?.(
          {},
          { type: 'ado-work-item', workItemId: '42', project: 'TalkTerm' },
          'x',
          'sess-1',
        ),
      ).rejects.toThrow('Could not complete writeback right now.');
      await expect(
        execute?.(
          {},
          { type: 'mcp-system', systemName: 'Confluence', targetPath: '/spaces/eng' },
          'x',
          'sess-1',
        ),
      ).rejects.toThrow('Could not complete writeback right now.');

      expect(mocks.appendedAudits).toHaveLength(4);
      expect(mocks.appendedAudits[0]).toMatchObject({
        sessionId: 'sess-1',
        actionType: 'agent:file-write',
        outcome: 'failure',
        details: {
          targetType: 'local-file',
          location: 'out.md',
        },
      });
      expect(mocks.appendedAudits[1]).toMatchObject({
        actionType: 'agent:command',
        outcome: 'failure',
        details: { targetType: 'pull-request', location: 'talkterm/docs' },
      });
      expect(mocks.appendedAudits[2]).toMatchObject({
        actionType: 'agent:command',
        outcome: 'failure',
        details: { targetType: 'ado-work-item', location: 'TalkTerm / #42' },
      });
      expect(mocks.appendedAudits[3]).toMatchObject({
        actionType: 'agent:command',
        outcome: 'failure',
        details: { targetType: 'mcp-system', location: 'Confluence → /spaces/eng' },
      });
      const serialized = JSON.stringify(mocks.appendedAudits);
      expect(serialized).not.toContain('RAW_BODY');
      expect(serialized).not.toContain('EACCES');
      expect(serialized).not.toContain('/private/secret.key');
      expect(serialized).not.toContain('git failed');
      expect(serialized).not.toContain('ado failed');
      expect(serialized).not.toContain('mcp failed');
    });

    it('rejects invalid target shapes, non-string content, invalid sessionId, and unapproved workspace', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);
      const execute = handlers.get(IPC_CHANNELS.WRITEBACK_EXECUTE);

      expect(() => execute?.({}, null, 'x')).toThrow('Writeback target must be a plain object');
      expect(() => execute?.({}, [], 'x')).toThrow('Writeback target must be a plain object');
      expect(() => execute?.({}, new Date(), 'x')).toThrow(
        'Writeback target must be a plain object',
      );
      expect(() => execute?.({}, { type: 'unknown' }, 'x')).toThrow(
        'Invalid writeback target type',
      );
      expect(() => execute?.({}, { type: 'local-file', filePath: '' }, 'x')).toThrow(
        'filePath must be a non-empty string',
      );
      expect(() =>
        execute?.({}, { type: 'pull-request', repoPath: '', branchName: 'b', prTitle: 't' }, 'x'),
      ).toThrow('repoPath must be a non-empty string');
      expect(() =>
        execute?.(
          {},
          { type: 'pull-request', repoPath: '/repo', branchName: '', prTitle: 't' },
          'x',
        ),
      ).toThrow('branchName must be a non-empty string');
      expect(() =>
        execute?.(
          {},
          { type: 'pull-request', repoPath: '/repo', branchName: 'b', prTitle: '' },
          'x',
        ),
      ).toThrow('prTitle must be a non-empty string');
      expect(() =>
        execute?.({}, { type: 'ado-work-item', workItemId: '', project: 'P' }, 'x'),
      ).toThrow('workItemId must be a non-empty string');
      expect(() =>
        execute?.({}, { type: 'ado-work-item', workItemId: '1', project: '' }, 'x'),
      ).toThrow('project must be a non-empty string');
      expect(() =>
        execute?.({}, { type: 'mcp-system', systemName: '', targetPath: '/x' }, 'x'),
      ).toThrow('systemName must be a non-empty string');
      expect(() =>
        execute?.({}, { type: 'mcp-system', systemName: 'Jira', targetPath: '' }, 'x'),
      ).toThrow('targetPath must be a non-empty string');
      expect(() => execute?.({}, { type: 'local-file', filePath: 'a.md' }, 123)).toThrow(
        'content must be a string',
      );
      expect(() => execute?.({}, { type: 'local-file', filePath: 'a.md' }, 'x', '')).toThrow(
        'sessionId must be a non-empty string',
      );
      expect(() => execute?.({}, { type: 'local-file', filePath: 'a.md' }, 'x', 'missing')).toThrow(
        'No approved workspace found for session',
      );
    });
  });

  describe('updater channels', () => {
    it('delegates get-status, check, and install to updater', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);

      expect(handlers.get(IPC_CHANNELS.UPDATER_GET_STATUS)?.({})).toEqual({
        state: 'idle',
        currentVersion: '0.1.0',
        message: 'Auto-updates are enabled.',
      });
      expect(mocks.updater.getStatus).toHaveBeenCalledOnce();

      expect(handlers.get(IPC_CHANNELS.UPDATER_CHECK)?.({})).toEqual({
        state: 'up-to-date',
        currentVersion: '0.1.0',
        message: 'TalkTerm is up to date.',
      });
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledOnce();

      expect(handlers.get(IPC_CHANNELS.UPDATER_INSTALL)?.({})).toBe(true);
      expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    });

    it('forwards updater status changes to active renderer webContents', () => {
      const mocks = createMocks();
      createHandler(mocks).register(ipcMain);

      const downloadedStatus: UpdateStatus = {
        state: 'downloaded',
        currentVersion: '0.1.0',
        releaseVersion: '0.2.0',
        message: 'Version 0.2.0 is ready to install.',
      };
      mocks.emitStatusChange(downloadedStatus);

      expect(mocks.webContents.send).toHaveBeenCalledWith(
        IPC_CHANNELS.UPDATER_STATUS_CHANGED,
        downloadedStatus,
      );
    });

    it('safely skips status forwarding when webContents is null, destroyed, or not provided', () => {
      const nullWcMocks = createMocks({ webContents: null });
      createHandler(nullWcMocks).register(ipcMain);
      nullWcMocks.emitStatusChange({
        state: 'checking',
        currentVersion: '0.1.0',
        message: 'Checking for updates...',
      });
      expect(nullWcMocks.webContents.send).not.toHaveBeenCalled();

      const destroyedWc: WebContents = {
        send: vi.fn(),
        isDestroyed: vi.fn().mockReturnValue(true),
      };
      const destroyedMocks = createMocks({ webContents: destroyedWc });
      createHandler(destroyedMocks).register(ipcMain);
      destroyedMocks.emitStatusChange({
        state: 'checking',
        currentVersion: '0.1.0',
        message: 'Checking for updates...',
      });
      expect(destroyedWc.send).not.toHaveBeenCalled();

      const noSenderMocks = createMocks();
      createHandler(noSenderMocks, false).register(ipcMain);
      expect(noSenderMocks.updater.onStatusChange).not.toHaveBeenCalled();

      const noListenerMocks = createMocks({ withOnStatusChange: false });
      createHandler(noListenerMocks).register(ipcMain);
      expect(noListenerMocks.webContents.send).not.toHaveBeenCalled();
    });
  });
});
