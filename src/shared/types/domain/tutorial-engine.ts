export type TutorialInteractionMode = 'voice' | 'action-card' | 'text';

export type TutorialExpectedInteraction = TutorialInteractionMode | 'any-input';

export interface TutorialActionCardOption {
  readonly label: string;
  readonly title: string;
  readonly description: string;
}

export interface TutorialInteractionEvent {
  readonly mode: TutorialInteractionMode;
  readonly value: string;
}

export interface TutorialStepDefinition {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly avatarPrompt: string;
  readonly expectedInteraction: TutorialExpectedInteraction;
  readonly requiresGeneration: boolean;
  readonly actionCards?: readonly TutorialActionCardOption[];
  readonly isSatisfied: (event: TutorialInteractionEvent) => boolean;
}

export type TutorialEngineStatus = 'idle' | 'active' | 'completed' | 'skipped';

export interface TutorialEngineState {
  readonly steps: readonly TutorialStepDefinition[];
  readonly currentStepIndex: number;
  readonly status: TutorialEngineStatus;
  readonly micAvailable: boolean;
  readonly completedStepIndices: readonly number[];
  readonly lastInteraction?: TutorialInteractionEvent;
}

export interface CreateTutorialEngineOptions {
  readonly micAvailable?: boolean;
}

export interface TutorialInteractionResult {
  readonly state: TutorialEngineState;
  readonly advanced: boolean;
  readonly completedStepIndex: number | null;
}

export function createTutorialEngineState(
  steps: readonly TutorialStepDefinition[],
  options?: CreateTutorialEngineOptions,
): TutorialEngineState {
  return {
    steps: [...steps],
    currentStepIndex: 0,
    status: steps.length === 0 ? 'completed' : 'idle',
    micAvailable: options?.micAvailable ?? true,
    completedStepIndices: [],
  };
}

export function startTutorial(state: TutorialEngineState): TutorialEngineState {
  if (state.status !== 'idle' || state.steps.length === 0) {
    return state;
  }
  return {
    ...state,
    status: 'active',
    currentStepIndex: 0,
  };
}

export function getCurrentTutorialStep(state: TutorialEngineState): TutorialStepDefinition | null {
  if (state.status !== 'active') {
    return null;
  }
  return state.steps[state.currentStepIndex] ?? null;
}

export function getEffectiveExpectedInteraction(
  step: TutorialStepDefinition,
  micAvailable: boolean,
): TutorialExpectedInteraction {
  if (step.expectedInteraction === 'voice' && !micAvailable) {
    return 'text';
  }
  return step.expectedInteraction;
}

export function shouldInvokeLiveAgent(step: TutorialStepDefinition): boolean {
  return step.requiresGeneration;
}

export function isStepInteractionAccepted(
  step: TutorialStepDefinition,
  event: TutorialInteractionEvent,
  micAvailable: boolean,
): boolean {
  if (event.value.trim().length === 0) {
    return false;
  }
  const effective = getEffectiveExpectedInteraction(step, micAvailable);
  if (effective !== 'any-input' && event.mode !== effective) {
    return false;
  }
  if (step.expectedInteraction === 'voice' && !micAvailable) {
    return true;
  }
  return step.isSatisfied(event);
}

export function submitTutorialInteraction(
  state: TutorialEngineState,
  event: TutorialInteractionEvent,
): TutorialInteractionResult {
  const currentStep = getCurrentTutorialStep(state);
  if (currentStep === null || !isStepInteractionAccepted(currentStep, event, state.micAvailable)) {
    return {
      state,
      advanced: false,
      completedStepIndex: null,
    };
  }

  const completedStepIndex = state.currentStepIndex;
  const completedStepIndices = state.completedStepIndices.includes(completedStepIndex)
    ? state.completedStepIndices
    : [...state.completedStepIndices, completedStepIndex];
  const nextIndex = completedStepIndex + 1;
  const isCompleted = nextIndex >= state.steps.length;

  return {
    state: {
      ...state,
      currentStepIndex: isCompleted ? completedStepIndex : nextIndex,
      status: isCompleted ? 'completed' : 'active',
      completedStepIndices,
      lastInteraction: event,
    },
    advanced: true,
    completedStepIndex,
  };
}

export function goToPreviousTutorialStep(state: TutorialEngineState): TutorialEngineState {
  if (state.status !== 'active' || state.currentStepIndex === 0) {
    return state;
  }
  return {
    ...state,
    currentStepIndex: state.currentStepIndex - 1,
  };
}

export function skipTutorial(state: TutorialEngineState): TutorialEngineState {
  if (state.status === 'completed' || state.status === 'skipped') {
    return state;
  }
  return {
    ...state,
    status: 'skipped',
  };
}

export function setTutorialMicAvailable(
  state: TutorialEngineState,
  micAvailable: boolean,
): TutorialEngineState {
  if (state.micAvailable === micAvailable) {
    return state;
  }
  return {
    ...state,
    micAvailable,
  };
}
