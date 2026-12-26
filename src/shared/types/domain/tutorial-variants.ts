export type UserRoleId =
  | 'business-analyst'
  | 'product-manager'
  | 'designer'
  | 'software-engineer'
  | 'operations'
  | 'default';

export interface TutorialRoleActionCard {
  readonly label: string;
  readonly title: string;
  readonly description: string;
}

export interface TutorialContentVariant {
  readonly roleId: UserRoleId;
  readonly displayRole: string;
  readonly voicePromptExample: string;
  readonly actionCardTopic: string;
  readonly actionCards: readonly TutorialRoleActionCard[];
  readonly brainstormPrompt: string;
  readonly artifactTitle: string;
  readonly defaultThreeItemArtifact: readonly [string, string, string];
}

export const ROLE_CONTENT_VARIANTS: Readonly<Record<UserRoleId, TutorialContentVariant>> = {
  'business-analyst': {
    roleId: 'business-analyst',
    displayRole: 'Business Analyst',
    voicePromptExample:
      'Summarize Q3 revenue variances from my spreadsheet and highlight the top three drivers',
    actionCardTopic: 'Choose a focus for your stakeholder briefing',
    actionCards: [
      {
        label: 'A',
        title: 'Executive Summary',
        description: 'Draft a crisp one-page overview with headline trends and risks.',
      },
      {
        label: 'B',
        title: 'Variance Breakdown',
        description: 'Compare actuals against forecast by region and product line.',
      },
      {
        label: 'C',
        title: 'Action Recommendations',
        description: 'Propose prioritized next steps with clear owners and dates.',
      },
    ],
    brainstormPrompt:
      "What three metrics would help your leadership team decide next quarter's priorities?",
    artifactTitle: 'Stakeholder Briefing Checklist',
    defaultThreeItemArtifact: [
      'Lead with the headline KPI variance versus plan',
      'Flag the top two risks affecting next-quarter forecast',
      'Assign one owner and due date to each recommendation',
    ],
  },
  'product-manager': {
    roleId: 'product-manager',
    displayRole: 'Product Manager',
    voicePromptExample:
      'Turn these customer interview notes into a prioritized list of feature opportunities',
    actionCardTopic: 'Pick a product artifact to draft first',
    actionCards: [
      {
        label: 'A',
        title: 'Problem Statement',
        description: 'Capture the user pain point, evidence, and success metric in one paragraph.',
      },
      {
        label: 'B',
        title: 'Release Brief',
        description: 'Outline scope, rollout phases, and launch readiness risks for the team.',
      },
      {
        label: 'C',
        title: 'Prioritized Backlog',
        description: 'Rank candidate features by customer impact and implementation effort.',
      },
    ],
    brainstormPrompt:
      'Which three outcomes would prove your next release solved the right user problem?',
    artifactTitle: 'Release Readiness Snapshot',
    defaultThreeItemArtifact: [
      'Validate the core user problem with three customer quotes',
      'Define one measurable launch success metric and target',
      'Confirm scope cuts, owners, and rollback plan before ship',
    ],
  },
  designer: {
    roleId: 'designer',
    displayRole: 'Designer',
    voicePromptExample:
      'Review this onboarding flow copy for clarity and suggest friendlier microcopy',
    actionCardTopic: 'Select a design critique focus',
    actionCards: [
      {
        label: 'A',
        title: 'Copy & Tone Review',
        description: 'Tighten headings, buttons, and helper text for plain-language clarity.',
      },
      {
        label: 'B',
        title: 'Flow Friction Audit',
        description: 'Spot confusing steps, missing feedback, or unnecessary user decisions.',
      },
      {
        label: 'C',
        title: 'Accessibility Check',
        description: 'Review contrast notes, keyboard order, and screen-reader labels.',
      },
    ],
    brainstormPrompt:
      'What three moments in your current user flow deserve the most visual clarity?',
    artifactTitle: 'Design Critique Notes',
    defaultThreeItemArtifact: [
      'Simplify the primary call to action on the first screen',
      'Add reassuring inline guidance before high-stakes actions',
      'Verify focus order and descriptive labels for every control',
    ],
  },
  'software-engineer': {
    roleId: 'software-engineer',
    displayRole: 'Software Engineer',
    voicePromptExample: 'Inspect the failing unit tests in this folder and explain the root cause',
    actionCardTopic: 'Choose how you want to investigate this task',
    actionCards: [
      {
        label: 'A',
        title: 'Trace Root Cause',
        description: 'Walk through recent changes and logs to isolate why the behavior broke.',
      },
      {
        label: 'B',
        title: 'Draft Implementation Plan',
        description: 'Break the fix into small, testable steps with clear verification checks.',
      },
      {
        label: 'C',
        title: 'Review Edge Cases',
        description: 'List boundary conditions and write targeted regression tests first.',
      },
    ],
    brainstormPrompt: 'Which three checks give you the highest confidence before merging a change?',
    artifactTitle: 'PR Readiness Checklist',
    defaultThreeItemArtifact: [
      'Confirm the root cause is reproduced by a failing automated test',
      'Keep the diff focused on one cohesive change with no dead code',
      'Verify type checks, linter, and test suite pass cleanly',
    ],
  },
  operations: {
    roleId: 'operations',
    displayRole: 'Operations',
    voicePromptExample: 'Organize our vendor renewal notes into a timeline with upcoming deadlines',
    actionCardTopic: 'Pick an operations workflow to streamline',
    actionCards: [
      {
        label: 'A',
        title: 'Renewal Tracker',
        description: 'Surface upcoming contract dates, owners, and notice windows at a glance.',
      },
      {
        label: 'B',
        title: 'SOP Checklist',
        description: 'Turn rough process notes into a repeatable step-by-step runbook.',
      },
      {
        label: 'C',
        title: 'Risk Escalation Log',
        description: 'Group blockers by urgency so nothing slips before weekly review.',
      },
    ],
    brainstormPrompt: 'What three recurring bottlenecks take the most time out of your week?',
    artifactTitle: 'Weekly Operations Runbook',
    defaultThreeItemArtifact: [
      'Audit vendor renewals due within the next 60 days',
      'Confirm backup owners for each critical weekly handoff',
      'Document unresolved blockers with escalation deadlines',
    ],
  },
  default: {
    roleId: 'default',
    displayRole: 'General',
    voicePromptExample: 'Organize my rough meeting notes into a clear summary with action items',
    actionCardTopic: 'Choose how you want to shape this draft',
    actionCards: [
      {
        label: 'A',
        title: 'Quick Summary',
        description: 'Distill key points into a short, readable overview you can share right away.',
      },
      {
        label: 'B',
        title: 'Step-by-Step Plan',
        description: 'Turn goals into an ordered checklist with clear next actions.',
      },
      {
        label: 'C',
        title: 'Open Questions',
        description: 'Highlight decisions, blockers, and details that still need follow-up.',
      },
    ],
    brainstormPrompt: 'What three things would make your next project feel lighter this week?',
    artifactTitle: 'First Starter Plan',
    defaultThreeItemArtifact: [
      'Capture the main goal in one plain sentence',
      'Pick the smallest concrete next step you can finish today',
      'Note one question or dependency to resolve before moving on',
    ],
  },
};

const SELECTABLE_ROLE_IDS: readonly Exclude<UserRoleId, 'default'>[] = [
  'business-analyst',
  'product-manager',
  'designer',
  'software-engineer',
  'operations',
];

export const ROLE_SELECT_OPTIONS: ReadonlyArray<{
  readonly value: Exclude<UserRoleId, 'default'>;
  readonly label: string;
}> = SELECTABLE_ROLE_IDS.map((roleId) => ({
  value: roleId,
  label: ROLE_CONTENT_VARIANTS[roleId].displayRole,
}));

function normalizeRoleKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-');
}

const ROLE_LOOKUP = new Map<string, UserRoleId>();
for (const variant of Object.values(ROLE_CONTENT_VARIANTS)) {
  ROLE_LOOKUP.set(variant.roleId, variant.roleId);
  ROLE_LOOKUP.set(normalizeRoleKey(variant.displayRole), variant.roleId);
}

export function extractUserRole(profile: unknown): string | null {
  if (typeof profile !== 'object' || profile === null || !('role' in profile)) {
    return null;
  }
  const rawRole = profile.role;
  if (typeof rawRole !== 'string') {
    return null;
  }
  const trimmed = rawRole.trim();
  return trimmed === '' ? null : trimmed;
}

export function selectTutorialVariant(role: string | null | undefined): TutorialContentVariant {
  if (role === null || role === undefined) {
    return ROLE_CONTENT_VARIANTS.default;
  }
  const matchedRoleId = ROLE_LOOKUP.get(normalizeRoleKey(role));
  return matchedRoleId === undefined
    ? ROLE_CONTENT_VARIANTS.default
    : ROLE_CONTENT_VARIANTS[matchedRoleId];
}
