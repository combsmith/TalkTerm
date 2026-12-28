import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  app,
  autoUpdater as electronAutoUpdater,
  BrowserWindow,
  dialog,
  safeStorage,
  session,
  shell,
} from 'electron';
import { IPC_CHANNELS } from '../shared/types/domain/ipc-channels';
import type { AuthMode } from '../shared/types/ports/agent-backend';
import { AgentMessageRouter } from './agent/agent-message-router';
import { ClaudeSdkBackend } from './agent/claude-sdk-backend';
import { findSessionsBoundToWorkspace } from './agent/workspace-sessions';
import { detectSessionOrigin, executeWriteback } from './agent/writeback-service';
import { AgentIPCHandler } from './ipc/agent-ipc-handler';
import { FeatureIPCHandler } from './ipc/feature-ipc-handler';
import { SessionIPCHandler } from './ipc/session-ipc-handler';
import { SettingsIPCHandler } from './ipc/settings-ipc-handler';
import { SpeechIPCHandler } from './ipc/speech-ipc-handler';
import { checkAdminPrivileges, type AdminCheckResult } from './security/admin-check';
import { SafeStorageKeyManager } from './security/safe-storage-key-manager';
import { WorkspaceTrustScanner } from './security/workspace-trust-scanner';
import { SherpaOnnxStt } from './speech/sherpa-onnx-stt';
import { initializeDatabase, type Database } from './storage/database-initializer';
import { ElectronConfigStore } from './storage/electron-config-store';
import { MemoryIndexStore } from './storage/memory-index-store';
import { PreferenceTracker } from './storage/preference-tracker';
import { SqliteAuditRepository } from './storage/sqlite-audit-repository';
import { SqliteSessionRepository } from './storage/sqlite-session-repository';
import { AutoUpdateManager, type UpdaterBackend } from './updater/auto-update-manager';

// Squirrel.Windows startup handling — only needed on Windows
if (process.platform === 'win32') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron Forge requires CJS for squirrel startup
    const squirrelStartup = require('electron-squirrel-startup') as boolean;
    if (squirrelStartup) {
      app.quit();
    }
  } catch {
    // Module not available in production builds — safe to ignore on non-Windows
  }
}

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;

// --- Composition Root ---
// All dependencies constructed here, wired via manual constructor injection.
// No DI framework — this is the only place where concrete implementations are created.

let mainWindow: BrowserWindow | null = null;
let cachedAdminResult: AdminCheckResult | null = null;
let onMainWindowClosed: (() => void) | null = null;
let onInitialWindowLoaded: (() => void) | null = null;

function createElectronUpdaterBackend(): UpdaterBackend {
  return {
    setFeedURL: (options): void => {
      electronAutoUpdater.setFeedURL(options);
    },
    checkForUpdates: (): void => {
      electronAutoUpdater.checkForUpdates();
    },
    quitAndInstall: (): void => {
      electronAutoUpdater.quitAndInstall();
    },
    on: (event, listener): void => {
      switch (event) {
        case 'checking-for-update':
          electronAutoUpdater.on('checking-for-update', () => {
            listener();
          });
          break;
        case 'update-available':
          electronAutoUpdater.on('update-available', () => {
            listener();
          });
          break;
        case 'update-not-available':
          electronAutoUpdater.on('update-not-available', () => {
            listener();
          });
          break;
        case 'update-downloaded':
          electronAutoUpdater.on(
            'update-downloaded',
            (ev, releaseNotes, releaseName, releaseDate, updateURL) => {
              listener(ev, releaseNotes, releaseName, releaseDate, updateURL);
            },
          );
          break;
        case 'error':
          electronAutoUpdater.on('error', (err) => {
            listener(err);
          });
          break;
      }
    },
  };
}

function getActiveWebContents(): Electron.WebContents | null {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    return null;
  }
  const wc = mainWindow.webContents;
  if (wc.isDestroyed()) {
    return null;
  }
  return wc;
}

function isTrustedAppUrl(url: string): boolean {
  if (url.startsWith('file://')) {
    return true;
  }
  const devServerUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL;
  if (devServerUrl !== undefined && devServerUrl !== '' && url.startsWith(devServerUrl)) {
    return true;
  }
  return false;
}

function createMainWindow(adminResult: AdminCheckResult): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: 'TalkTerm',
    backgroundColor: '#1A1A1A',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
    onMainWindowClosed?.();
  });

  // Restrict navigation and external window opening
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) {
      event.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Send admin check result to renderer
  win.webContents.on('did-finish-load', () => {
    getActiveWebContents()?.send(IPC_CHANNELS.ADMIN_CHECK_RESULT, adminResult);
  });
  win.webContents.once('did-finish-load', () => {
    onInitialWindowLoaded?.();
    onInitialWindowLoaded = null;
  });

  // Log renderer errors to stderr for debugging
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('did-fail-load:', errorCode, errorDescription);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('render-process-gone:', details);
  });

  const devServerUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL;
  if (devServerUrl !== undefined && devServerUrl !== '') {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
  }

  // Force window to foreground
  win.show();
  win.focus();
  app.focus({ steal: true });

  // Ctrl+D / Cmd+D to toggle DevTools (developer/debug view)
  // Use before-input-event instead of globalShortcut for reliable packaged-app support
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.key === 'd' && (input.control || input.meta) && input.type === 'keyDown') {
      const activeWc = getActiveWebContents();
      if (activeWc?.isDevToolsOpened() === true) {
        activeWc.closeDevTools();
      } else {
        activeWc?.openDevTools({ mode: 'detach' });
      }
    }
  });
}

function openDatabase(dbPath: string): Database {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- native module
    const BetterSqlite3 = require('better-sqlite3') as typeof import('better-sqlite3');
    const db = new BetterSqlite3(dbPath);
    db.pragma('journal_mode = WAL');
    return db;
  } catch {
    // Fallback to Node 24's built-in node:sqlite when better-sqlite3's native binary
    // was compiled against the host Node ABI instead of Electron's ABI (e.g. E2E tests).
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- built-in module fallback
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (path: string) => Database;
    };
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    return db;
  }
}

function bootstrap(): void {
  // 1. Admin privilege check
  const adminResult = checkAdminPrivileges();
  cachedAdminResult = adminResult;

  // 2. Initialize persistence with real better-sqlite3 (or node:sqlite fallback) and persistent config store
  const envUserData = process.env['ELECTRON_USER_DATA_DIR'];
  const userDataDir =
    envUserData !== undefined && envUserData !== '' ? envUserData : app.getPath('userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  const dbPath = path.join(userDataDir, 'talkterm.db');
  const db = openDatabase(dbPath);
  initializeDatabase(db);
  const sessionRepo = new SqliteSessionRepository(db);
  const auditRepo = new SqliteAuditRepository(db);
  const memoryStore = new MemoryIndexStore(db);
  const preferenceTracker = new PreferenceTracker(db);
  const configStore = new ElectronConfigStore(path.join(userDataDir, 'config.json'));
  const trustScanner = new WorkspaceTrustScanner(configStore, auditRepo);
  const updateUrl = process.env['TALKTERM_UPDATE_URL'];
  const updaterBackend =
    app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32')
      ? createElectronUpdaterBackend()
      : undefined;
  const autoUpdateManager = new AutoUpdateManager({
    isPackaged: app.isPackaged,
    currentVersion: app.getVersion(),
    ...(updateUrl !== undefined && updateUrl !== '' ? { feedUrl: updateUrl } : {}),
    ...(updaterBackend !== undefined ? { backend: updaterBackend } : {}),
    onStatusChange: (status) => {
      getActiveWebContents()?.send(IPC_CHANNELS.UPDATER_STATUS_CHANGED, status);
    },
  });
  autoUpdateManager.initialize();
  if (app.isPackaged) {
    onInitialWindowLoaded = (): void => {
      autoUpdateManager.checkForUpdates();
    };
  }

  // 3. Security — use Electron's safeStorage for API key encryption, persisted in configStore
  const keyManager = new SafeStorageKeyManager(
    {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (text: string) => safeStorage.encryptString(text),
      decryptString: (buf: Buffer) => safeStorage.decryptString(buf),
    },
    configStore,
  );

  // 4. Agent backend
  const readSessionTrustContexts = (): Record<string, string> => {
    const raw = configStore.get('sdkSessionTrustContexts');
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {};
    }
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') {
        map[k] = v;
      }
    }
    return map;
  };
  const writeSessionTrustContext = (sessionId: string, fingerprint: string | null): void => {
    const contexts = readSessionTrustContexts();
    if (fingerprint === null) {
      const next = Object.fromEntries(Object.entries(contexts).filter(([k]) => k !== sessionId));
      sessionRepo.updateSdkSessionId(sessionId, null);
      configStore.set('sdkSessionTrustContexts', next);
      return;
    }
    configStore.set('sdkSessionTrustContexts', { ...contexts, [sessionId]: fingerprint });
  };
  const agentBackend = new ClaudeSdkBackend(
    auditRepo,
    () => {
      const stored = keyManager.retrieveKey();
      if (stored !== null && stored !== '') {
        return stored;
      }
      const envKey = process.env['ANTHROPIC_API_KEY'];
      return envKey !== undefined && envKey !== '' ? envKey : null;
    },
    (): AuthMode => {
      const mode = configStore.get('authMode');
      return mode === 'claude-subscription' ? 'claude-subscription' : 'api-key';
    },
    (): string => {
      const profile = configStore.get('userProfile') as { name?: string } | undefined;
      return profile?.name !== undefined && profile.name !== '' ? profile.name : 'User';
    },
    (): string | null => {
      const entries = memoryStore.findRecent(20);
      return entries.length > 0 ? entries.map((e) => `${e.key}: ${e.value}`).join('\n') : null;
    },
    (sessionId: string, sdkSessionId: string): void => {
      sessionRepo.updateSdkSessionId(sessionId, sdkSessionId);
    },
    (sessionId: string): string | null => {
      return sessionRepo.findById(sessionId)?.sdkSessionId ?? null;
    },
    // Bundled BMAD assets: shipped via forge `extraResource` when packaged; the checkout root in dev
    (): readonly string[] => [app.isPackaged ? process.resourcesPath : app.getAppPath()],
    (workspacePath?: string): readonly ('user' | 'project' | 'local')[] =>
      workspacePath !== undefined && workspacePath !== ''
        ? trustScanner.assess(workspacePath).settingSources
        : [],
    (): string => {
      const profile = configStore.get('userProfile') as
        | { avatarPersonaId?: string | null }
        | undefined;
      return profile?.avatarPersonaId !== undefined &&
        profile.avatarPersonaId !== null &&
        profile.avatarPersonaId !== ''
        ? profile.avatarPersonaId
        : 'mary';
    },
    undefined,
    writeSessionTrustContext,
    (sessionId: string): string | null => {
      const contexts = readSessionTrustContexts();
      return Object.hasOwn(contexts, sessionId) ? (contexts[sessionId] ?? null) : null;
    },
  );
  const agentRouter = new AgentMessageRouter(agentBackend);

  // 5. IPC handlers — register with ipcMain
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- dynamic require for ipcMain in composition root
  const { ipcMain } = require('electron') as typeof import('electron');
  const agentHandler = new AgentIPCHandler(
    agentRouter,
    getActiveWebContents,
    sessionRepo,
    auditRepo,
  );
  const settingsHandler = new SettingsIPCHandler(
    keyManager,
    configStore,
    async () => {
      const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async (key: string) => {
      try {
        const res = await fetch('https://api.anthropic.com/v1/models', {
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 401 || res.status === 403) {
          return {
            valid: false,
            message: 'That API key was rejected by Anthropic. Please check the key and try again.',
          };
        }
        return { valid: true };
      } catch {
        // Network unreachable during setup — accept valid prefix so offline setup isn't blocked
        return { valid: true };
      }
    },
    async () => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Documents', extensions: ['pdf', 'txt', 'md', 'docx', 'csv', 'json'] }],
      });
      return result.canceled ? [] : result.filePaths;
    },
    trustScanner,
    (wsPath, assessment) => {
      if (!assessment.settingSources.includes('project')) {
        agentBackend.invalidateWorkspaceTrust(wsPath);
        for (const sessionId of findSessionsBoundToWorkspace(
          sessionRepo,
          Object.keys(readSessionTrustContexts()),
          wsPath,
        )) {
          writeSessionTrustContext(sessionId, null);
        }
      }
    },
  );
  const sessionHandler = new SessionIPCHandler(sessionRepo, configStore, keyManager, agentRouter);
  const featureHandler = new FeatureIPCHandler(
    preferenceTracker,
    { detectOrigin: detectSessionOrigin, execute: executeWriteback },
    {
      getStatus: () => autoUpdateManager.getStatus(),
      checkForUpdates: () => autoUpdateManager.checkForUpdates(),
      quitAndInstall: () => autoUpdateManager.quitAndInstall(),
    },
    sessionRepo,
    configStore,
    auditRepo,
    getActiveWebContents,
  );
  const sherpaOnnxStt = new SherpaOnnxStt();
  const speechHandler = new SpeechIPCHandler(sherpaOnnxStt, getActiveWebContents);
  onMainWindowClosed = (): void => {
    speechHandler.stopCapture();
    agentHandler.cancelActiveOperations();
  };
  agentHandler.register(ipcMain);
  settingsHandler.register(ipcMain);
  sessionHandler.register(ipcMain);
  featureHandler.register(ipcMain);
  speechHandler.register(ipcMain);

  // 5a. Admin check and app lifecycle IPC handlers
  ipcMain.handle(IPC_CHANNELS.ADMIN_RETRY_CHECK, () => {
    const freshResult = checkAdminPrivileges();
    cachedAdminResult = freshResult;
    return freshResult;
  });
  ipcMain.on(IPC_CHANNELS.QUIT_APP, () => {
    app.quit();
  });
  ipcMain.handle(IPC_CHANNELS.SESSION_GET_INCOMPLETE, (_event: unknown, workspacePath: unknown) => {
    if (typeof workspacePath !== 'string') {
      return [];
    }
    const trimmed = workspacePath.trim();
    const storedWorkspace = configStore.get('workspacePath');
    const resolvedPath =
      trimmed !== ''
        ? trimmed
        : typeof storedWorkspace === 'string' && storedWorkspace.trim() !== ''
          ? storedWorkspace.trim()
          : os.tmpdir();
    return sessionRepo.findIncomplete(resolvedPath);
  });

  // 6. Grant microphone permission for Web Speech API (STT) only to trusted app URLs
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    if (permission === 'media' && webContents !== null && isTrustedAppUrl(webContents.getURL())) {
      return true;
    }
    return false;
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === 'media' && isTrustedAppUrl(webContents.getURL())) {
      callback(true);
    } else {
      callback(false);
    }
  });

  // 7. Create initial window
  createMainWindow(adminResult);

  // 8. Crash-safe session persistence
  app.on('before-quit', () => {
    db.close();
  });
}

void app
  .whenReady()
  .then(() => {
    bootstrap();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0 && cachedAdminResult !== null) {
        createMainWindow(cachedAdminResult);
      }
    });
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to initialize app: ${msg}`);
    process.exit(1);
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
