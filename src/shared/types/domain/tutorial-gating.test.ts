import { describe, expect, it } from 'vitest';
import {
  TUTORIAL_CONFIG_KEYS,
  createDefaultTutorialPersistenceState,
  evaluateTutorialGate,
  markTutorialSeen,
  resolveAutoLaunchFlag,
  startTutorialReplay,
  type TutorialGateInput,
  type TutorialGateResult,
  type TutorialPersistenceState,
} from './tutorial-gating';

describe('TUTORIAL_CONFIG_KEYS', () => {
  it('defines canonical persistence keys for seen and auto-launch flags', () => {
    expect(TUTORIAL_CONFIG_KEYS).toEqual({
      SEEN: 'tutorialSeen',
      AUTO_LAUNCH: 'tutorialAutoLaunchEnabled',
    });
  });
});

describe('evaluateTutorialGate', () => {
  const cases: ReadonlyArray<{
    readonly input: TutorialGateInput;
    readonly expected: TutorialGateResult;
  }> = [
    {
      input: { profileExists: false, tutorialSeen: false, autoLaunchEnabled: true },
      expected: { shouldAutoLaunch: true, initialSessionKind: 'tutorial', canReplay: true },
    },
    {
      input: { profileExists: false, tutorialSeen: false, autoLaunchEnabled: false },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
    {
      input: { profileExists: false, tutorialSeen: true, autoLaunchEnabled: true },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
    {
      input: { profileExists: false, tutorialSeen: true, autoLaunchEnabled: false },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
    {
      input: { profileExists: true, tutorialSeen: false, autoLaunchEnabled: true },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
    {
      input: { profileExists: true, tutorialSeen: false, autoLaunchEnabled: false },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
    {
      input: { profileExists: true, tutorialSeen: true, autoLaunchEnabled: true },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
    {
      input: { profileExists: true, tutorialSeen: true, autoLaunchEnabled: false },
      expected: { shouldAutoLaunch: false, initialSessionKind: 'standard', canReplay: true },
    },
  ];

  it.each(cases)(
    'evaluates profileExists=$input.profileExists, tutorialSeen=$input.tutorialSeen, autoLaunchEnabled=$input.autoLaunchEnabled',
    ({ input, expected }) => {
      expect(evaluateTutorialGate(input)).toEqual(expected);
    },
  );
});

describe('createDefaultTutorialPersistenceState', () => {
  it('defaults to unseen with auto-launch enabled', () => {
    expect(createDefaultTutorialPersistenceState()).toEqual({
      tutorialSeen: false,
      autoLaunchEnabled: true,
    });
  });
});

describe('markTutorialSeen', () => {
  const cases: ReadonlyArray<{
    readonly input: TutorialPersistenceState;
    readonly expected: TutorialPersistenceState;
  }> = [
    {
      input: { tutorialSeen: false, autoLaunchEnabled: true },
      expected: { tutorialSeen: true, autoLaunchEnabled: true },
    },
    {
      input: { tutorialSeen: false, autoLaunchEnabled: false },
      expected: { tutorialSeen: true, autoLaunchEnabled: false },
    },
    {
      input: { tutorialSeen: true, autoLaunchEnabled: true },
      expected: { tutorialSeen: true, autoLaunchEnabled: true },
    },
    {
      input: { tutorialSeen: true, autoLaunchEnabled: false },
      expected: { tutorialSeen: true, autoLaunchEnabled: false },
    },
  ];

  it.each(cases)(
    'marks tutorialSeen=true while preserving autoLaunchEnabled=$input.autoLaunchEnabled (was seen=$input.tutorialSeen)',
    ({ input, expected }) => {
      const snapshot: TutorialPersistenceState = { ...input };
      const next = markTutorialSeen(input);

      expect(next).toEqual(expected);
      expect(input).toEqual(snapshot);
    },
  );
});

describe('startTutorialReplay', () => {
  const states: ReadonlyArray<TutorialPersistenceState> = [
    { tutorialSeen: false, autoLaunchEnabled: true },
    { tutorialSeen: false, autoLaunchEnabled: false },
    { tutorialSeen: true, autoLaunchEnabled: true },
    { tutorialSeen: true, autoLaunchEnabled: false },
  ];

  it.each(states)(
    'returns a tutorial session without altering seen=$tutorialSeen or autoLaunchEnabled=$autoLaunchEnabled',
    (state) => {
      const snapshot: TutorialPersistenceState = { ...state };
      const replay = startTutorialReplay(state);

      expect(replay).toEqual({
        sessionKind: 'tutorial',
        state: snapshot,
      });
      expect(state).toEqual(snapshot);
    },
  );
});

describe('resolveAutoLaunchFlag', () => {
  it('returns false only when explicitly set to false', () => {
    expect(resolveAutoLaunchFlag(false)).toBe(false);
  });

  it.each<unknown>([undefined, null, true, 0, 1, '', 'false', {}])(
    'defaults to true for raw value %p',
    (raw) => {
      expect(resolveAutoLaunchFlag(raw)).toBe(true);
    },
  );
});
