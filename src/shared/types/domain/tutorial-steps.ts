import type { TutorialInteractionEvent, TutorialStepDefinition } from './tutorial-engine';
import type { TutorialContentVariant } from './tutorial-variants';

export const TUTORIAL_COST_CAP_ITEMS = 3;

export interface TutorialArtifact {
  readonly title: string;
  readonly items: readonly [string, string, string];
  readonly createdAt: string;
}

function hasNonEmptyValue(event: TutorialInteractionEvent): boolean {
  return event.value.trim().length > 0;
}

export function createTutorialArtifact(
  variant: TutorialContentVariant,
  userInput?: string,
  nowIso?: string,
): TutorialArtifact {
  const trimmed = userInput?.trim() ?? '';
  const [firstDefault, secondDefault, thirdDefault] = variant.defaultThreeItemArtifact;
  const items: readonly [string, string, string] =
    trimmed === ''
      ? [firstDefault, secondDefault, thirdDefault]
      : [trimmed, secondDefault, thirdDefault];

  return {
    title: variant.artifactTitle,
    items,
    createdAt: nowIso ?? new Date().toISOString(),
  };
}

export function buildTutorialSteps(
  variant: TutorialContentVariant,
): readonly TutorialStepDefinition[] {
  return [
    {
      index: 0,
      id: 'intro',
      title: 'Meet Your Partner',
      avatarPrompt:
        'Welcome! I can work with you three ways: voice, ActionCard clicks, or text. Type, click, or say "ready" to begin.',
      expectedInteraction: 'any-input',
      requiresGeneration: false,
      isSatisfied: hasNonEmptyValue,
    },
    {
      index: 1,
      id: 'voice-exercise',
      title: 'Try Speaking',
      avatarPrompt: `Let's try voice! Click the microphone and say something like: "${variant.voicePromptExample}"`,
      expectedInteraction: 'voice',
      requiresGeneration: false,
      isSatisfied: hasNonEmptyValue,
    },
    {
      index: 2,
      id: 'action-card-exercise',
      title: 'Pick an Action Card',
      avatarPrompt: `${variant.actionCardTopic}. Click one of the ActionCard options on the right.`,
      expectedInteraction: 'action-card',
      requiresGeneration: false,
      actionCards: variant.actionCards,
      isSatisfied: (event) => variant.actionCards.some((card) => card.label === event.value),
    },
    {
      index: 3,
      id: 'mini-brainstorm',
      title: 'Quick Brainstorm',
      avatarPrompt: `${variant.brainstormPrompt} Share one focus area to build your 3-item starter plan.`,
      expectedInteraction: 'any-input',
      requiresGeneration: false,
      isSatisfied: hasNonEmptyValue,
    },
    {
      index: 4,
      id: 'wrap-up',
      title: 'All Set',
      avatarPrompt:
        'Nice work! You tried all three modes: voice, ActionCard clicks, and text. Your 3-item starter plan is saved — click Continue to start your session.',
      expectedInteraction: 'any-input',
      requiresGeneration: false,
      isSatisfied: hasNonEmptyValue,
    },
  ];
}
