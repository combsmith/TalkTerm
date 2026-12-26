/* eslint-disable @typescript-eslint/unbound-method -- vi.fn() mocks */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import type { Preference } from '../../shared/types/domain/preference';
import type { UpdateStatus } from '../../shared/types/domain/updater';
import type { WritebackResult } from '../../shared/types/domain/writeback';
import {
  FeatureIPCHandler,
  type PreferenceTrackerPort,
  type UpdaterPort,
  type WritebackDeps,
} from './feature-ipc-handler';
import type { IPCMain } from './ipc-registrar';

function createMocks(): {
  preferenceTracker: PreferenceTrackerPort;
  writebackDeps: WritebackDeps;
  updater: UpdaterPort;
} {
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
    updater: {
      getStatus: vi.fn().mockReturnValue(sampleStatus),
      checkForUpdates: vi.fn().mockReturnValue({
        ...sampleStatus,
        state: 'up-to-date',
        message: 'TalkTerm is up to date.',
      }),
    },
  };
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
    const handler = new FeatureIPCHandler(
      mocks.preferenceTracker,
      mocks.writebackDeps,
      mocks.updater,
    );
    handler.register(ipcMain);

    expect(handlers.has(IPC_CHANNELS.PREFERENCE_RECORD)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.PREFERENCE_LIST)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.PREFERENCE_RESET)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.WRITEBACK_EXECUTE)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.UPDATER_GET_STATUS)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.UPDATER_CHECK)).toBe(true);
    expect(handlers.size).toBe(7);
  });

  describe('preference:record', () => {
    it('forwards valid payload with and without sessionId', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
      const record = handlers.get(IPC_CHANNELS.PREFERENCE_RECORD);

      expect(
        record?.(
          {},
          {
            sessionId: 'sess-1',
            agentType: 'mary',
            workspacePath: '/repo',
            key: 'menu-choice',
            value: 'Brainstorm',
          },
        ),
      ).toEqual({ established: 'Brainstorm', shifted: false });
      expect(mocks.preferenceTracker.recordChoice).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        agentType: 'mary',
        workspacePath: '/repo',
        key: 'menu-choice',
        value: 'Brainstorm',
      });

      record?.(
        {},
        {
          agentType: 'john',
          workspacePath: '/repo',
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

    it('rejects non-plain objects and invalid fields', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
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
    it('validates agentType and workspacePath and returns preferences', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
      const list = handlers.get(IPC_CHANNELS.PREFERENCE_LIST);

      const result = list?.({}, 'mary', '/repo') as Preference[];
      expect(result).toHaveLength(1);
      expect(mocks.preferenceTracker.listPreferences).toHaveBeenCalledWith('mary', '/repo');

      expect(() => list?.({}, '', '/repo')).toThrow('agentType must be a non-empty string');
      expect(() => list?.({}, 'mary', 123)).toThrow('workspacePath must be a non-empty string');
    });
  });

  describe('preference:reset', () => {
    it('accepts undefined, null, or a non-empty workspacePath string', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
      const reset = handlers.get(IPC_CHANNELS.PREFERENCE_RESET);

      expect(reset?.({})).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith();

      expect(reset?.({}, null)).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith();

      expect(reset?.({}, '/repo')).toBe(2);
      expect(mocks.preferenceTracker.resetPreferences).toHaveBeenLastCalledWith('/repo');

      expect(() => reset?.({}, '')).toThrow('workspacePath must be a non-empty string');
      expect(() => reset?.({}, 42)).toThrow('workspacePath must be a non-empty string');
    });
  });

  describe('writeback:detect-origin', () => {
    it('validates workspacePath and returns detected origin', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
      const detect = handlers.get(IPC_CHANNELS.WRITEBACK_DETECT_ORIGIN);

      expect(detect?.({}, '/repo')).toBe('git-repo');
      expect(mocks.writebackDeps.detectOrigin).toHaveBeenCalledWith('/repo');
      expect(() => detect?.({}, '')).toThrow('workspacePath must be a non-empty string');
      expect(() => detect?.({}, null)).toThrow('workspacePath must be a non-empty string');
    });
  });

  describe('writeback:execute', () => {
    it('validates and forwards all four writeback target shapes', async () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
      const execute = handlers.get(IPC_CHANNELS.WRITEBACK_EXECUTE);

      const localTarget = { type: 'local-file', filePath: 'out.md' };
      await expect(execute?.({}, '/repo', localTarget, '# Output')).resolves.toMatchObject({
        success: true,
        targetType: 'local-file',
      });
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith(
        '/repo',
        localTarget,
        '# Output',
      );

      // Empty string content is allowed
      await execute?.({}, '/repo', localTarget, '');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith('/repo', localTarget, '');

      const prTarget = {
        type: 'pull-request',
        repoPath: '/repo',
        branchName: 'talkterm/docs',
        prTitle: 'Add docs',
      };
      await execute?.({}, '/repo', prTarget, 'body');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith('/repo', prTarget, 'body');

      const adoTarget = {
        type: 'ado-work-item',
        workItemId: '1234',
        project: 'TalkTerm',
      };
      await execute?.({}, '/repo', adoTarget, 'body');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith('/repo', adoTarget, 'body');

      const mcpTarget = {
        type: 'mcp-system',
        systemName: 'Confluence',
        targetPath: '/spaces/eng',
      };
      await execute?.({}, '/repo', mcpTarget, 'body');
      expect(mocks.writebackDeps.execute).toHaveBeenLastCalledWith('/repo', mcpTarget, 'body');
    });

    it('rejects invalid workspacePath, target shapes, and non-string content', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );
      const execute = handlers.get(IPC_CHANNELS.WRITEBACK_EXECUTE);

      expect(() => execute?.({}, '', { type: 'local-file', filePath: 'a.md' }, 'x')).toThrow(
        'workspacePath must be a non-empty string',
      );
      expect(() => execute?.({}, '/repo', null, 'x')).toThrow(
        'Writeback target must be a plain object',
      );
      expect(() => execute?.({}, '/repo', [], 'x')).toThrow(
        'Writeback target must be a plain object',
      );
      expect(() => execute?.({}, '/repo', new Date(), 'x')).toThrow(
        'Writeback target must be a plain object',
      );
      expect(() => execute?.({}, '/repo', { type: 'unknown' }, 'x')).toThrow(
        'Invalid writeback target type',
      );
      expect(() => execute?.({}, '/repo', { type: 'local-file', filePath: '' }, 'x')).toThrow(
        'filePath must be a non-empty string',
      );
      expect(() =>
        execute?.(
          {},
          '/repo',
          { type: 'pull-request', repoPath: '', branchName: 'b', prTitle: 't' },
          'x',
        ),
      ).toThrow('repoPath must be a non-empty string');
      expect(() =>
        execute?.(
          {},
          '/repo',
          { type: 'pull-request', repoPath: '/repo', branchName: '', prTitle: 't' },
          'x',
        ),
      ).toThrow('branchName must be a non-empty string');
      expect(() =>
        execute?.(
          {},
          '/repo',
          { type: 'pull-request', repoPath: '/repo', branchName: 'b', prTitle: '' },
          'x',
        ),
      ).toThrow('prTitle must be a non-empty string');
      expect(() =>
        execute?.({}, '/repo', { type: 'ado-work-item', workItemId: '', project: 'P' }, 'x'),
      ).toThrow('workItemId must be a non-empty string');
      expect(() =>
        execute?.({}, '/repo', { type: 'ado-work-item', workItemId: '1', project: '' }, 'x'),
      ).toThrow('project must be a non-empty string');
      expect(() =>
        execute?.({}, '/repo', { type: 'mcp-system', systemName: '', targetPath: '/x' }, 'x'),
      ).toThrow('systemName must be a non-empty string');
      expect(() =>
        execute?.({}, '/repo', { type: 'mcp-system', systemName: 'Jira', targetPath: '' }, 'x'),
      ).toThrow('targetPath must be a non-empty string');
      expect(() => execute?.({}, '/repo', { type: 'local-file', filePath: 'a.md' }, 123)).toThrow(
        'content must be a string',
      );
    });
  });

  describe('updater channels', () => {
    it('delegates get-status and check to updater', () => {
      const mocks = createMocks();
      new FeatureIPCHandler(mocks.preferenceTracker, mocks.writebackDeps, mocks.updater).register(
        ipcMain,
      );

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
    });
  });
});
