export type SessionKind = 'standard' | 'tutorial';

export const TUTORIAL_CONFIG_KEYS = {
  SEEN: 'tutorialSeen',
  AUTO_LAUNCH: 'tutorialAutoLaunchEnabled',
} as const;

export interface TutorialGateInput {
  readonly profileExists: boolean;
  readonly tutorialSeen: boolean;
  readonly autoLaunchEnabled: boolean;
}

export interface TutorialGateResult {
  readonly shouldAutoLaunch: boolean;
  readonly initialSessionKind: SessionKind;
  readonly canReplay: true;
}

export interface TutorialPersistenceState {
  readonly tutorialSeen: boolean;
  readonly autoLaunchEnabled: boolean;
}

export function evaluateTutorialGate(input: TutorialGateInput): TutorialGateResult {
  const shouldAutoLaunch = !input.profileExists && !input.tutorialSeen && input.autoLaunchEnabled;
  return {
    shouldAutoLaunch,
    initialSessionKind: shouldAutoLaunch ? 'tutorial' : 'standard',
    canReplay: true,
  };
}

export function createDefaultTutorialPersistenceState(): TutorialPersistenceState {
  return {
    tutorialSeen: false,
    autoLaunchEnabled: true,
  };
}

export function markTutorialSeen(state: TutorialPersistenceState): TutorialPersistenceState {
  return {
    ...state,
    tutorialSeen: true,
  };
}

export function startTutorialReplay(state: TutorialPersistenceState): {
  readonly sessionKind: 'tutorial';
  readonly state: TutorialPersistenceState;
} {
  return {
    sessionKind: 'tutorial',
    state: { ...state },
  };
}

export function resolveAutoLaunchFlag(raw: unknown): boolean {
  return raw !== false;
}
