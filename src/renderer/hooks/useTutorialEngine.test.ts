// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { StrictMode, createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type {
  TutorialExpectedInteraction,
  TutorialStepDefinition,
} from '../../shared/types/domain/tutorial-engine';
import { useTutorialEngine } from './useTutorialEngine';

function makeSteps(): readonly TutorialStepDefinition[] {
  return [
    {
      id: 'step-voice',
      index: 0,
      title: 'Speak',
      avatarPrompt: 'Say hello to begin.',
      expectedInteraction: 'voice',
      requiresGeneration: false,
      isSatisfied: (event): boolean => event.mode === 'voice' && event.value.includes('hello'),
    },
    {
      id: 'step-card',
      index: 1,
      title: 'Choose',
      avatarPrompt: 'Pick option A or B.',
      expectedInteraction: 'action-card',
      requiresGeneration: false,
      actionCards: [
        { label: 'A', title: 'Option A', description: 'First choice' },
        { label: 'B', title: 'Option B', description: 'Second choice' },
      ],
      isSatisfied: (event): boolean => event.mode === 'action-card' && event.value === 'A',
    },
    {
      id: 'step-gen',
      index: 2,
      title: 'Explore',
      avatarPrompt: 'Ask a real question.',
      expectedInteraction: 'any-input',
      requiresGeneration: true,
      isSatisfied: (event): boolean => event.value.trim().length > 0,
    },
  ];
}

describe('useTutorialEngine', () => {
  it('starts idle by default without speaking or firing lifecycle callbacks', () => {
    const onStarted = vi.fn();
    const onSpeakPrompt = vi.fn();

    const { result } = renderHook(() =>
      useTutorialEngine({
        steps: makeSteps(),
        onStarted,
        onSpeakPrompt,
      }),
    );

    expect(result.current.state.status).toBe('idle');
    expect(result.current.currentStep).toBeNull();
    expect(result.current.effectiveInteraction).toBeNull();
    expect(result.current.requiresGeneration).toBe(false);
    expect(onStarted).not.toHaveBeenCalled();
    expect(onSpeakPrompt).not.toHaveBeenCalled();
  });

  it('auto-starts when autoStart is true, fires onStarted and speaks first prompt once', () => {
    const onStarted = vi.fn();
    const firstSpeak = vi.fn();
    const secondSpeak = vi.fn();

    const { result, rerender } = renderHook(
      ({
        onSpeak,
        steps,
      }: {
        onSpeak: (prompt: string) => void;
        steps: readonly TutorialStepDefinition[];
      }) =>
        useTutorialEngine({
          steps,
          autoStart: true,
          onStarted,
          onSpeakPrompt: onSpeak,
        }),
      {
        initialProps: { onSpeak: firstSpeak, steps: makeSteps() },
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(StrictMode, null, children),
      },
    );

    const initialStart = result.current.start;
    const initialSubmit = result.current.submitInteraction;
    const initialGoBack = result.current.goBack;
    const initialSkip = result.current.skip;
    const initialSetMic = result.current.setMicAvailable;

    expect(result.current.state.status).toBe('active');
    expect(result.current.currentStep?.id).toBe('step-voice');
    expect(result.current.effectiveInteraction).toBe('voice');
    expect(result.current.requiresGeneration).toBe(false);
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(firstSpeak).toHaveBeenCalledTimes(1);
    expect(firstSpeak).toHaveBeenCalledWith('Say hello to begin.');

    rerender({ onSpeak: secondSpeak, steps: makeSteps() });
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(firstSpeak).toHaveBeenCalledTimes(1);
    expect(secondSpeak).not.toHaveBeenCalled();

    // Action references remain stable across rerenders.
    expect(result.current.start).toBe(initialStart);
    expect(result.current.submitInteraction).toBe(initialSubmit);
    expect(result.current.goBack).toBe(initialGoBack);
    expect(result.current.skip).toBe(initialSkip);
    expect(result.current.setMicAvailable).toBe(initialSetMic);

    // Updated callback ref is used on subsequent step transition.
    act(() => {
      result.current.submitInteraction({ mode: 'voice', value: 'hello' });
    });
    expect(secondSpeak).toHaveBeenCalledTimes(1);
    expect(secondSpeak).toHaveBeenCalledWith('Pick option A or B.');
  });

  it('handles autoStart with empty steps without firing onStarted or onSpeakPrompt', () => {
    const onStarted = vi.fn();
    const onSpeakPrompt = vi.fn();

    const { result } = renderHook(() =>
      useTutorialEngine({
        steps: [],
        autoStart: true,
        onStarted,
        onSpeakPrompt,
      }),
    );

    expect(result.current.state.status).toBe('completed');
    expect(result.current.currentStep).toBeNull();
    expect(onStarted).not.toHaveBeenCalled();
    expect(onSpeakPrompt).not.toHaveBeenCalled();
  });

  it('drives step lifecycle callbacks and speaks each prompt once per step entry', () => {
    const onStarted = vi.fn();
    const onStepCompleted = vi.fn();
    const onCompleted = vi.fn();
    const onSkipped = vi.fn();
    const onSpeakPrompt = vi.fn();

    const { result } = renderHook(() =>
      useTutorialEngine({
        steps: makeSteps(),
        onStarted,
        onStepCompleted,
        onCompleted,
        onSkipped,
        onSpeakPrompt,
      }),
    );

    act(() => {
      result.current.start();
    });
    expect(result.current.state.status).toBe('active');
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onSpeakPrompt).toHaveBeenCalledTimes(1);
    expect(onSpeakPrompt).toHaveBeenLastCalledWith('Say hello to begin.');

    // Invalid interaction should not advance or re-speak.
    act(() => {
      result.current.submitInteraction({ mode: 'voice', value: 'wrong' });
    });
    expect(result.current.state.currentStepIndex).toBe(0);
    expect(onStepCompleted).not.toHaveBeenCalled();
    expect(onSpeakPrompt).toHaveBeenCalledTimes(1);

    // Valid step 0 submission advances to step 1.
    act(() => {
      result.current.submitInteraction({ mode: 'voice', value: 'hello there' });
    });
    expect(result.current.currentStep?.id).toBe('step-card');
    expect(result.current.effectiveInteraction).toBe('action-card');
    expect(result.current.requiresGeneration).toBe(false);
    expect(onStepCompleted).toHaveBeenCalledTimes(1);
    expect(onStepCompleted).toHaveBeenLastCalledWith(0);
    expect(onCompleted).not.toHaveBeenCalled();
    expect(onSpeakPrompt).toHaveBeenCalledTimes(2);
    expect(onSpeakPrompt).toHaveBeenLastCalledWith('Pick option A or B.');

    // Go back re-enters step 0 and speaks prompt again.
    act(() => {
      result.current.goBack();
    });
    expect(result.current.currentStep?.id).toBe('step-voice');
    expect(onSpeakPrompt).toHaveBeenCalledTimes(3);
    expect(onSpeakPrompt).toHaveBeenLastCalledWith('Say hello to begin.');

    // Calling goBack at step 0 is a no-op and does not re-speak.
    const stateBeforeBackNoOp = result.current.state;
    act(() => {
      result.current.goBack();
    });
    expect(result.current.state).toBe(stateBeforeBackNoOp);
    expect(onSpeakPrompt).toHaveBeenCalledTimes(3);

    // Re-submit step 0, complete step 1, complete step 2.
    act(() => {
      result.current.submitInteraction({ mode: 'voice', value: 'hello again' });
    });
    expect(onStepCompleted).toHaveBeenCalledTimes(2);
    expect(onStepCompleted).toHaveBeenLastCalledWith(0);

    act(() => {
      result.current.submitInteraction({ mode: 'action-card', value: 'A' });
    });
    expect(result.current.currentStep?.id).toBe('step-gen');
    expect(result.current.effectiveInteraction).toBe('any-input');
    expect(result.current.requiresGeneration).toBe(true);
    expect(onStepCompleted).toHaveBeenCalledTimes(3);
    expect(onStepCompleted).toHaveBeenLastCalledWith(1);
    expect(onSpeakPrompt).toHaveBeenLastCalledWith('Ask a real question.');

    act(() => {
      result.current.submitInteraction({ mode: 'text', value: 'What can you do?' });
    });
    expect(result.current.state.status).toBe('completed');
    expect(result.current.currentStep).toBeNull();
    expect(result.current.effectiveInteraction).toBeNull();
    expect(result.current.requiresGeneration).toBe(false);
    expect(onStepCompleted).toHaveBeenCalledTimes(4);
    expect(onStepCompleted).toHaveBeenLastCalledWith(2);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onSkipped).not.toHaveBeenCalled();

    // Calling start or skip after completion is a no-op.
    act(() => {
      result.current.start();
      result.current.skip();
    });
    expect(result.current.state.status).toBe('completed');
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it('skips from active state and fires onSkipped once', () => {
    const onSkipped = vi.fn();
    const { result } = renderHook(() =>
      useTutorialEngine({
        steps: makeSteps(),
        autoStart: true,
        onSkipped,
      }),
    );

    act(() => {
      result.current.skip();
    });
    expect(result.current.state.status).toBe('skipped');
    expect(result.current.currentStep).toBeNull();
    expect(onSkipped).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.skip();
    });
    expect(onSkipped).toHaveBeenCalledTimes(1);
  });

  it('falls back to text when mic becomes unavailable via setMicAvailable or prop change', () => {
    const onSpeakPrompt = vi.fn();
    const { result, rerender } = renderHook(
      ({ micAvailable }: { micAvailable: boolean }) =>
        useTutorialEngine({
          steps: makeSteps(),
          autoStart: true,
          micAvailable,
          onSpeakPrompt,
        }),
      { initialProps: { micAvailable: true } },
    );

    expect(result.current.effectiveInteraction).toBe('voice');
    expect(onSpeakPrompt).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.setMicAvailable(false);
    });
    expect(result.current.state.micAvailable).toBe(false);
    expect(result.current.effectiveInteraction).toBe('text');
    expect(onSpeakPrompt).toHaveBeenCalledTimes(1);

    // Calling with same value is a no-op.
    const stateBeforeMicNoOp = result.current.state;
    act(() => {
      result.current.setMicAvailable(false);
    });
    expect(result.current.state).toBe(stateBeforeMicNoOp);

    // Text fallback satisfies voice step when mic unavailable.
    act(() => {
      result.current.submitInteraction({ mode: 'text', value: 'typed hello' });
    });
    expect(result.current.state.currentStepIndex).toBe(1);

    // Prop update propagates into engine state.
    rerender({ micAvailable: false });
    expect(result.current.state.micAvailable).toBe(false);
    rerender({ micAvailable: true });
    expect(result.current.state.micAvailable).toBe(true);
  });

  it('respects initial micAvailable on the first render before effects run', () => {
    const firstRenderInteractions: (TutorialExpectedInteraction | null)[] = [];
    renderHook(() => {
      const engine = useTutorialEngine({
        steps: makeSteps(),
        autoStart: true,
        micAvailable: false,
      });
      if (firstRenderInteractions.length === 0) {
        firstRenderInteractions.push(engine.effectiveInteraction);
      }
      return engine;
    });
    expect(firstRenderInteractions).toEqual(['text']);

    const omittedMicInteractions: (TutorialExpectedInteraction | null)[] = [];
    renderHook(() => {
      const engine = useTutorialEngine({
        steps: makeSteps(),
        autoStart: true,
      });
      if (omittedMicInteractions.length === 0) {
        omittedMicInteractions.push(engine.effectiveInteraction);
      }
      return engine;
    });
    expect(omittedMicInteractions).toEqual(['voice']);
  });

  it('completes and skips cleanly when optional lifecycle callbacks are omitted', () => {
    const singleStep: readonly TutorialStepDefinition[] = [
      {
        id: 'only',
        index: 0,
        title: 'Only Step',
        avatarPrompt: 'Type anything.',
        expectedInteraction: 'text',
        requiresGeneration: false,
        isSatisfied: (event): boolean => event.value.trim().length > 0,
      },
    ];

    const completedHook = renderHook(() =>
      useTutorialEngine({ steps: singleStep, autoStart: true }),
    );
    act(() => {
      completedHook.result.current.submitInteraction({ mode: 'text', value: 'done' });
    });
    expect(completedHook.result.current.state.status).toBe('completed');

    const skippedHook = renderHook(() => useTutorialEngine({ steps: singleStep, autoStart: true }));
    act(() => {
      skippedHook.result.current.skip();
    });
    expect(skippedHook.result.current.state.status).toBe('skipped');
  });
});
