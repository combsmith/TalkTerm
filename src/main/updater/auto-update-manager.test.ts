/* eslint-disable @typescript-eslint/unbound-method -- vi.fn() mocks */
import { describe, expect, it, vi } from 'vitest';
import {
  AutoUpdateManager,
  type UpdateStatus,
  type UpdaterBackend,
  type UpdaterLogger,
} from './auto-update-manager';

type UpdaterEvent =
  | 'checking-for-update'
  | 'update-available'
  | 'update-not-available'
  | 'update-downloaded'
  | 'error';

interface MockUpdaterHarness {
  backend: UpdaterBackend;
  emit: (event: UpdaterEvent, ...args: unknown[]) => void;
}

function createMockUpdaterBackend(): MockUpdaterHarness {
  const listeners = new Map<UpdaterEvent, Array<(...args: unknown[]) => void>>();

  const backend: UpdaterBackend = {
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    quitAndInstall: vi.fn(),
    on: vi.fn((event: UpdaterEvent, listener: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    }),
  };

  return {
    backend,
    emit: (event: UpdaterEvent, ...args: unknown[]): void => {
      const registered = listeners.get(event) ?? [];
      for (const listener of registered) {
        listener(...args);
      }
    },
  };
}

function createMockLogger(): UpdaterLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
  };
}

describe('AutoUpdateManager', () => {
  it('starts in idle state before initialize is called', () => {
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.1.0',
    });

    expect(manager.getStatus()).toEqual({
      state: 'idle',
      currentVersion: '0.1.0',
      message: 'Update checker has not been initialized.',
    });
  });

  it('returns an immutable copy from getStatus', () => {
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.1.0',
    });

    const snapshot = manager.getStatus();
    (snapshot as { state: string }).state = 'error';

    expect(manager.getStatus().state).toBe('idle');
  });

  it('does not call backend when checkForUpdates or quitAndInstall runs before initialize', () => {
    const { backend } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.1.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    const status = manager.checkForUpdates();
    const installed = manager.quitAndInstall();

    expect(status.state).toBe('idle');
    expect(installed).toBe(false);
    expect(backend.checkForUpdates).not.toHaveBeenCalled();
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
  });

  it('disables updates in development builds without touching the backend', () => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    const changes: UpdateStatus[] = [];
    const manager = new AutoUpdateManager({
      isPackaged: false,
      currentVersion: '0.1.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
      logger,
      onStatusChange: (status) => {
        changes.push(status);
      },
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'disabled',
      currentVersion: '0.1.0',
      message: 'Auto-updates are disabled in development builds.',
    });
    expect(changes).toEqual([status]);
    expect(logger.info).toHaveBeenCalledWith(
      '[AutoUpdateManager] Auto-updates are disabled in development builds.',
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(backend.setFeedURL).not.toHaveBeenCalled();
    expect(backend.on).not.toHaveBeenCalled();
    expect(backend.checkForUpdates).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'undefined feedUrl', feedUrl: undefined },
    { label: 'empty feedUrl', feedUrl: '' },
    { label: 'whitespace-only feedUrl', feedUrl: '   ' },
  ])('disables updates with a warning when packaged build has $label', ({ feedUrl }) => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      backend,
      logger,
      ...(feedUrl !== undefined ? { feedUrl } : {}),
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'disabled',
      currentVersion: '0.2.0',
      message: 'Auto-update feed is not configured for this build.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Auto-update feed is not configured for this build.',
    );
    expect(backend.setFeedURL).not.toHaveBeenCalled();
    expect(backend.on).not.toHaveBeenCalled();
  });

  it('disables updates with a warning when packaged build has no backend', () => {
    const logger = createMockLogger();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      logger,
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'disabled',
      currentVersion: '0.2.0',
      message: 'Auto-update feed is not configured for this build.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Auto-update feed is not configured for this build.',
    );
  });

  it.each([
    'http://updates.example.com/talkterm',
    'ftp://updates.example.com/talkterm',
    'not-a-valid-url',
    'https://github.com@evil.example.com/feed',
    'https://user:pass@updates.example.com/feed',
    'https://:pass@updates.example.com/feed',
  ])('rejects insecure or malformed feed URL %s with a warning', (feedUrl) => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl,
      backend,
      logger,
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'disabled',
      currentVersion: '0.2.0',
      message: 'Auto-updates are disabled because the update feed URL must use HTTPS.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Auto-update feed URL must use https://'),
    );
    expect(backend.setFeedURL).not.toHaveBeenCalled();
    expect(backend.on).not.toHaveBeenCalled();
  });

  it('configures the feed URL and registers all 5 event listeners for valid HTTPS builds', () => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    const changes: UpdateStatus[] = [];
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: '  https://updates.example.com/talkterm  ',
      backend,
      logger,
      onStatusChange: (status) => {
        changes.push(status);
      },
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'idle',
      currentVersion: '0.2.0',
      message: 'Auto-updates are enabled.',
    });
    expect(changes).toEqual([status]);
    expect(backend.setFeedURL).toHaveBeenCalledTimes(1);
    expect(backend.setFeedURL).toHaveBeenCalledWith({
      url: 'https://updates.example.com/talkterm',
    });
    expect(backend.on).toHaveBeenCalledTimes(5);
    expect(logger.info).toHaveBeenCalledWith(
      '[AutoUpdateManager] Auto-updates initialized for version 0.2.0.',
    );
  });

  it('is idempotent when initialize is called more than once', () => {
    const { backend } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    const first = manager.initialize();
    const second = manager.initialize();

    expect(second).toEqual(first);
    expect(backend.setFeedURL).toHaveBeenCalledTimes(1);
    expect(backend.on).toHaveBeenCalledTimes(5);
  });

  it('transitions through checking, available, up-to-date, and downloaded events', () => {
    const { backend, emit } = createMockUpdaterBackend();
    const changes: UpdateStatus[] = [];
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
      onStatusChange: (status) => {
        changes.push(status);
      },
    });

    manager.initialize();
    changes.length = 0;

    emit('checking-for-update');
    emit('update-available', { version: '0.3.0' });
    emit('update-not-available');
    emit('update-downloaded', undefined, 'notes', '0.3.0');

    expect(changes).toEqual([
      {
        state: 'checking',
        currentVersion: '0.2.0',
        message: 'Checking for updates...',
      },
      {
        state: 'available',
        currentVersion: '0.2.0',
        releaseVersion: '0.3.0',
        message: 'Version 0.3.0 is available.',
      },
      {
        state: 'up-to-date',
        currentVersion: '0.2.0',
        message: 'TalkTerm is up to date.',
      },
      {
        state: 'downloaded',
        currentVersion: '0.2.0',
        releaseVersion: '0.3.0',
        message: 'Version 0.3.0 is ready to install.',
      },
    ]);
  });

  it('omits releaseVersion when available or downloaded events carry no usable version', () => {
    const { backend, emit } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    manager.initialize();

    emit('update-available');
    expect(manager.getStatus()).toEqual({
      state: 'available',
      currentVersion: '0.2.0',
      message: 'A new version is available.',
    });
    expect('releaseVersion' in manager.getStatus()).toBe(false);

    emit('update-available', { version: '   ' });
    expect(manager.getStatus()).toEqual({
      state: 'available',
      currentVersion: '0.2.0',
      message: 'A new version is available.',
    });

    emit('update-available', { version: 42 });
    expect(manager.getStatus()).toEqual({
      state: 'available',
      currentVersion: '0.2.0',
      message: 'A new version is available.',
    });

    emit('update-available', null);
    expect(manager.getStatus()).toEqual({
      state: 'available',
      currentVersion: '0.2.0',
      message: 'A new version is available.',
    });

    emit('update-downloaded', undefined, 'notes', '   ');
    expect(manager.getStatus()).toEqual({
      state: 'downloaded',
      currentVersion: '0.2.0',
      message: 'An update is ready to install.',
    });
    expect('releaseVersion' in manager.getStatus()).toBe(false);

    emit('update-downloaded', { version: '   ' }, 'notes', '0.5.0');
    expect(manager.getStatus()).toEqual({
      state: 'downloaded',
      currentVersion: '0.2.0',
      releaseVersion: '0.5.0',
      message: 'Version 0.5.0 is ready to install.',
    });

    emit('update-downloaded', { version: '0.4.0' });
    expect(manager.getStatus()).toEqual({
      state: 'downloaded',
      currentVersion: '0.2.0',
      releaseVersion: '0.4.0',
      message: 'Version 0.4.0 is ready to install.',
    });
  });

  it('maps updater error events to a non-technical message and logs technical details', () => {
    const { backend, emit } = createMockUpdaterBackend();
    const logger = createMockLogger();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
      logger,
    });

    manager.initialize();
    emit('error', new Error('ERR_TLS_CERT_ALTNAME_INVALID'));

    expect(manager.getStatus()).toEqual({
      state: 'error',
      currentVersion: '0.2.0',
      message: 'Could not check for updates right now.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Update check failed: ERR_TLS_CERT_ALTNAME_INVALID',
    );

    emit('error', 'raw socket hang up');
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Update check failed: raw socket hang up',
    );
  });

  it('triggers backend.checkForUpdates only when initialized and enabled', () => {
    const { backend, emit } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    manager.initialize();
    backend.checkForUpdates = vi.fn(() => {
      emit('checking-for-update');
    });

    const status = manager.checkForUpdates();

    expect(backend.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(status.state).toBe('checking');
  });

  it('does not call backend.checkForUpdates when disabled', () => {
    const { backend } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: false,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    manager.initialize();
    const status = manager.checkForUpdates();

    expect(backend.checkForUpdates).not.toHaveBeenCalled();
    expect(status.state).toBe('disabled');
  });

  it('catches synchronous throws from backend.checkForUpdates and transitions to error', () => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    backend.checkForUpdates = vi.fn(() => {
      throw new Error('Cannot check updates while offline');
    });
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
      logger,
    });

    manager.initialize();
    const status = manager.checkForUpdates();

    expect(status).toEqual({
      state: 'error',
      currentVersion: '0.2.0',
      message: 'Could not check for updates right now.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Update check failed: Cannot check updates while offline',
    );
  });

  it('catches synchronous throws from backend.setFeedURL during initialize without crashing', () => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    backend.setFeedURL = vi.fn(() => {
      throw new Error('Could not locate app signature for Squirrel.Mac');
    });
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
      logger,
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'error',
      currentVersion: '0.2.0',
      message: 'Could not check for updates right now.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Update check failed: Could not locate app signature for Squirrel.Mac',
    );
    expect(backend.on).not.toHaveBeenCalled();
    expect(manager.checkForUpdates()).toEqual(status);
    expect(backend.checkForUpdates).not.toHaveBeenCalled();
  });

  it('catches synchronous throws from backend.on during initialize without crashing', () => {
    const { backend } = createMockUpdaterBackend();
    const logger = createMockLogger();
    backend.on = vi.fn(() => {
      throw new Error('Event registration unsupported on platform');
    });
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
      logger,
    });

    const status = manager.initialize();

    expect(status).toEqual({
      state: 'error',
      currentVersion: '0.2.0',
      message: 'Could not check for updates right now.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[AutoUpdateManager] Update check failed: Event registration unsupported on platform',
    );
    expect(manager.checkForUpdates()).toEqual(status);
    expect(backend.checkForUpdates).not.toHaveBeenCalled();
  });

  it.each(['checking', 'available', 'downloaded'] as const)(
    'short-circuits checkForUpdates when state is %s',
    (state) => {
      const { backend, emit } = createMockUpdaterBackend();
      const manager = new AutoUpdateManager({
        isPackaged: true,
        currentVersion: '0.2.0',
        feedUrl: 'https://updates.example.com/talkterm',
        backend,
      });

      manager.initialize();
      if (state === 'checking') {
        emit('checking-for-update');
      } else if (state === 'available') {
        emit('update-available', { version: '0.3.0' });
      } else {
        emit('update-downloaded', { version: '0.3.0' });
      }

      const expected = manager.getStatus();
      const result = manager.checkForUpdates();

      expect(result).toEqual(expected);
      expect(backend.checkForUpdates).not.toHaveBeenCalled();
    },
  );

  it('allows checkForUpdates again after up-to-date or error states', () => {
    const { backend, emit } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    manager.initialize();
    emit('update-not-available');
    manager.checkForUpdates();
    expect(backend.checkForUpdates).toHaveBeenCalledTimes(1);

    emit('error', new Error('temporary network blip'));
    manager.checkForUpdates();
    expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('calls quitAndInstall and returns true only when state is downloaded', () => {
    const { backend, emit } = createMockUpdaterBackend();
    const manager = new AutoUpdateManager({
      isPackaged: true,
      currentVersion: '0.2.0',
      feedUrl: 'https://updates.example.com/talkterm',
      backend,
    });

    manager.initialize();
    expect(manager.quitAndInstall()).toBe(false);

    emit('checking-for-update');
    expect(manager.quitAndInstall()).toBe(false);

    emit('update-available', { version: '0.3.0' });
    expect(manager.quitAndInstall()).toBe(false);

    emit('update-downloaded', undefined, 'notes', '0.3.0');
    expect(manager.quitAndInstall()).toBe(true);
    expect(backend.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('uses console logger by default when no custom logger is provided', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const devManager = new AutoUpdateManager({
        isPackaged: false,
        currentVersion: '0.2.0',
      });
      devManager.initialize();

      const unconfiguredManager = new AutoUpdateManager({
        isPackaged: true,
        currentVersion: '0.2.0',
      });
      unconfiguredManager.initialize();

      expect(infoSpy).toHaveBeenCalledWith(
        '[AutoUpdateManager] Auto-updates are disabled in development builds.',
      );
      expect(warnSpy).toHaveBeenCalledWith(
        '[AutoUpdateManager] Auto-update feed is not configured for this build.',
      );
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
