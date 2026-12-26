import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  createTutorialEngineState,
  getCurrentTutorialStep,
  getEffectiveExpectedInteraction,
  goToPreviousTutorialStep,
  setTutorialMicAvailable,
  shouldInvokeLiveAgent,
  skipTutorial,
  startTutorial,
  submitTutorialInteraction,
  type TutorialEngineState,
  type TutorialExpectedInteraction,
  type TutorialInteractionEvent,
  type TutorialStepDefinition,
} from '../../shared/types/domain/tutorial-engine';

export interface UseTutorialEngineOptions {
  readonly steps: readonly TutorialStepDefinition[];
  readonly micAvailable?: boolean;
  readonly autoStart?: boolean;
  readonly onStarted?: () => void;
  readonly onStepCompleted?: (stepIndex: number) => void;
  readonly onSkipped?: () => void;
  readonly onCompleted?: () => void;
  readonly onSpeakPrompt?: (prompt: string) => void;
}

export interface UseTutorialEngineReturn {
  readonly state: TutorialEngineState;
  readonly currentStep: TutorialStepDefinition | null;
  readonly effectiveInteraction: TutorialExpectedInteraction | null;
  readonly requiresGeneration: boolean;
  readonly start: () => void;
  readonly submitInteraction: (event: TutorialInteractionEvent) => void;
  readonly goBack: () => void;
  readonly skip: () => void;
  readonly setMicAvailable: (micAvailable: boolean) => void;
}

type TutorialLifecycleEvent =
  | { readonly kind: 'started'; readonly seq: number }
  | {
      readonly kind: 'step-completed';
      readonly seq: number;
      readonly stepIndex: number;
      readonly finished: boolean;
    }
  | { readonly kind: 'skipped'; readonly seq: number };

interface TutorialReducerState {
  readonly engine: TutorialEngineState;
  readonly lastEvent: TutorialLifecycleEvent | null;
  readonly seq: number;
}

type TutorialEngineAction =
  | { readonly type: 'tutorial:start' }
  | { readonly type: 'tutorial:submit'; readonly event: TutorialInteractionEvent }
  | { readonly type: 'tutorial:back' }
  | { readonly type: 'tutorial:skip' }
  | { readonly type: 'tutorial:set-mic-available'; readonly micAvailable: boolean }
  | { readonly type: 'tutorial:set-steps'; readonly steps: readonly TutorialStepDefinition[] };

function areActionCardsEqual(
  left: TutorialStepDefinition['actionCards'],
  right: TutorialStepDefinition['actionCards'],
): boolean {
  if (left === right) {
    return true;
  }
  if (left === undefined || right === undefined || left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const leftCard = left[i];
    const rightCard = right[i];
    if (
      leftCard === undefined ||
      rightCard === undefined ||
      leftCard.label !== rightCard.label ||
      leftCard.title !== rightCard.title ||
      leftCard.description !== rightCard.description
    ) {
      return false;
    }
  }
  return true;
}

function areStepsEquivalent(
  current: readonly TutorialStepDefinition[],
  next: readonly TutorialStepDefinition[],
): boolean {
  if (current === next) {
    return true;
  }
  if (current.length !== next.length) {
    return false;
  }
  for (let i = 0; i < current.length; i += 1) {
    const left = current[i];
    const right = next[i];
    if (
      left === undefined ||
      right === undefined ||
      left.id !== right.id ||
      left.index !== right.index ||
      left.title !== right.title ||
      left.avatarPrompt !== right.avatarPrompt ||
      left.expectedInteraction !== right.expectedInteraction ||
      left.requiresGeneration !== right.requiresGeneration ||
      !areActionCardsEqual(left.actionCards, right.actionCards)
    ) {
      return false;
    }
  }
  return true;
}

function updateTutorialSteps(
  state: TutorialEngineState,
  steps: readonly TutorialStepDefinition[],
): TutorialEngineState {
  if (areStepsEquivalent(state.steps, steps)) {
    return state;
  }
  const nextSteps = [...steps];
  if (nextSteps.length === 0) {
    return {
      ...state,
      steps: nextSteps,
      currentStepIndex: 0,
      status: 'completed',
      completedStepIndices: [],
    };
  }
  const maxIndex = nextSteps.length - 1;
  const nextCurrentStepIndex =
    state.status === 'idle' ? 0 : Math.min(state.currentStepIndex, maxIndex);
  const nextCompletedStepIndices =
    nextSteps.length === state.steps.length
      ? state.completedStepIndices
      : state.completedStepIndices.filter((index) => index < nextSteps.length);
  return {
    ...state,
    steps: nextSteps,
    currentStepIndex: nextCurrentStepIndex,
    completedStepIndices: nextCompletedStepIndices,
  };
}

function initTutorialReducerState(options: UseTutorialEngineOptions): TutorialReducerState {
  const initialEngine = createTutorialEngineState(
    options.steps,
    options.micAvailable === undefined ? {} : { micAvailable: options.micAvailable },
  );
  if (options.autoStart === true) {
    const startedEngine = startTutorial(initialEngine);
    if (startedEngine !== initialEngine) {
      return {
        engine: startedEngine,
        lastEvent: { kind: 'started', seq: 1 },
        seq: 1,
      };
    }
  }
  return {
    engine: initialEngine,
    lastEvent: null,
    seq: 0,
  };
}

function tutorialEngineReducer(
  state: TutorialReducerState,
  action: TutorialEngineAction,
): TutorialReducerState {
  switch (action.type) {
    case 'tutorial:start': {
      const nextEngine = startTutorial(state.engine);
      if (nextEngine === state.engine) {
        return state;
      }
      const seq = state.seq + 1;
      return {
        engine: nextEngine,
        lastEvent: { kind: 'started', seq },
        seq,
      };
    }
    case 'tutorial:submit': {
      const result = submitTutorialInteraction(state.engine, action.event);
      if (result.completedStepIndex === null) {
        return state;
      }
      const seq = state.seq + 1;
      return {
        engine: result.state,
        lastEvent: {
          kind: 'step-completed',
          seq,
          stepIndex: result.completedStepIndex,
          finished: result.state.status === 'completed',
        },
        seq,
      };
    }
    case 'tutorial:back': {
      const nextEngine = goToPreviousTutorialStep(state.engine);
      if (nextEngine === state.engine) {
        return state;
      }
      return {
        ...state,
        engine: nextEngine,
      };
    }
    case 'tutorial:skip': {
      const nextEngine = skipTutorial(state.engine);
      if (nextEngine === state.engine) {
        return state;
      }
      const seq = state.seq + 1;
      return {
        engine: nextEngine,
        lastEvent: { kind: 'skipped', seq },
        seq,
      };
    }
    case 'tutorial:set-mic-available': {
      const nextEngine = setTutorialMicAvailable(state.engine, action.micAvailable);
      if (nextEngine === state.engine) {
        return state;
      }
      return {
        ...state,
        engine: nextEngine,
      };
    }
    case 'tutorial:set-steps': {
      const nextEngine = updateTutorialSteps(state.engine, action.steps);
      if (nextEngine === state.engine) {
        return state;
      }
      return {
        ...state,
        engine: nextEngine,
      };
    }
  }
}

export function useTutorialEngine(options: UseTutorialEngineOptions): UseTutorialEngineReturn {
  const [reducerState, dispatch] = useReducer(
    tutorialEngineReducer,
    options,
    initTutorialReducerState,
  );
  const callbacksRef = useRef(options);
  const handledSeqRef = useRef(0);
  const lastSpokenStepKeyRef = useRef<string | null>(null);
  const prevStepsRef = useRef(options.steps);

  useEffect(() => {
    callbacksRef.current = options;
  });

  useEffect(() => {
    if (prevStepsRef.current === options.steps) {
      return;
    }
    prevStepsRef.current = options.steps;
    dispatch({ type: 'tutorial:set-steps', steps: options.steps });
  }, [options.steps]);

  useEffect(() => {
    if (options.micAvailable === undefined) {
      return;
    }
    dispatch({ type: 'tutorial:set-mic-available', micAvailable: options.micAvailable });
  }, [options.micAvailable]);

  useEffect(() => {
    const event = reducerState.lastEvent;
    if (event === null || event.seq <= handledSeqRef.current) {
      return;
    }
    handledSeqRef.current = event.seq;
    switch (event.kind) {
      case 'started':
        callbacksRef.current.onStarted?.();
        break;
      case 'step-completed':
        callbacksRef.current.onStepCompleted?.(event.stepIndex);
        if (event.finished) {
          callbacksRef.current.onCompleted?.();
        }
        break;
      case 'skipped':
        callbacksRef.current.onSkipped?.();
        break;
    }
  }, [reducerState.lastEvent]);

  const currentStep = getCurrentTutorialStep(reducerState.engine);
  const currentStepId = currentStep?.id ?? null;
  const currentStepPrompt = currentStep?.avatarPrompt ?? null;
  const currentStepIndex = reducerState.engine.currentStepIndex;

  useEffect(() => {
    if (currentStepId === null || currentStepPrompt === null) {
      return;
    }
    const stepKey = `${String(currentStepIndex)}:${currentStepId}`;
    if (lastSpokenStepKeyRef.current === stepKey) {
      return;
    }
    lastSpokenStepKeyRef.current = stepKey;
    callbacksRef.current.onSpeakPrompt?.(currentStepPrompt);
    return () => {
      lastSpokenStepKeyRef.current = null;
    };
  }, [currentStepId, currentStepIndex, currentStepPrompt]);

  const effectiveInteraction =
    currentStep === null
      ? null
      : getEffectiveExpectedInteraction(currentStep, reducerState.engine.micAvailable);
  const requiresGeneration = currentStep === null ? false : shouldInvokeLiveAgent(currentStep);

  const start = useCallback((): void => {
    dispatch({ type: 'tutorial:start' });
  }, []);

  const submitInteraction = useCallback((event: TutorialInteractionEvent): void => {
    dispatch({ type: 'tutorial:submit', event });
  }, []);

  const goBack = useCallback((): void => {
    dispatch({ type: 'tutorial:back' });
  }, []);

  const skip = useCallback((): void => {
    dispatch({ type: 'tutorial:skip' });
  }, []);

  const setMicAvailable = useCallback((micAvailable: boolean): void => {
    dispatch({ type: 'tutorial:set-mic-available', micAvailable });
  }, []);

  return {
    state: reducerState.engine,
    currentStep,
    effectiveInteraction,
    requiresGeneration,
    start,
    submitInteraction,
    goBack,
    skip,
    setMicAvailable,
  };
}
