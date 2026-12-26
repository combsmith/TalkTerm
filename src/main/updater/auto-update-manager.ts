import type { UpdateStatus, UpdateStatusState } from '../../shared/types/domain/updater';

export type { UpdateStatus, UpdateStatusState };

export interface UpdaterBackend {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(
    event:
      | 'checking-for-update'
      | 'update-available'
      | 'update-not-available'
      | 'update-downloaded'
      | 'error',
    listener: (...args: unknown[]) => void,
  ): void;
}

export interface UpdaterLogger {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface AutoUpdateManagerOptions {
  isPackaged: boolean;
  currentVersion: string;
  feedUrl?: string;
  backend?: UpdaterBackend;
  onStatusChange?: (status: UpdateStatus) => void;
  logger?: UpdaterLogger;
}

const LOG_PREFIX = '[AutoUpdateManager]';
const DEV_DISABLED_MESSAGE = 'Auto-updates are disabled in development builds.';
const UNCONFIGURED_MESSAGE = 'Auto-update feed is not configured for this build.';
const INSECURE_FEED_MESSAGE =
  'Auto-updates are disabled because the update feed URL must use HTTPS.';
const UPDATE_ERROR_MESSAGE = 'Could not check for updates right now.';

const DEFAULT_LOGGER: UpdaterLogger = {
  info: (msg: string): void => {
    console.info(msg);
  },
  warn: (msg: string): void => {
    console.warn(msg);
  },
};

function isSecureFeedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.hostname !== ''
    );
  } catch {
    return false;
  }
}

function readVersionString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractReleaseVersion(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === 'object' && first !== null && 'version' in first) {
    const fromInfo = readVersionString(first.version);
    if (fromInfo !== undefined) {
      return fromInfo;
    }
  }
  return readVersionString(args[2]);
}

function formatErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class AutoUpdateManager {
  private readonly isPackaged: boolean;
  private readonly currentVersion: string;
  private readonly feedUrl: string | undefined;
  private readonly backend: UpdaterBackend | undefined;
  private readonly onStatusChange: ((status: UpdateStatus) => void) | undefined;
  private readonly logger: UpdaterLogger;

  private initialized = false;
  private enabled = false;
  private status: UpdateStatus;

  constructor(options: AutoUpdateManagerOptions) {
    this.isPackaged = options.isPackaged;
    this.currentVersion = options.currentVersion;
    this.feedUrl = options.feedUrl;
    this.backend = options.backend;
    this.onStatusChange = options.onStatusChange;
    this.logger = options.logger ?? DEFAULT_LOGGER;
    this.status = {
      state: 'idle',
      currentVersion: this.currentVersion,
      message: 'Update checker has not been initialized.',
    };
  }

  initialize(): UpdateStatus {
    if (this.initialized) {
      return this.getStatus();
    }
    this.initialized = true;

    if (!this.isPackaged) {
      this.logger.info(`${LOG_PREFIX} ${DEV_DISABLED_MESSAGE}`);
      return this.setStatus({
        state: 'disabled',
        currentVersion: this.currentVersion,
        message: DEV_DISABLED_MESSAGE,
      });
    }

    const trimmedFeedUrl = this.feedUrl?.trim() ?? '';
    if (trimmedFeedUrl.length === 0 || this.backend === undefined) {
      this.logger.warn(`${LOG_PREFIX} ${UNCONFIGURED_MESSAGE}`);
      return this.setStatus({
        state: 'disabled',
        currentVersion: this.currentVersion,
        message: UNCONFIGURED_MESSAGE,
      });
    }

    if (!isSecureFeedUrl(trimmedFeedUrl)) {
      this.logger.warn(`${LOG_PREFIX} Auto-update feed URL must use https://; disabling updates.`);
      return this.setStatus({
        state: 'disabled',
        currentVersion: this.currentVersion,
        message: INSECURE_FEED_MESSAGE,
      });
    }

    const backend = this.backend;
    try {
      backend.setFeedURL({ url: trimmedFeedUrl });
      this.registerListeners(backend);
    } catch (err: unknown) {
      this.handleError(err);
      return this.getStatus();
    }
    this.enabled = true;
    this.logger.info(`${LOG_PREFIX} Auto-updates initialized for version ${this.currentVersion}.`);

    return this.setStatus({
      state: 'idle',
      currentVersion: this.currentVersion,
      message: 'Auto-updates are enabled.',
    });
  }

  checkForUpdates(): UpdateStatus {
    if (!this.enabled || this.backend === undefined) {
      return this.getStatus();
    }
    if (
      this.status.state === 'checking' ||
      this.status.state === 'available' ||
      this.status.state === 'downloaded'
    ) {
      return this.getStatus();
    }
    try {
      this.backend.checkForUpdates();
    } catch (err: unknown) {
      this.handleError(err);
    }
    return this.getStatus();
  }

  quitAndInstall(): boolean {
    if (this.status.state !== 'downloaded' || this.backend === undefined) {
      return false;
    }
    this.backend.quitAndInstall();
    return true;
  }

  getStatus(): UpdateStatus {
    return { ...this.status };
  }

  private registerListeners(backend: UpdaterBackend): void {
    backend.on('checking-for-update', () => {
      this.setStatus({
        state: 'checking',
        currentVersion: this.currentVersion,
        message: 'Checking for updates...',
      });
    });

    backend.on('update-available', (...args: unknown[]) => {
      const releaseVersion = extractReleaseVersion(args);
      this.setStatus({
        state: 'available',
        currentVersion: this.currentVersion,
        ...(releaseVersion !== undefined ? { releaseVersion } : {}),
        message:
          releaseVersion !== undefined
            ? `Version ${releaseVersion} is available.`
            : 'A new version is available.',
      });
    });

    backend.on('update-not-available', () => {
      this.setStatus({
        state: 'up-to-date',
        currentVersion: this.currentVersion,
        message: 'TalkTerm is up to date.',
      });
    });

    backend.on('update-downloaded', (...args: unknown[]) => {
      const releaseVersion = extractReleaseVersion(args);
      this.setStatus({
        state: 'downloaded',
        currentVersion: this.currentVersion,
        ...(releaseVersion !== undefined ? { releaseVersion } : {}),
        message:
          releaseVersion !== undefined
            ? `Version ${releaseVersion} is ready to install.`
            : 'An update is ready to install.',
      });
    });

    backend.on('error', (...args: unknown[]) => {
      this.handleError(args[0]);
    });
  }

  private handleError(err: unknown): void {
    this.logger.warn(`${LOG_PREFIX} Update check failed: ${formatErrorDetail(err)}`);
    this.setStatus({
      state: 'error',
      currentVersion: this.currentVersion,
      message: UPDATE_ERROR_MESSAGE,
    });
  }

  private setStatus(next: UpdateStatus): UpdateStatus {
    this.status = next;
    const snapshot = this.getStatus();
    this.onStatusChange?.(snapshot);
    return snapshot;
  }
}
