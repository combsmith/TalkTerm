import { describe, expect, it } from 'vitest';
import {
  createTutorialEngineState,
  goToPreviousTutorialStep,
  setTutorialMicAvailable,
  shouldInvokeLiveAgent,
  startTutorial,
  submitTutorialInteraction,
} from './tutorial-engine';
import {
  TUTORIAL_COST_CAP_ITEMS,
  buildTutorialSteps,
  createTutorialArtifact,
} from './tutorial-steps';
import { ROLE_CONTENT_VARIANTS, selectTutorialVariant } from './tutorial-variants';

describe('tutorial-steps', () => {
  it('exports a cost cap of exactly 3 items', () => {
    expect(TUTORIAL_COST_CAP_ITEMS).toBe(3);
  });

  describe('createTutorialArtifact', () => {
    it('returns the variant default 3-item artifact when user input is omitted or blank', () => {
      const variant = ROLE_CONTENT_VARIANTS['business-analyst'];
      const artifact = createTutorialArtifact(variant, undefined, '2026-12-26T00:00:00.000Z');
      expect(artifact).toEqual({
        title: variant.artifactTitle,
        items: variant.defaultThreeItemArtifact,
        createdAt: '2026-12-26T00:00:00.000Z',
      });

      const blankArtifact = createTutorialArtifact(
        variant,
        '   \n\t  ',
        '2026-12-26T01:00:00.000Z',
      );
      expect(blankArtifact.items).toEqual(variant.defaultThreeItemArtifact);
      expect(blankArtifact.items).toHaveLength(TUTORIAL_COST_CAP_ITEMS);
      expect(blankArtifact.createdAt).toBe('2026-12-26T01:00:00.000Z');
    });

    it('combines trimmed user brainstorm focus with the remaining two variant items', () => {
      const variant = ROLE_CONTENT_VARIANTS['software-engineer'];
      const artifact = createTutorialArtifact(
        variant,
        '  Flaky CI checks in checkout tests  ',
        '2026-12-26T02:00:00.000Z',
      );
      expect(artifact.title).toBe(variant.artifactTitle);
      expect(artifact.items).toEqual([
        'Flaky CI checks in checkout tests',
        variant.defaultThreeItemArtifact[1],
        variant.defaultThreeItemArtifact[2],
      ]);
      expect(artifact.items.every((item) => item.trim().length > 0)).toBe(true);
    });

    it('generates a valid ISO timestamp when nowIso is omitted', () => {
      const artifact = createTutorialArtifact(ROLE_CONTENT_VARIANTS.default, 'Launch checklist');
      expect(Number.isFinite(Date.parse(artifact.createdAt))).toBe(true);
    });
  });

  describe('buildTutorialSteps', () => {
    it('builds all 5 concrete steps with expected metadata and no live generation', () => {
      const variant = selectTutorialVariant('product-manager');
      const steps = buildTutorialSteps(variant);

      expect(steps).toHaveLength(5);
      expect(steps.map((s) => ({ index: s.index, id: s.id }))).toEqual([
        { index: 0, id: 'intro' },
        { index: 1, id: 'voice-exercise' },
        { index: 2, id: 'action-card-exercise' },
        { index: 3, id: 'mini-brainstorm' },
        { index: 4, id: 'wrap-up' },
      ]);
      expect(steps.map((s) => s.expectedInteraction)).toEqual([
        'any-input',
        'voice',
        'action-card',
        'any-input',
        'any-input',
      ]);
      for (const step of steps) {
        expect(step.requiresGeneration).toBe(false);
        expect(shouldInvokeLiveAgent(step)).toBe(false);
        expect(step.title.trim().length).toBeGreaterThan(0);
        expect(step.avatarPrompt.trim().length).toBeGreaterThan(0);
      }

      // Intro & wrap-up reference all 3 interaction modes
      expect(steps[0]?.avatarPrompt.toLowerCase()).toContain('voice');
      expect(steps[0]?.avatarPrompt.toLowerCase()).toContain('actioncard');
      expect(steps[0]?.avatarPrompt.toLowerCase()).toContain('text');
      expect(steps[0]?.avatarPrompt.toLowerCase()).toContain('ready');

      expect(steps[1]?.avatarPrompt).toContain(variant.voicePromptExample);
      expect(steps[2]?.actionCards).toEqual(variant.actionCards);
      expect(steps[2]?.avatarPrompt).toContain(variant.actionCardTopic);
      expect(steps[3]?.avatarPrompt).toContain(variant.brainstormPrompt);

      expect(steps[4]?.avatarPrompt.toLowerCase()).toContain('voice');
      expect(steps[4]?.avatarPrompt.toLowerCase()).toContain('actioncard');
      expect(steps[4]?.avatarPrompt.toLowerCase()).toContain('text');
    });

    it('validates step satisfaction predicates directly', () => {
      const variant = ROLE_CONTENT_VARIANTS.designer;
      const steps = buildTutorialSteps(variant);

      for (const idx of [0, 1, 3, 4]) {
        const step = steps[idx];
        expect(step?.isSatisfied({ mode: 'text', value: 'hello' })).toBe(true);
        expect(step?.isSatisfied({ mode: 'text', value: '   ' })).toBe(false);
      }

      const cardStep = steps[2];
      expect(cardStep?.isSatisfied({ mode: 'action-card', value: 'A' })).toBe(true);
      expect(cardStep?.isSatisfied({ mode: 'action-card', value: ' b ' })).toBe(false);
      expect(cardStep?.isSatisfied({ mode: 'action-card', value: 'B' })).toBe(true);
      expect(cardStep?.isSatisfied({ mode: 'action-card', value: 'Z' })).toBe(false);
      expect(cardStep?.isSatisfied({ mode: 'action-card', value: '   ' })).toBe(false);
    });

    it('drives a full 5-step completion through the tutorial engine without modifying control flow', () => {
      const steps = buildTutorialSteps(ROLE_CONTENT_VARIANTS.operations);
      let state = startTutorial(createTutorialEngineState(steps));

      // Step 0: intro accepts any input
      const s0 = submitTutorialInteraction(state, { mode: 'text', value: 'ready' });
      expect(s0.advanced).toBe(true);
      expect(s0.completedStepIndex).toBe(0);
      state = s0.state;

      // Step 1: voice step rejects text while mic is available, accepts voice
      const rejectedText = submitTutorialInteraction(state, { mode: 'text', value: 'typed' });
      expect(rejectedText.advanced).toBe(false);
      const s1 = submitTutorialInteraction(state, { mode: 'voice', value: 'Hello TalkTerm' });
      expect(s1.advanced).toBe(true);
      expect(s1.completedStepIndex).toBe(1);
      state = s1.state;

      // Verify back navigation works and mic fallback allows text on step 1
      state = setTutorialMicAvailable(goToPreviousTutorialStep(state), false);
      const s1Fallback = submitTutorialInteraction(state, {
        mode: 'text',
        value: 'Organize vendor renewals',
      });
      expect(s1Fallback.advanced).toBe(true);
      state = s1Fallback.state;

      // Step 2: action card step rejects unknown card, accepts valid card
      const rejectedCard = submitTutorialInteraction(state, {
        mode: 'action-card',
        value: 'UNKNOWN',
      });
      expect(rejectedCard.advanced).toBe(false);
      const s2 = submitTutorialInteraction(state, { mode: 'action-card', value: 'A' });
      expect(s2.advanced).toBe(true);
      expect(s2.completedStepIndex).toBe(2);
      state = s2.state;

      // Step 3: mini-brainstorm accepts any input
      const s3 = submitTutorialInteraction(state, {
        mode: 'text',
        value: 'Renewal notice delays',
      });
      expect(s3.advanced).toBe(true);
      expect(s3.completedStepIndex).toBe(3);
      state = s3.state;

      // Step 4: wrap-up completes the tutorial
      const s4 = submitTutorialInteraction(state, { mode: 'text', value: 'done' });
      expect(s4.advanced).toBe(true);
      expect(s4.completedStepIndex).toBe(4);
      expect(s4.state.status).toBe('completed');
      expect(s4.state.completedStepIndices).toEqual([0, 1, 2, 3, 4]);
    });

    it('supports role-specific variants cleanly across all roles', () => {
      for (const variant of Object.values(ROLE_CONTENT_VARIANTS)) {
        const steps = buildTutorialSteps(variant);
        expect(steps).toHaveLength(5);
        expect(steps[2]?.actionCards).toEqual(variant.actionCards);
        expect(steps[1]?.avatarPrompt).toContain(variant.voicePromptExample);
        expect(steps[3]?.avatarPrompt).toContain(variant.brainstormPrompt);
      }
    });
  });
});
