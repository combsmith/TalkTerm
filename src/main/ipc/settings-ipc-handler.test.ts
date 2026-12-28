/* eslint-disable @typescript-eslint/unbound-method -- vi.fn() mocks */
import os from 'node:os';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import type { WorkspaceTrustAssessment } from '../../shared/types/domain/workspace-trust';
import type { KeyManager } from '../security/safe-storage-key-manager';
import { InMemoryConfigStore } from '../storage/electron-config-store';
import type { IPCMain } from './ipc-registrar';
import { SettingsIPCHandler } from './settings-ipc-handler';

function createMockKeyManager(hasKey = false): KeyManager {
  return {
    storeKey: vi.fn(),
    retrieveKey: vi.fn().mockReturnValue(hasKey ? 'sk-ant-test' : null),
    deleteKey: vi.fn(),
    hasKey: vi.fn().mockReturnValue(hasKey),
  };
}

describe('SettingsIPCHandler', () => {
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

  it('registers all settings channels', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    expect(handlers.has(IPC_CHANNELS.SETTINGS_VALIDATE_KEY)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.SETTINGS_GET_KEY_STATE)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.SETTINGS_STORE_KEY)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.PROFILE_GET)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.PROFILE_SET)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.AVATAR_GET_ROSTER)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.AVATAR_SELECT)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.WORKSPACE_BROWSE)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.WORKSPACE_SET)).toBe(true);
  });

  it('validates API keys via SETTINGS_VALIDATE_KEY', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const validate = handlers.get(IPC_CHANNELS.SETTINGS_VALIDATE_KEY);
    expect(validate?.({}, 'sk-ant-api03-valid')).toEqual({ valid: true });
    expect(validate?.({}, 'sk-ant-oat-token')).toEqual({
      valid: false,
      message: expect.stringContaining('subscription token') as string,
    });
    expect(validate?.({}, 'bad-key')).toEqual({
      valid: false,
      message: expect.stringContaining('sk-ant-api03-') as string,
    });
  });

  it('delegates to verifyApiKey callback when provided on SETTINGS_VALIDATE_KEY', async () => {
    const verifyMock = vi
      .fn()
      .mockResolvedValueOnce({ valid: false, message: 'Invalid or revoked API key.' });
    const handler = new SettingsIPCHandler(
      createMockKeyManager(),
      new InMemoryConfigStore(),
      undefined,
      verifyMock,
    );
    handler.register(ipcMain);
    const validate = handlers.get(IPC_CHANNELS.SETTINGS_VALIDATE_KEY);
    await expect(validate?.({}, 'sk-ant-api03-revoked')).resolves.toEqual({
      valid: false,
      message: 'Invalid or revoked API key.',
    });
    expect(verifyMock).toHaveBeenCalledWith('sk-ant-api03-revoked');
  });

  it('returns MVP avatar roster and sets/browses workspace', async () => {
    const store = new InMemoryConfigStore();
    const browseMock = vi.fn().mockResolvedValue('/tmp/selected-workspace');
    const handler = new SettingsIPCHandler(createMockKeyManager(), store, browseMock);
    handler.register(ipcMain);

    const getRoster = handlers.get(IPC_CHANNELS.AVATAR_GET_ROSTER);
    const roster = getRoster?.({}) as Array<{ id: string }>;
    expect(roster.length).toBeGreaterThan(0);
    expect(roster[0]?.id).toBe('mary');

    const browse = handlers.get(IPC_CHANNELS.WORKSPACE_BROWSE);
    await expect(browse?.({})).resolves.toBe('/tmp/selected-workspace');

    const setWorkspace = handlers.get(IPC_CHANNELS.WORKSPACE_SET);
    setWorkspace?.({}, process.cwd());
    expect(store.get('workspacePath')).toBe(process.cwd());

    // Rejects nonexistent paths and file paths without overwriting stored workspace
    expect(() => setWorkspace?.({}, '/nonexistent/talkterm/workspace-dir-99999')).toThrow(
      'Workspace directory does not exist or is not accessible',
    );
    expect(store.get('workspacePath')).toBe(process.cwd());
    expect(() => setWorkspace?.({}, __filename)).toThrow(
      'Workspace path must be an existing directory',
    );
    expect(store.get('workspacePath')).toBe(process.cwd());

    // Empty workspace path (skip) resolves to and persists os.tmpdir()
    const resolvedDefault = setWorkspace?.({}, '');
    expect(resolvedDefault).toBe(os.tmpdir());
    expect(store.get('workspacePath')).toBe(os.tmpdir());
    expect(() => setWorkspace?.({}, 123)).toThrow('Workspace path must be a non-empty string');
  });

  it('returns none when no key stored', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(false), new InMemoryConfigStore());
    handler.register(ipcMain);
    const getKeyState = handlers.get(IPC_CHANNELS.SETTINGS_GET_KEY_STATE);
    expect(getKeyState?.({})).toBe('none');
  });

  it('returns valid when key is stored', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(true), new InMemoryConfigStore());
    handler.register(ipcMain);
    const getKeyState = handlers.get(IPC_CHANNELS.SETTINGS_GET_KEY_STATE);
    expect(getKeyState?.({})).toBe('valid');
  });

  it('stores API key', () => {
    const keyMgr = createMockKeyManager();
    const handler = new SettingsIPCHandler(keyMgr, new InMemoryConfigStore());
    handler.register(ipcMain);
    const storeKey = handlers.get(IPC_CHANNELS.SETTINGS_STORE_KEY);
    storeKey?.({}, 'sk-ant-test');
    expect(keyMgr.storeKey).toHaveBeenCalledWith('sk-ant-test');
  });

  it('sets and gets profile', () => {
    const store = new InMemoryConfigStore();
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const getProfile = handlers.get(IPC_CHANNELS.PROFILE_GET);
    expect(getProfile?.({})).toBeNull();
    const setProfile = handlers.get(IPC_CHANNELS.PROFILE_SET);
    setProfile?.({}, 'Root');
    const profile = getProfile?.({}) as { name: string } | undefined;
    expect(profile?.name).toBe('Root');
  });

  it('persists optional role on PROFILE_SET, ignores invalid/empty role, and preserves existing role', () => {
    const store = new InMemoryConfigStore();
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setProfile = handlers.get(IPC_CHANNELS.PROFILE_SET);
    const getProfile = handlers.get(IPC_CHANNELS.PROFILE_GET);

    setProfile?.({}, 'Alice', '  business-analyst  ');
    expect(getProfile?.({})).toMatchObject({ name: 'Alice', role: 'business-analyst' });

    // Omitting role preserves existing role
    setProfile?.({}, 'Alice Smith');
    expect(getProfile?.({})).toMatchObject({ name: 'Alice Smith', role: 'business-analyst' });

    // Empty or non-string role is ignored safely while preserving existing role
    setProfile?.({}, 'Alice S.', '   ');
    expect(getProfile?.({})).toMatchObject({ name: 'Alice S.', role: 'business-analyst' });
    setProfile?.({}, 'Alice S.', 42);
    expect(getProfile?.({})).toMatchObject({ name: 'Alice S.', role: 'business-analyst' });

    // Explicit new role updates role
    setProfile?.({}, 'Alice S.', 'designer');
    expect(getProfile?.({})).toMatchObject({ name: 'Alice S.', role: 'designer' });
  });

  it('throws error when storing empty API key', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const storeKey = handlers.get(IPC_CHANNELS.SETTINGS_STORE_KEY);
    expect(() => storeKey?.({}, '')).toThrow('API key must be a non-empty string');
    expect(() => storeKey?.({}, 123)).toThrow('API key must be a non-empty string');
  });

  it('sets and gets auth mode', () => {
    const store = new InMemoryConfigStore();
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setMode = handlers.get(IPC_CHANNELS.SETTINGS_SET_AUTH_MODE);
    setMode?.({}, 'claude-subscription');
    const getMode = handlers.get(IPC_CHANNELS.SETTINGS_GET_AUTH_MODE);
    expect(getMode?.({})).toBe('claude-subscription');
  });

  it('defaults to api-key when auth mode not set', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const getMode = handlers.get(IPC_CHANNELS.SETTINGS_GET_AUTH_MODE);
    expect(getMode?.({})).toBe('api-key');
  });

  it('throws error on invalid auth mode', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const setMode = handlers.get(IPC_CHANNELS.SETTINGS_SET_AUTH_MODE);
    expect(() => setMode?.({}, 'invalid')).toThrow(
      'Auth mode must be either "api-key" or "claude-subscription"',
    );
  });

  it('allows setting and getting allowlisted tutorial settings and reading workspacePath', () => {
    const store = new InMemoryConfigStore();
    store.set('workspacePath', '/tmp/ws');
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const getSetting = handlers.get(IPC_CHANNELS.SETTINGS_GET);
    const setSetting = handlers.get(IPC_CHANNELS.SETTINGS_SET);

    expect(getSetting?.({}, 'workspacePath')).toBe('/tmp/ws');

    setSetting?.({}, 'tutorialSeen', true);
    expect(getSetting?.({}, 'tutorialSeen')).toBe(true);

    setSetting?.({}, 'tutorialAutoLaunchEnabled', false);
    expect(getSetting?.({}, 'tutorialAutoLaunchEnabled')).toBe(false);

    setSetting?.({}, 'firstLaunchAt', '2026-12-20T00:00:00.000Z');
    expect(getSetting?.({}, 'firstLaunchAt')).toBe('2026-12-20T00:00:00.000Z');
    setSetting?.({}, 'firstLaunchAt', '2026-12-20T00:00:00Z');
    expect(getSetting?.({}, 'firstLaunchAt')).toBe('2026-12-20T00:00:00Z');
    setSetting?.({}, 'firstLaunchAt', '2026-12-20');
    expect(getSetting?.({}, 'firstLaunchAt')).toBe('2026-12-20');

    const artifact = {
      title: 'Stakeholder Briefing Checklist',
      items: ['One', 'Two', 'Three'],
      createdAt: '2026-12-20T00:01:00.000Z',
    };
    setSetting?.({}, 'tutorialArtifact', artifact);
    expect(getSetting?.({}, 'tutorialArtifact')).toEqual(artifact);

    const nullProtoArtifact = Object.create(null) as Record<string, unknown>;
    nullProtoArtifact['title'] = 'Null Proto Plan';
    nullProtoArtifact['items'] = ['A', 'B', 'C'];
    nullProtoArtifact['createdAt'] = '2026-12-20T00:02:00.000Z';
    setSetting?.({}, 'tutorialArtifact', nullProtoArtifact);
    expect(getSetting?.({}, 'tutorialArtifact')).toEqual({
      title: 'Null Proto Plan',
      items: ['A', 'B', 'C'],
      createdAt: '2026-12-20T00:02:00.000Z',
    });

    const events = [
      {
        eventName: 'tutorial_started',
        userId: 'user-1',
        timestamp: '2026-12-20T00:00:01.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'step_completed',
        userId: 'user-1',
        timestamp: '2026-12-20T00:00:02.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'pre-onboarding-baseline',
        stepIndex: 0,
      },
      {
        eventName: 'tutorial_skipped',
        userId: 'user-1',
        timestamp: '2026-12-20T00:00:03.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'tutorial_completed',
        userId: 'user-1',
        timestamp: '2026-12-20T00:00:04.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'first_artifact_created',
        userId: 'user-1',
        timestamp: '2026-12-20T00:00:05.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'first_real_workflow_started',
        userId: 'user-1',
        timestamp: '2026-12-20T00:00:06.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
        stepIndex: 99,
      },
    ];
    setSetting?.({}, 'tutorialTelemetryEvents', events);
    expect(getSetting?.({}, 'tutorialTelemetryEvents')).toEqual(events);

    const nullProtoEvent = Object.create(null) as Record<string, unknown>;
    nullProtoEvent['eventName'] = 'tutorial_started';
    nullProtoEvent['userId'] = 'u'.repeat(128);
    nullProtoEvent['timestamp'] = '2026-12-20T00:00:07.000Z';
    nullProtoEvent['firstLaunchAt'] = '2026-12-20T00:00:00.000Z';
    nullProtoEvent['cohort'] = 'guided-onboarding';
    setSetting?.({}, 'tutorialTelemetryEvents', [nullProtoEvent]);
    expect(getSetting?.({}, 'tutorialTelemetryEvents')).toEqual([
      {
        eventName: 'tutorial_started',
        userId: 'u'.repeat(128),
        timestamp: '2026-12-20T00:00:07.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
    ]);

    setSetting?.({}, 'tutorialTelemetryEvents', []);
    expect(getSetting?.({}, 'tutorialTelemetryEvents')).toEqual([]);

    const maxEvents = Array.from({ length: 500 }, () => ({
      eventName: 'tutorial_started',
      userId: 'user-max',
      timestamp: '2026-12-20T00:00:01.000Z',
      firstLaunchAt: '2026-12-20T00:00:00.000Z',
      cohort: 'guided-onboarding',
    }));
    setSetting?.({}, 'tutorialTelemetryEvents', maxEvents);
    expect(getSetting?.({}, 'tutorialTelemetryEvents')).toHaveLength(500);
  });

  it('rejects disallowed keys on SETTINGS_GET and SETTINGS_SET', () => {
    const store = new InMemoryConfigStore();
    store.set('encryptedApiKey', 'secret');
    store.set('trustedWorkspaceConfigs', { '/ws': 'hash' });
    store.set('userProfile', { name: 'Alice' });
    store.set('authMode', 'api-key');
    store.set('workspacePath', '/tmp/ws');
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const getSetting = handlers.get(IPC_CHANNELS.SETTINGS_GET);
    const setSetting = handlers.get(IPC_CHANNELS.SETTINGS_SET);

    const disallowedGetKeys = [
      'encryptedApiKey',
      'trustedWorkspaceConfigs',
      'userProfile',
      'authMode',
      '__proto__',
      'constructor',
      'prototype',
      'customKey',
    ];
    for (const key of disallowedGetKeys) {
      expect(() => getSetting?.({}, key)).toThrow('Settings key is not allowed');
    }

    const disallowedSetKeys = ['workspacePath', ...disallowedGetKeys];
    for (const key of disallowedSetKeys) {
      expect(() => setSetting?.({}, key, 'tampered')).toThrow('Settings key is not allowed');
    }

    expect(store.get('workspacePath')).toBe('/tmp/ws');
    expect(store.get('encryptedApiKey')).toBe('secret');
    expect(store.get('trustedWorkspaceConfigs')).toEqual({ '/ws': 'hash' });
    expect(store.get('userProfile')).toEqual({ name: 'Alice' });
    expect(store.get('authMode')).toBe('api-key');
  });

  it('validates boolean and ISO date values on SETTINGS_SET without overwriting stored state', () => {
    const store = new InMemoryConfigStore();
    store.set('tutorialSeen', true);
    store.set('tutorialAutoLaunchEnabled', false);
    store.set('firstLaunchAt', '2026-12-20T00:00:00.000Z');
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setSetting = handlers.get(IPC_CHANNELS.SETTINGS_SET);

    for (const invalidBool of ['true', 1, null, undefined, {}]) {
      expect(() => setSetting?.({}, 'tutorialSeen', invalidBool)).toThrow(
        'tutorialSeen must be a boolean',
      );
      expect(() => setSetting?.({}, 'tutorialAutoLaunchEnabled', invalidBool)).toThrow(
        'tutorialAutoLaunchEnabled must be a boolean',
      );
    }

    const oversizedIso = `2026-12-20T00:00:00.${'0'.repeat(50)}Z`;
    for (const invalidDate of [
      '',
      'not-a-date',
      '1',
      '1969-12-31T23:59:59.999Z',
      '2026-13-45T00:00:00.000Z',
      oversizedIso,
      123456,
      null,
    ]) {
      expect(() => setSetting?.({}, 'firstLaunchAt', invalidDate)).toThrow(
        'firstLaunchAt must be a valid ISO date string',
      );
    }

    expect(store.get('tutorialSeen')).toBe(true);
    expect(store.get('tutorialAutoLaunchEnabled')).toBe(false);
    expect(store.get('firstLaunchAt')).toBe('2026-12-20T00:00:00.000Z');
  });

  it('validates tutorialArtifact schema, prototype, and bounds on SETTINGS_SET', () => {
    const store = new InMemoryConfigStore();
    const saved = {
      title: 'Saved Plan',
      items: ['One', 'Two', 'Three'],
      createdAt: '2026-12-20T00:01:00.000Z',
    };
    store.set('tutorialArtifact', saved);
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setSetting = handlers.get(IPC_CHANNELS.SETTINGS_SET);

    class FakeArtifact {
      title = 'Plan';
      items = ['One', 'Two', 'Three'];
      createdAt = '2026-12-20T00:01:00.000Z';
    }

    const protoPolluted = JSON.parse(
      '{"__proto__":{"polluted":true},"title":"Plan","items":["One","Two","Three"],"createdAt":"2026-12-20T00:01:00.000Z"}',
    ) as unknown;
    const constructorKey = {
      constructor: {},
      title: 'Plan',
      items: ['One', 'Two', 'Three'],
      createdAt: '2026-12-20T00:01:00.000Z',
    };
    const prototypeKey = {
      prototype: {},
      title: 'Plan',
      items: ['One', 'Two', 'Three'],
      createdAt: '2026-12-20T00:01:00.000Z',
    };
    const withSymbol = {
      ...saved,
      [Symbol('extra')]: 'nope',
    };
    const sparseItems = ['One', , 'Three'];

    const invalidArtifacts: unknown[] = [
      null,
      'not-an-object',
      ['One', 'Two', 'Three'],
      new Date(),
      new FakeArtifact(),
      protoPolluted,
      constructorKey,
      prototypeKey,
      withSymbol,
      { ...saved, extra: 'unexpected' },
      { ...saved, title: '' },
      { ...saved, title: 't'.repeat(201) },
      { ...saved, items: ['One', 'Two'] },
      { ...saved, items: ['One', 'Two', 'Three', 'Four'] },
      { ...saved, items: 'not-an-array' },
      { ...saved, items: sparseItems },
      { ...saved, items: ['One', '', 'Three'] },
      { ...saved, items: ['i'.repeat(501), 'Two', 'Three'] },
      { ...saved, items: ['One', 2, 'Three'] },
      { ...saved, createdAt: 'not-a-date' },
    ];

    for (const candidate of invalidArtifacts) {
      expect(() => setSetting?.({}, 'tutorialArtifact', candidate)).toThrow(/tutorialArtifact/);
    }
    expect(store.get('tutorialArtifact')).toEqual(saved);
  });

  it('validates tutorialTelemetryEvents schema, literals, prototype, and bounds on SETTINGS_SET', () => {
    const store = new InMemoryConfigStore();
    const validEvent = {
      eventName: 'step_completed',
      userId: 'user-1',
      timestamp: '2026-12-20T00:00:05.000Z',
      firstLaunchAt: '2026-12-20T00:00:00.000Z',
      cohort: 'guided-onboarding',
      stepIndex: 2,
    };
    store.set('tutorialTelemetryEvents', [validEvent]);
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setSetting = handlers.get(IPC_CHANNELS.SETTINGS_SET);

    class FakeEvent {
      eventName = 'tutorial_started';
      userId = 'user-1';
      timestamp = '2026-12-20T00:00:05.000Z';
      firstLaunchAt = '2026-12-20T00:00:00.000Z';
      cohort = 'guided-onboarding';
    }

    const protoPolluted = JSON.parse(
      '{"__proto__":{"polluted":true},"eventName":"tutorial_started","userId":"user-1","timestamp":"2026-12-20T00:00:05.000Z","firstLaunchAt":"2026-12-20T00:00:00.000Z","cohort":"guided-onboarding"}',
    ) as unknown;
    const sparseEvents = new Array<unknown>(1);
    const oversizedArray = Array.from({ length: 501 }, () => validEvent);

    const invalidPayloads: unknown[] = [
      'not-an-array',
      null,
      {},
      oversizedArray,
      sparseEvents,
      [null],
      [[]],
      [new FakeEvent()],
      [protoPolluted],
      [{ ...validEvent, constructor: {} }],
      [{ ...validEvent, prototype: {} }],
      [{ ...validEvent, extra: 'unexpected' }],
      [{ ...validEvent, [Symbol('extra')]: true }],
      [{ ...validEvent, eventName: 'invalid_event' }],
      [{ ...validEvent, eventName: 'toString' }],
      [{ ...validEvent, cohort: 'unknown-cohort' }],
      [{ ...validEvent, cohort: '__proto__' }],
      [{ ...validEvent, userId: '' }],
      [{ ...validEvent, userId: 'u'.repeat(129) }],
      [{ ...validEvent, timestamp: 1700000000000 }],
      [{ ...validEvent, timestamp: 'not-a-date' }],
      [{ ...validEvent, timestamp: '1969-12-31T23:59:59.000Z' }],
      [{ ...validEvent, firstLaunchAt: 'not-a-date' }],
      [{ ...validEvent, stepIndex: -1 }],
      [{ ...validEvent, stepIndex: 100 }],
      [{ ...validEvent, stepIndex: 1.5 }],
      [{ ...validEvent, stepIndex: Number.NaN }],
      [{ ...validEvent, stepIndex: Number.POSITIVE_INFINITY }],
      [{ ...validEvent, stepIndex: '2' }],
      [{ ...validEvent, stepIndex: null }],
    ];

    for (const payload of invalidPayloads) {
      expect(() => setSetting?.({}, 'tutorialTelemetryEvents', payload)).toThrow(
        /tutorialTelemetryEvents/,
      );
    }
    expect(store.get('tutorialTelemetryEvents')).toEqual([validEvent]);
  });

  it('rejects oversized role on PROFILE_SET without overwriting existing profile', () => {
    const store = new InMemoryConfigStore();
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setProfile = handlers.get(IPC_CHANNELS.PROFILE_SET);
    const getProfile = handlers.get(IPC_CHANNELS.PROFILE_GET);

    setProfile?.({}, 'Alice', 'r'.repeat(100));
    expect(getProfile?.({})).toMatchObject({ name: 'Alice', role: 'r'.repeat(100) });

    expect(() => setProfile?.({}, 'Alice', 'r'.repeat(101))).toThrow(
      'Profile role must be at most 100 characters',
    );
    expect(() => setProfile?.({}, 'Alice', ' '.repeat(101))).toThrow(
      'Profile role must be at most 100 characters',
    );
    expect(getProfile?.({})).toMatchObject({ name: 'Alice', role: 'r'.repeat(100) });
  });

  it('throws error when getting/setting empty setting key', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const getSetting = handlers.get(IPC_CHANNELS.SETTINGS_GET);
    const setSetting = handlers.get(IPC_CHANNELS.SETTINGS_SET);
    expect(() => getSetting?.({}, '')).toThrow('Settings key must be a non-empty string');
    expect(() => setSetting?.({}, '', 'value')).toThrow('Settings key must be a non-empty string');
    expect(() => getSetting?.({}, 123)).toThrow('Settings key must be a non-empty string');
  });

  it('throws error when setting profile with empty name', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const setProfile = handlers.get(IPC_CHANNELS.PROFILE_SET);
    expect(() => setProfile?.({}, '')).toThrow('Profile name must be a non-empty string');
    expect(() => setProfile?.({}, 123)).toThrow('Profile name must be a non-empty string');
  });

  it('selects avatar persona and updates profile', () => {
    const store = new InMemoryConfigStore();
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setProfile = handlers.get(IPC_CHANNELS.PROFILE_SET);
    setProfile?.({}, 'Alice');
    const selectAvatar = handlers.get(IPC_CHANNELS.AVATAR_SELECT);
    selectAvatar?.({}, 'persona-123');
    const getProfile = handlers.get(IPC_CHANNELS.PROFILE_GET);
    const profile = getProfile?.({}) as { avatarPersonaId: string; name: string } | undefined;
    expect(profile?.avatarPersonaId).toBe('persona-123');

    // Updating the profile name preserves the existing avatarPersonaId
    setProfile?.({}, 'Alice Updated');
    const updatedProfile = getProfile?.({}) as
      | { avatarPersonaId: string; name: string }
      | undefined;
    expect(updatedProfile?.name).toBe('Alice Updated');
    expect(updatedProfile?.avatarPersonaId).toBe('persona-123');
  });

  it('throws error when selecting avatar with empty persona ID', () => {
    const store = new InMemoryConfigStore();
    const handler = new SettingsIPCHandler(createMockKeyManager(), store);
    handler.register(ipcMain);
    const setProfile = handlers.get(IPC_CHANNELS.PROFILE_SET);
    setProfile?.({}, 'Alice');
    const selectAvatar = handlers.get(IPC_CHANNELS.AVATAR_SELECT);
    expect(() => selectAvatar?.({}, '')).toThrow('Avatar persona ID must be a non-empty string');
    expect(() => selectAvatar?.({}, 123)).toThrow('Avatar persona ID must be a non-empty string');
  });

  it('throws error when selecting avatar without profile', () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);
    const selectAvatar = handlers.get(IPC_CHANNELS.AVATAR_SELECT);
    expect(() => selectAvatar?.({}, 'persona-123')).toThrow('User profile not found');
  });

  it('deletes any previously stored key when ENV_KEY is selected via SETTINGS_STORE_KEY', () => {
    const keyManager = createMockKeyManager(true);
    const handler = new SettingsIPCHandler(keyManager, new InMemoryConfigStore());
    handler.register(ipcMain);
    const storeKey = handlers.get(IPC_CHANNELS.SETTINGS_STORE_KEY);
    storeKey?.({}, 'ENV_KEY');
    expect(keyManager.deleteKey).toHaveBeenCalledTimes(1);
    expect(keyManager.storeKey).not.toHaveBeenCalled();
  });

  it('registers file:upload-dialog and delegates to openFilesDialog callback', async () => {
    const openFilesDialog = vi.fn().mockResolvedValue(['/tmp/a.pdf', '/tmp/b.md']);
    const handler = new SettingsIPCHandler(
      createMockKeyManager(),
      new InMemoryConfigStore(),
      undefined,
      undefined,
      openFilesDialog,
    );
    handler.register(ipcMain);

    const openDialog = handlers.get(IPC_CHANNELS.FILE_UPLOAD_DIALOG);
    await expect(openDialog?.({})).resolves.toEqual(['/tmp/a.pdf', '/tmp/b.md']);
    expect(openFilesDialog).toHaveBeenCalledOnce();
  });

  it('defaults file:upload-dialog to an empty list when no callback is provided', async () => {
    const handler = new SettingsIPCHandler(createMockKeyManager(), new InMemoryConfigStore());
    handler.register(ipcMain);

    const openDialog = handlers.get(IPC_CHANNELS.FILE_UPLOAD_DIALOG);
    await expect(openDialog?.({})).resolves.toEqual([]);
  });

  it('does not report a trust change when Trust is refused', () => {
    const refused: WorkspaceTrustAssessment = {
      workspacePath: '/tmp/ws',
      requiresPrompt: true,
      decision: 'ignore',
      settingSources: [],
      snapshotSha256: 'snap-new',
      findings: [],
    };
    const onTrustChanged = vi.fn();
    const handler = new SettingsIPCHandler(
      createMockKeyManager(),
      new InMemoryConfigStore(),
      undefined,
      undefined,
      undefined,
      { assess: vi.fn(), recordDecision: vi.fn().mockReturnValue(refused) },
      onTrustChanged,
    );
    handler.register(ipcMain);
    const setTrust = handlers.get(IPC_CHANNELS.WORKSPACE_SET_TRUST);

    expect(setTrust?.({}, '/tmp/ws', 'trust', undefined, 'snap-old')).toEqual(refused);
    expect(onTrustChanged).not.toHaveBeenCalled();
    setTrust?.({}, '/tmp/ws', 'ignore');
    expect(onTrustChanged).toHaveBeenCalledWith('/tmp/ws', refused);
  });

  it('registers workspace trust channels and validates inputs', () => {
    const assessment: WorkspaceTrustAssessment = {
      workspacePath: '/tmp/ws',
      requiresPrompt: true,
      decision: 'ignore',
      settingSources: [],
      snapshotSha256: 'snap-123',
      findings: [],
    };
    const trustScanner = {
      assess: vi.fn().mockReturnValue(assessment),
      recordDecision: vi.fn((_path: string, decision: 'trust' | 'ignore') => ({
        ...assessment,
        requiresPrompt: false,
        decision,
      })),
    };

    const onTrustChanged = vi.fn();
    const handler = new SettingsIPCHandler(
      createMockKeyManager(),
      new InMemoryConfigStore(),
      undefined,
      undefined,
      undefined,
      trustScanner,
      onTrustChanged,
    );
    handler.register(ipcMain);

    const assess = handlers.get(IPC_CHANNELS.WORKSPACE_ASSESS_TRUST);
    const setTrust = handlers.get(IPC_CHANNELS.WORKSPACE_SET_TRUST);

    expect(assess?.({}, '/tmp/ws')).toEqual(assessment);
    expect(trustScanner.assess).toHaveBeenCalledWith('/tmp/ws');
    expect(() => assess?.({}, '')).toThrow('Workspace path must be a non-empty string');

    expect(setTrust?.({}, '/tmp/ws', 'trust', undefined, 'snap-123')).toEqual({
      ...assessment,
      requiresPrompt: false,
      decision: 'trust',
    });
    expect(onTrustChanged).toHaveBeenCalledWith('/tmp/ws', {
      ...assessment,
      requiresPrompt: false,
      decision: 'trust',
    });
    expect(trustScanner.recordDecision).toHaveBeenCalledWith(
      '/tmp/ws',
      'trust',
      'workspace-trust',
      'snap-123',
    );
    expect(setTrust?.({}, '/tmp/ws', 'trust', 'session-99', 'snap-123')).toEqual({
      ...assessment,
      requiresPrompt: false,
      decision: 'trust',
    });
    expect(trustScanner.recordDecision).toHaveBeenCalledWith(
      '/tmp/ws',
      'trust',
      'session-99',
      'snap-123',
    );
    expect(setTrust?.({}, '/tmp/ws', 'ignore')).toEqual({ ...assessment, requiresPrompt: false });
    expect(trustScanner.recordDecision).toHaveBeenCalledWith('/tmp/ws', 'ignore');
    expect(setTrust?.({}, '/tmp/ws', 'ignore', 'session-99', 'snap-ignore')).toEqual({
      ...assessment,
      requiresPrompt: false,
    });
    expect(trustScanner.recordDecision).toHaveBeenCalledWith('/tmp/ws', 'ignore', 'session-99');
    expect(() => setTrust?.({}, '', 'trust', undefined, 'snap-123')).toThrow(
      'Workspace path must be a non-empty string',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'allow')).toThrow(
      'Trust decision must be either "ignore" or "trust"',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'trust', '', 'snap-123')).toThrow(
      'Session ID must be a non-empty string',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'trust', 123, 'snap-123')).toThrow(
      'Session ID must be a non-empty string',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'trust')).toThrow(
      'Assessment snapshot must be a non-empty string',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'trust', 'session-99', '')).toThrow(
      'Assessment snapshot must be a non-empty string',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'trust', 'session-99', 42)).toThrow(
      'Assessment snapshot must be a non-empty string',
    );
    expect(() => setTrust?.({}, '/tmp/ws', 'ignore', 'session-99', '')).toThrow(
      'Assessment snapshot must be a non-empty string',
    );
  });
});
