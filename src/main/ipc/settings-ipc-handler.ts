import fs from 'node:fs';
import os from 'node:os';
import { MVP_PERSONAS } from '../../shared/types/domain/avatar-persona';
import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import { TUTORIAL_CONFIG_KEYS } from '../../shared/types/domain/tutorial-gating';
import {
  TUTORIAL_COST_CAP_ITEMS,
  type TutorialArtifact,
} from '../../shared/types/domain/tutorial-steps';
import type {
  OnboardingCohort,
  TutorialTelemetryEvent,
  TutorialTelemetryEventName,
} from '../../shared/types/domain/tutorial-telemetry';
import type { WorkspaceTrustAssessment } from '../../shared/types/domain/workspace-trust';
import type { KeyManager } from '../security/safe-storage-key-manager';
import type { WorkspaceTrustScanner } from '../security/workspace-trust-scanner';
import type { ConfigStore } from '../storage/electron-config-store';
import type { IPCMain, IPCRegistrar } from './ipc-registrar';
import { validateString } from './validate-string';

const TUTORIAL_ARTIFACT_KEY = 'tutorialArtifact';
const TUTORIAL_TELEMETRY_EVENTS_KEY = 'tutorialTelemetryEvents';
const FIRST_LAUNCH_AT_KEY = 'firstLaunchAt';

const READABLE_SETTINGS_KEYS = new Set<string>([
  'workspacePath',
  TUTORIAL_CONFIG_KEYS.SEEN,
  TUTORIAL_CONFIG_KEYS.AUTO_LAUNCH,
  TUTORIAL_ARTIFACT_KEY,
  TUTORIAL_TELEMETRY_EVENTS_KEY,
  FIRST_LAUNCH_AT_KEY,
]);

const UNSAFE_OBJECT_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const ARTIFACT_ALLOWED_KEYS = new Set<string>(['title', 'items', 'createdAt']);
const TELEMETRY_EVENT_ALLOWED_KEYS = new Set<string>([
  'eventName',
  'userId',
  'timestamp',
  'firstLaunchAt',
  'cohort',
  'stepIndex',
]);

const VALID_TELEMETRY_EVENT_NAMES: Readonly<Record<TutorialTelemetryEventName, true>> = {
  tutorial_started: true,
  step_completed: true,
  tutorial_skipped: true,
  tutorial_completed: true,
  first_artifact_created: true,
  greeting_reached: true,
  first_real_workflow_started: true,
};

const VALID_ONBOARDING_COHORTS: Readonly<Record<OnboardingCohort, true>> = {
  'pre-onboarding-baseline': true,
  'guided-onboarding': true,
};

const MAX_ISO_DATE_LENGTH = 64;
const MAX_ARTIFACT_TITLE_LENGTH = 200;
const MAX_ARTIFACT_ITEM_LENGTH = 500;
const MAX_TELEMETRY_EVENTS = 500;
const MAX_TELEMETRY_STRING_LENGTH = 128;
const MAX_TELEMETRY_STEP_INDEX = 99;
const MAX_PROFILE_ROLE_LENGTH = 100;

const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function validateBoundedString(value: unknown, fieldName: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(
      `${fieldName} must be a non-empty string of at most ${String(maxLength)} characters`,
    );
  }
  return value;
}

function validateIsoDateString(value: unknown, fieldName: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ISO_DATE_LENGTH ||
    !ISO_DATE_PATTERN.test(value)
  ) {
    throw new Error(
      `${fieldName} must be a valid ISO date string of at most ${String(MAX_ISO_DATE_LENGTH)} characters`,
    );
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `${fieldName} must be a valid ISO date string of at most ${String(MAX_ISO_DATE_LENGTH)} characters`,
    );
  }
  return value;
}

function assertPlainObjectWithAllowedKeys(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  fieldName: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${fieldName} must be a plain object`);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${fieldName} must be a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${fieldName} must be a plain object`);
  }
  for (const prop of Object.getOwnPropertyNames(value)) {
    if (UNSAFE_OBJECT_KEYS.has(prop)) {
      throw new Error(`${fieldName} contains forbidden property "${prop}"`);
    }
    if (!allowedKeys.has(prop)) {
      throw new Error(`${fieldName} contains unexpected property "${prop}"`);
    }
  }
  return value as Record<string, unknown>;
}

function validateTutorialArtifact(value: unknown): TutorialArtifact {
  const obj = assertPlainObjectWithAllowedKeys(value, ARTIFACT_ALLOWED_KEYS, 'tutorialArtifact');
  const title = validateBoundedString(
    obj['title'],
    'tutorialArtifact.title',
    MAX_ARTIFACT_TITLE_LENGTH,
  );
  const createdAt = validateIsoDateString(obj['createdAt'], 'tutorialArtifact.createdAt');
  const rawItems = obj['items'];
  if (!Array.isArray(rawItems) || rawItems.length !== TUTORIAL_COST_CAP_ITEMS) {
    throw new Error(
      `tutorialArtifact.items must be an array of ${String(TUTORIAL_COST_CAP_ITEMS)} strings`,
    );
  }
  const first = validateBoundedString(
    rawItems[0],
    'tutorialArtifact.items[0]',
    MAX_ARTIFACT_ITEM_LENGTH,
  );
  const second = validateBoundedString(
    rawItems[1],
    'tutorialArtifact.items[1]',
    MAX_ARTIFACT_ITEM_LENGTH,
  );
  const third = validateBoundedString(
    rawItems[2],
    'tutorialArtifact.items[2]',
    MAX_ARTIFACT_ITEM_LENGTH,
  );
  return {
    title,
    items: [first, second, third],
    createdAt,
  };
}

function validateTutorialTelemetryEvent(value: unknown, index: number): TutorialTelemetryEvent {
  const fieldName = `tutorialTelemetryEvents[${String(index)}]`;
  const obj = assertPlainObjectWithAllowedKeys(value, TELEMETRY_EVENT_ALLOWED_KEYS, fieldName);

  const rawEventName = obj['eventName'];
  if (
    typeof rawEventName !== 'string' ||
    !Object.hasOwn(VALID_TELEMETRY_EVENT_NAMES, rawEventName)
  ) {
    throw new Error(`${fieldName}.eventName is invalid`);
  }

  const rawCohort = obj['cohort'];
  if (typeof rawCohort !== 'string' || !Object.hasOwn(VALID_ONBOARDING_COHORTS, rawCohort)) {
    throw new Error(`${fieldName}.cohort is invalid`);
  }

  const userId = validateBoundedString(
    obj['userId'],
    `${fieldName}.userId`,
    MAX_TELEMETRY_STRING_LENGTH,
  );
  const timestamp = validateIsoDateString(obj['timestamp'], `${fieldName}.timestamp`);
  const firstLaunchAt = validateIsoDateString(obj['firstLaunchAt'], `${fieldName}.firstLaunchAt`);

  const rawStepIndex = obj['stepIndex'];
  if (rawStepIndex !== undefined) {
    if (
      typeof rawStepIndex !== 'number' ||
      !Number.isInteger(rawStepIndex) ||
      rawStepIndex < 0 ||
      rawStepIndex > MAX_TELEMETRY_STEP_INDEX
    ) {
      throw new Error(
        `${fieldName}.stepIndex must be an integer between 0 and ${String(MAX_TELEMETRY_STEP_INDEX)}`,
      );
    }
    return {
      eventName: rawEventName as TutorialTelemetryEventName,
      userId,
      timestamp,
      firstLaunchAt,
      cohort: rawCohort as OnboardingCohort,
      stepIndex: rawStepIndex,
    };
  }

  return {
    eventName: rawEventName as TutorialTelemetryEventName,
    userId,
    timestamp,
    firstLaunchAt,
    cohort: rawCohort as OnboardingCohort,
  };
}

function validateTutorialTelemetryEvents(value: unknown): TutorialTelemetryEvent[] {
  if (!Array.isArray(value)) {
    throw new Error('tutorialTelemetryEvents must be an array');
  }
  if (value.length > MAX_TELEMETRY_EVENTS) {
    throw new Error(
      `tutorialTelemetryEvents must contain at most ${String(MAX_TELEMETRY_EVENTS)} events`,
    );
  }
  const validated: TutorialTelemetryEvent[] = [];
  for (let i = 0; i < value.length; i += 1) {
    validated.push(validateTutorialTelemetryEvent(value[i], i));
  }
  return validated;
}

function validateSettingValue(key: string, value: unknown): unknown {
  switch (key) {
    case TUTORIAL_CONFIG_KEYS.SEEN:
    case TUTORIAL_CONFIG_KEYS.AUTO_LAUNCH:
      if (typeof value !== 'boolean') {
        throw new Error(`${key} must be a boolean`);
      }
      return value;
    case FIRST_LAUNCH_AT_KEY:
      return validateIsoDateString(value, FIRST_LAUNCH_AT_KEY);
    case TUTORIAL_ARTIFACT_KEY:
      return validateTutorialArtifact(value);
    case TUTORIAL_TELEMETRY_EVENTS_KEY:
      return validateTutorialTelemetryEvents(value);
    default:
      throw new Error('Settings key is not allowed');
  }
}

export type ApiKeyVerifier = (
  key: string,
) => Promise<{ valid: boolean; message?: string }> | { valid: boolean; message?: string };

export class SettingsIPCHandler implements IPCRegistrar {
  constructor(
    private readonly keyManager: KeyManager,
    private readonly configStore: ConfigStore,
    private readonly browseDirectory: () => Promise<string | null> = () => Promise.resolve(null),
    private readonly verifyApiKey?: ApiKeyVerifier,
    private readonly openFilesDialog: () => Promise<string[]> = () => Promise.resolve([]),
    private readonly workspaceTrustScanner?: Pick<
      WorkspaceTrustScanner,
      'assess' | 'recordDecision'
    >,
    private readonly onWorkspaceTrustChanged?: (
      workspacePath: string,
      assessment: WorkspaceTrustAssessment,
    ) => void,
  ) {}

  register(ipcMain: IPCMain): void {
    ipcMain.handle(IPC_CHANNELS.SETTINGS_VALIDATE_KEY, (_event: unknown, key: unknown) => {
      const validKey = validateString(key, 'API key');
      if (validKey.startsWith('sk-ant-oat')) {
        return {
          valid: false,
          message:
            'This looks like a Claude subscription token — use the "Claude Pro/Max" option instead.',
        };
      }
      if (validKey.startsWith('sk-ant-api')) {
        if (this.verifyApiKey !== undefined) {
          return this.verifyApiKey(validKey);
        }
        return { valid: true };
      }
      return {
        valid: false,
        message: "That key didn't work — API keys start with sk-ant-api03-",
      };
    });

    ipcMain.handle(IPC_CHANNELS.SETTINGS_GET_KEY_STATE, () => {
      if (!this.keyManager.hasKey()) return 'none';
      return 'valid'; // Real validation would check against Anthropic API
    });

    ipcMain.handle(IPC_CHANNELS.SETTINGS_STORE_KEY, (_event: unknown, key: unknown) => {
      const validKey = validateString(key, 'API key');
      if (validKey === 'ENV_KEY') {
        this.keyManager.deleteKey();
        return;
      }
      this.keyManager.storeKey(validKey);
    });

    ipcMain.handle(IPC_CHANNELS.SETTINGS_SET_AUTH_MODE, (_event: unknown, mode: unknown) => {
      if (mode !== 'api-key' && mode !== 'claude-subscription') {
        throw new Error('Auth mode must be either "api-key" or "claude-subscription"');
      }
      this.configStore.set('authMode', mode);
    });

    ipcMain.handle(IPC_CHANNELS.SETTINGS_GET_AUTH_MODE, () => {
      return this.configStore.get('authMode') ?? 'api-key';
    });

    ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, (_event: unknown, key: unknown) => {
      const validKey = validateString(key, 'Settings key');
      if (!READABLE_SETTINGS_KEYS.has(validKey)) {
        throw new Error('Settings key is not allowed');
      }
      return this.configStore.get(validKey);
    });

    ipcMain.handle(IPC_CHANNELS.SETTINGS_SET, (_event: unknown, key: unknown, value: unknown) => {
      const validKey = validateString(key, 'Settings key');
      const validatedValue = validateSettingValue(validKey, value);
      this.configStore.set(validKey, validatedValue);
    });

    ipcMain.handle(IPC_CHANNELS.PROFILE_GET, () => {
      return this.configStore.get('userProfile') ?? null;
    });

    ipcMain.handle(IPC_CHANNELS.PROFILE_SET, (_event: unknown, name: unknown, role?: unknown) => {
      const validName = validateString(name, 'Profile name');
      if (typeof role === 'string' && role.length > MAX_PROFILE_ROLE_LENGTH) {
        throw new Error(
          `Profile role must be at most ${String(MAX_PROFILE_ROLE_LENGTH)} characters`,
        );
      }
      const now = new Date().toISOString();
      const existing = this.configStore.get('userProfile') as
        | {
            name: string;
            avatarPersonaId: string | null;
            role?: string;
            createdAt: string;
            updatedAt: string;
          }
        | undefined;
      const normalizedRole =
        typeof role === 'string' && role.trim() !== '' ? role.trim() : existing?.role;
      this.configStore.set('userProfile', {
        name: validName,
        avatarPersonaId: existing?.avatarPersonaId ?? null,
        ...(normalizedRole !== undefined ? { role: normalizedRole } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
    });

    ipcMain.handle(IPC_CHANNELS.AVATAR_GET_ROSTER, () => {
      return MVP_PERSONAS;
    });

    ipcMain.handle(IPC_CHANNELS.AVATAR_SELECT, (_event: unknown, personaId: unknown) => {
      const validPersonaId = validateString(personaId, 'Avatar persona ID');
      const profile = this.configStore.get('userProfile') as
        | { name: string; avatarPersonaId: string | null; createdAt: string; updatedAt: string }
        | undefined;
      if (profile === undefined) {
        throw new Error('User profile not found');
      }
      this.configStore.set('userProfile', {
        ...profile,
        avatarPersonaId: validPersonaId,
        updatedAt: new Date().toISOString(),
      });
    });

    ipcMain.handle(IPC_CHANNELS.WORKSPACE_BROWSE, async () => {
      return this.browseDirectory();
    });

    ipcMain.handle(IPC_CHANNELS.WORKSPACE_SET, (_event: unknown, workspacePath: unknown) => {
      if (typeof workspacePath !== 'string') {
        throw new Error('Workspace path must be a non-empty string');
      }
      const trimmedPath = workspacePath.trim();
      const validPath = trimmedPath !== '' ? trimmedPath : os.tmpdir();
      let stat: fs.Stats;
      try {
        stat = fs.statSync(validPath); // NOSONAR(tssecurity:S2083) -- intentional directory existence check for user-chosen local workspace
      } catch {
        throw new Error('Workspace directory does not exist or is not accessible');
      }
      if (!stat.isDirectory()) {
        throw new Error('Workspace path must be an existing directory');
      }
      this.configStore.set('workspacePath', validPath);
      return validPath;
    });

    ipcMain.handle(IPC_CHANNELS.FILE_UPLOAD_DIALOG, async () => {
      return this.openFilesDialog();
    });

    const trustScanner = this.workspaceTrustScanner;
    if (trustScanner !== undefined) {
      ipcMain.handle(
        IPC_CHANNELS.WORKSPACE_ASSESS_TRUST,
        (_event: unknown, workspacePath: unknown) => {
          const validPath = validateString(workspacePath, 'Workspace path');
          return trustScanner.assess(validPath);
        },
      );

      ipcMain.handle(
        IPC_CHANNELS.WORKSPACE_SET_TRUST,
        (
          _event: unknown,
          workspacePath: unknown,
          decision: unknown,
          sessionId?: unknown,
          expectedSnapshotSha256?: unknown,
        ) => {
          const validPath = validateString(workspacePath, 'Workspace path');
          if (decision !== 'ignore' && decision !== 'trust') {
            throw new Error('Trust decision must be either "ignore" or "trust"');
          }
          const validSessionId =
            sessionId !== undefined ? validateString(sessionId, 'Session ID') : undefined;
          if (decision === 'trust') {
            const validSnapshot = validateString(expectedSnapshotSha256, 'Assessment snapshot');
            const trustedAssessment = trustScanner.recordDecision(
              validPath,
              'trust',
              validSessionId ?? 'workspace-trust',
              validSnapshot,
            );
            // A refused Trust commits nothing, so it must not tear down existing sessions.
            if (trustedAssessment.decision === 'trust') {
              this.onWorkspaceTrustChanged?.(validPath, trustedAssessment);
            }
            return trustedAssessment;
          }
          if (expectedSnapshotSha256 !== undefined) {
            validateString(expectedSnapshotSha256, 'Assessment snapshot');
          }
          const ignoredAssessment =
            validSessionId !== undefined
              ? trustScanner.recordDecision(validPath, 'ignore', validSessionId)
              : trustScanner.recordDecision(validPath, 'ignore');
          this.onWorkspaceTrustChanged?.(validPath, ignoredAssessment);
          return ignoredAssessment;
        },
      );
    }
  }
}
