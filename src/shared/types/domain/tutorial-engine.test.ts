import { describe, expect, it, vi } from 'vitest';
import {
  createTutorialEngineState,
  getCurrentTutorialStep,
  getEffectiveExpectedInteraction,
  goToPreviousTutorialStep,
  isStepInteractionAccepted,
  setTutorialMicAvailable,
  shouldInvokeLiveAgent,
  skipTutorial,
  startTutorial,
  submitTutorialInteraction,
  type TutorialEngineState,
  type TutorialInteractionEvent,
  type TutorialStepDefinition,
} from './tutorial-engine';

function makeSteps(): readonly TutorialStepDefinition[] {
  return [
    {
      id: 'say-hello',
      index: 0,
      title: 'Say Hello',
      avatarPrompt: 'Say hello to get started.',
      expectedInteraction: 'voice',
      requiresGeneration: false,
      isSatisfied: (event: TutorialInteractionEvent): boolean =>
        event.mode === 'voice' && event.value.toLowerCase().includes('hello'),
    },
    {
      id: 'pick-card',
      index: 1,
      title: 'Pick an Option',
      avatarPrompt: 'Choose an action card below.',
      expectedInteraction: 'action-card',
      requiresGeneration: false,
      actionCards: [
        { label: 'A', title: 'Summarize', description: 'Summarize a short note.' },
        { label: 'B', title: 'Draft', description: 'Draft a quick reply.' },
      ],
      isSatisfied: (event: TutorialInteractionEvent): boolean =>
        event.mode === 'action-card' && (event.value === 'A' || event.value === 'B'),
    },
    {
      id: 'free-prompt',
      index: 2,
      title: 'Try Your Own',
      avatarPrompt: 'Ask me anything you like.',
      expectedInteraction: 'any-input',
      requiresGeneration: true,
      isSatisfied: (event: TutorialInteractionEvent): boolean => event.value.trim().length > 0,
    },
  ];
}

describe('tutorial-engine', () => {
  describe('createTutorialEngineState', () => {
    it('starts idle at step 0 with mic available by default', () => {
      const steps = makeSteps();
      const state = createTutorialEngineState(steps);

      expect(state.status).toBe('idle');
      expect(state.currentStepIndex).toBe(0);
      expect(state.micAvailable).toBe(true);
      expect(state.completedStepIndices).toEqual([]);
      expect(state.lastInteraction).toBeUndefined();
      expect(state.steps).toEqual(steps);
      expect(state.steps).not.toBe(steps);
    });

    it('respects explicit micAvailable option', () => {
      const state = createTutorialEngineState(makeSteps(), { micAvailable: false });

      expect(state.micAvailable).toBe(false);
    });

    it('defaults micAvailable to true when options object omits it', () => {
      const state = createTutorialEngineState(makeSteps(), {});

      expect(state.micAvailable).toBe(true);
    });

    it('starts completed when steps list is empty', () => {
      const state = createTutorialEngineState([]);

      expect(state.status).toBe('completed');
      expect(state.currentStepIndex).toBe(0);
      expect(state.steps).toEqual([]);
      expect(state.completedStepIndices).toEqual([]);
    });
  });

  describe('startTutorial', () => {
    it('transitions idle state to active at step index 0 without mutating input', () => {
      const initial = createTutorialEngineState(makeSteps());
      const started = startTutorial(initial);

      expect(started.status).toBe('active');
      expect(started.currentStepIndex).toBe(0);
      expect(initial.status).toBe('idle');
    });

    it('is a no-op when already active', () => {
      const active = startTutorial(createTutorialEngineState(makeSteps()));
      expect(startTutorial(active)).toBe(active);
    });

    it('is a no-op when completed', () => {
      const completed = createTutorialEngineState([]);
      expect(startTutorial(completed)).toBe(completed);
    });

    it('is a no-op when skipped', () => {
      const skipped = skipTutorial(createTutorialEngineState(makeSteps()));
      expect(startTutorial(skipped)).toBe(skipped);
    });

    it('is a no-op when idle with empty steps', () => {
      const emptyIdle: TutorialEngineState = {
        steps: [],
        currentStepIndex: 0,
        status: 'idle',
        micAvailable: true,
        completedStepIndices: [],
      };
      expect(startTutorial(emptyIdle)).toBe(emptyIdle);
    });
  });

  describe('getCurrentTutorialStep', () => {
    it('returns null when idle, skipped, or completed', () => {
      const idle = createTutorialEngineState(makeSteps());
      expect(getCurrentTutorialStep(idle)).toBeNull();
      expect(getCurrentTutorialStep(skipTutorial(idle))).toBeNull();
      expect(getCurrentTutorialStep(createTutorialEngineState([]))).toBeNull();
    });

    it('returns the active step definition', () => {
      const steps = makeSteps();
      const active = startTutorial(createTutorialEngineState(steps));

      expect(getCurrentTutorialStep(active)).toEqual(steps[0]);
    });

    it('returns null when currentStepIndex is out of bounds', () => {
      const outOfBounds: TutorialEngineState = {
        ...startTutorial(createTutorialEngineState(makeSteps())),
        currentStepIndex: 99,
      };
      expect(getCurrentTutorialStep(outOfBounds)).toBeNull();
    });
  });

  describe('getEffectiveExpectedInteraction', () => {
    it('keeps voice when mic is available', () => {
      const [voiceStep] = makeSteps();
      expect(voiceStep).toBeDefined();
      if (voiceStep === undefined) return;

      expect(getEffectiveExpectedInteraction(voiceStep, true)).toBe('voice');
    });

    it('falls back from voice to text when mic is unavailable', () => {
      const [voiceStep] = makeSteps();
      expect(voiceStep).toBeDefined();
      if (voiceStep === undefined) return;

      expect(getEffectiveExpectedInteraction(voiceStep, false)).toBe('text');
    });

    it('keeps action-card and any-input unchanged regardless of mic availability', () => {
      const [, cardStep, anyStep] = makeSteps();
      expect(cardStep).toBeDefined();
      expect(anyStep).toBeDefined();
      if (cardStep === undefined || anyStep === undefined) return;

      expect(getEffectiveExpectedInteraction(cardStep, false)).toBe('action-card');
      expect(getEffectiveExpectedInteraction(anyStep, false)).toBe('any-input');
    });

    it('keeps text unchanged when mic is unavailable', () => {
      const textStep: TutorialStepDefinition = {
        id: 'type-note',
        index: 0,
        title: 'Type a Note',
        avatarPrompt: 'Type something short.',
        expectedInteraction: 'text',
        requiresGeneration: false,
        isSatisfied: (event) => event.value.trim().length > 0,
      };

      expect(getEffectiveExpectedInteraction(textStep, false)).toBe('text');
      expect(getEffectiveExpectedInteraction(textStep, true)).toBe('text');
    });
  });

  describe('shouldInvokeLiveAgent', () => {
    it('returns false for scripted steps and true for generation steps', () => {
      const [voiceStep, cardStep, anyStep] = makeSteps();
      expect(voiceStep).toBeDefined();
      expect(cardStep).toBeDefined();
      expect(anyStep).toBeDefined();
      if (voiceStep === undefined || cardStep === undefined || anyStep === undefined) return;

      expect(shouldInvokeLiveAgent(voiceStep)).toBe(false);
      expect(shouldInvokeLiveAgent(cardStep)).toBe(false);
      expect(shouldInvokeLiveAgent(anyStep)).toBe(true);
    });
  });

  describe('isStepInteractionAccepted', () => {
    it('rejects empty or whitespace-only values', () => {
      const [voiceStep, , anyStep] = makeSteps();
      expect(voiceStep).toBeDefined();
      expect(anyStep).toBeDefined();
      if (voiceStep === undefined || anyStep === undefined) return;

      expect(isStepInteractionAccepted(voiceStep, { mode: 'voice', value: '' }, true)).toBe(false);
      expect(isStepInteractionAccepted(voiceStep, { mode: 'voice', value: '   ' }, true)).toBe(
        false,
      );
      expect(isStepInteractionAccepted(anyStep, { mode: 'text', value: '\t\n ' }, true)).toBe(
        false,
      );
    });

    it('rejects wrong interaction mode and delegates matching mode to isSatisfied', () => {
      const isSatisfied = vi.fn(
        (event: TutorialInteractionEvent): boolean =>
          event.mode === 'voice' && event.value.includes('hello'),
      );
      const voiceStep: TutorialStepDefinition = {
        id: 'voice-check',
        index: 0,
        title: 'Voice',
        avatarPrompt: 'Speak.',
        expectedInteraction: 'voice',
        requiresGeneration: false,
        isSatisfied,
      };

      expect(isStepInteractionAccepted(voiceStep, { mode: 'text', value: 'hello' }, true)).toBe(
        false,
      );
      expect(
        isStepInteractionAccepted(voiceStep, { mode: 'action-card', value: 'hello' }, true),
      ).toBe(false);
      expect(isSatisfied).not.toHaveBeenCalled();

      expect(isStepInteractionAccepted(voiceStep, { mode: 'voice', value: 'nope' }, true)).toBe(
        false,
      );
      expect(isStepInteractionAccepted(voiceStep, { mode: 'voice', value: 'hello' }, true)).toBe(
        true,
      );
      expect(isSatisfied).toHaveBeenCalledTimes(2);
    });

    it('accepts non-empty text fallback for voice steps when mic is unavailable even if isSatisfied requires voice', () => {
      const isSatisfied = vi.fn(
        (event: TutorialInteractionEvent): boolean =>
          event.mode === 'voice' && event.value === 'hello',
      );
      const voiceStep: TutorialStepDefinition = {
        id: 'voice-only',
        index: 0,
        title: 'Voice Only',
        avatarPrompt: 'Say hello.',
        expectedInteraction: 'voice',
        requiresGeneration: false,
        isSatisfied,
      };

      expect(isStepInteractionAccepted(voiceStep, { mode: 'text', value: 'hi there' }, false)).toBe(
        true,
      );
      expect(isSatisfied).not.toHaveBeenCalled();
      expect(isStepInteractionAccepted(voiceStep, { mode: 'text', value: '   ' }, false)).toBe(
        false,
      );
      expect(isStepInteractionAccepted(voiceStep, { mode: 'voice', value: 'hello' }, false)).toBe(
        false,
      );
      expect(
        isStepInteractionAccepted(voiceStep, { mode: 'action-card', value: 'hello' }, false),
      ).toBe(false);
    });

    it('accepts any non-empty mode for any-input steps when isSatisfied agrees', () => {
      const [, , anyStep] = makeSteps();
      expect(anyStep).toBeDefined();
      if (anyStep === undefined) return;

      expect(isStepInteractionAccepted(anyStep, { mode: 'voice', value: 'hi' }, true)).toBe(true);
      expect(isStepInteractionAccepted(anyStep, { mode: 'text', value: 'hi' }, false)).toBe(true);
      expect(
        isStepInteractionAccepted(anyStep, { mode: 'action-card', value: 'choice' }, false),
      ).toBe(true);
    });

    it('respects isSatisfied returning false on non-voice steps even when mic is unavailable', () => {
      const textStep: TutorialStepDefinition = {
        id: 'strict-text',
        index: 0,
        title: 'Strict Text',
        avatarPrompt: 'Type yes.',
        expectedInteraction: 'text',
        requiresGeneration: false,
        isSatisfied: (event) => event.value === 'yes',
      };

      expect(isStepInteractionAccepted(textStep, { mode: 'text', value: 'no' }, false)).toBe(false);
      expect(isStepInteractionAccepted(textStep, { mode: 'text', value: 'yes' }, false)).toBe(true);
    });
  });

  describe('submitTutorialInteraction', () => {
    it('blocks submission when engine is not active', () => {
      const idle = createTutorialEngineState(makeSteps());
      const result = submitTutorialInteraction(idle, { mode: 'voice', value: 'hello' });

      expect(result.advanced).toBe(false);
      expect(result.completedStepIndex).toBeNull();
      expect(result.state).toBe(idle);
    });

    it('blocks progression when interaction is not accepted', () => {
      const active = startTutorial(createTutorialEngineState(makeSteps()));
      const result = submitTutorialInteraction(active, { mode: 'voice', value: 'goodbye' });

      expect(result.advanced).toBe(false);
      expect(result.completedStepIndex).toBeNull();
      expect(result.state).toBe(active);
    });

    it('advances through all steps and marks completed after last step without mutating previous states', () => {
      const initial = startTutorial(createTutorialEngineState(makeSteps()));

      const step0 = submitTutorialInteraction(initial, { mode: 'voice', value: 'hello world' });
      expect(step0.advanced).toBe(true);
      expect(step0.completedStepIndex).toBe(0);
      expect(step0.state.status).toBe('active');
      expect(step0.state.currentStepIndex).toBe(1);
      expect(step0.state.completedStepIndices).toEqual([0]);
      expect(step0.state.lastInteraction).toEqual({ mode: 'voice', value: 'hello world' });
      expect(initial.currentStepIndex).toBe(0);
      expect(initial.completedStepIndices).toEqual([]);

      const step1 = submitTutorialInteraction(step0.state, { mode: 'action-card', value: 'A' });
      expect(step1.advanced).toBe(true);
      expect(step1.completedStepIndex).toBe(1);
      expect(step1.state.status).toBe('active');
      expect(step1.state.currentStepIndex).toBe(2);
      expect(step1.state.completedStepIndices).toEqual([0, 1]);

      const step2 = submitTutorialInteraction(step1.state, { mode: 'text', value: 'my question' });
      expect(step2.advanced).toBe(true);
      expect(step2.completedStepIndex).toBe(2);
      expect(step2.state.status).toBe('completed');
      expect(step2.state.currentStepIndex).toBe(2);
      expect(step2.state.completedStepIndices).toEqual([0, 1, 2]);
      expect(step2.state.lastInteraction).toEqual({ mode: 'text', value: 'my question' });

      const afterDone = submitTutorialInteraction(step2.state, { mode: 'text', value: 'extra' });
      expect(afterDone.advanced).toBe(false);
      expect(afterDone.completedStepIndex).toBeNull();
      expect(afterDone.state).toBe(step2.state);
    });

    it('advances voice step via text fallback when mic is unavailable', () => {
      const active = startTutorial(createTutorialEngineState(makeSteps(), { micAvailable: false }));
      const result = submitTutorialInteraction(active, { mode: 'text', value: 'typed reply' });

      expect(result.advanced).toBe(true);
      expect(result.completedStepIndex).toBe(0);
      expect(result.state.currentStepIndex).toBe(1);
      expect(result.state.lastInteraction).toEqual({ mode: 'text', value: 'typed reply' });
    });

    it('does not duplicate completedStepIndices when re-submitting a revisited step', () => {
      const active = startTutorial(createTutorialEngineState(makeSteps()));
      const step0 = submitTutorialInteraction(active, { mode: 'voice', value: 'hello' });
      const back = goToPreviousTutorialStep(step0.state);
      const resubmitted = submitTutorialInteraction(back, { mode: 'voice', value: 'hello again' });

      expect(resubmitted.advanced).toBe(true);
      expect(resubmitted.completedStepIndex).toBe(0);
      expect(resubmitted.state.completedStepIndices).toEqual([0]);
      expect(resubmitted.state.currentStepIndex).toBe(1);
    });
  });

  describe('goToPreviousTutorialStep', () => {
    it('decrements currentStepIndex when active and above 0', () => {
      const active = startTutorial(createTutorialEngineState(makeSteps()));
      const step1 = submitTutorialInteraction(active, { mode: 'voice', value: 'hello' }).state;
      const back = goToPreviousTutorialStep(step1);

      expect(back.currentStepIndex).toBe(0);
      expect(back.status).toBe('active');
      expect(step1.currentStepIndex).toBe(1);
    });

    it('clamps at 0 and returns same reference when already at step 0', () => {
      const active = startTutorial(createTutorialEngineState(makeSteps()));
      expect(goToPreviousTutorialStep(active)).toBe(active);
    });

    it('is a no-op when not active even if currentStepIndex is above 0', () => {
      const idle = createTutorialEngineState(makeSteps());
      const active = startTutorial(idle);
      const onStep1 = submitTutorialInteraction(active, { mode: 'voice', value: 'hello' }).state;
      const skipped = skipTutorial(onStep1);
      const completed: TutorialEngineState = { ...onStep1, status: 'completed' };

      expect(goToPreviousTutorialStep(idle)).toBe(idle);
      expect(goToPreviousTutorialStep(skipped)).toBe(skipped);
      expect(goToPreviousTutorialStep(completed)).toBe(completed);
    });
  });

  describe('skipTutorial', () => {
    it('skips from idle or active', () => {
      const idle = createTutorialEngineState(makeSteps());
      expect(skipTutorial(idle).status).toBe('skipped');
      expect(idle.status).toBe('idle');

      const active = startTutorial(idle);
      expect(skipTutorial(active).status).toBe('skipped');
      expect(active.status).toBe('active');
    });

    it('is a no-op when already completed or skipped', () => {
      const completed = createTutorialEngineState([]);
      const skipped = skipTutorial(createTutorialEngineState(makeSteps()));

      expect(skipTutorial(completed)).toBe(completed);
      expect(skipTutorial(skipped)).toBe(skipped);
    });
  });

  describe('setTutorialMicAvailable', () => {
    it('updates micAvailable without mutating prior state', () => {
      const initial = createTutorialEngineState(makeSteps(), { micAvailable: true });
      const muted = setTutorialMicAvailable(initial, false);

      expect(muted.micAvailable).toBe(false);
      expect(initial.micAvailable).toBe(true);
    });

    it('returns same reference when micAvailable is unchanged', () => {
      const initial = createTutorialEngineState(makeSteps(), { micAvailable: true });
      expect(setTutorialMicAvailable(initial, true)).toBe(initial);
    });
  });
});
