export type OnboardingCohort = 'pre-onboarding-baseline' | 'guided-onboarding';

export type TutorialTelemetryEventName =
  | 'tutorial_started'
  | 'step_completed'
  | 'tutorial_skipped'
  | 'tutorial_completed'
  | 'first_artifact_created'
  | 'greeting_reached'
  | 'first_real_workflow_started';

export interface TutorialTelemetryEvent {
  readonly eventName: TutorialTelemetryEventName;
  readonly userId: string;
  readonly timestamp: string;
  readonly firstLaunchAt: string;
  readonly cohort: OnboardingCohort;
  readonly stepIndex?: number;
}

export function emitTutorialEventNonBlocking(
  event: TutorialTelemetryEvent,
  sink: (evt: TutorialTelemetryEvent) => void | Promise<void>,
): void {
  void Promise.resolve()
    .then(() => sink(event))
    .catch((error: unknown) => {
      console.debug('Tutorial telemetry emit failed', error);
    });
}

export interface StepDropOffEntry {
  readonly stepIndex: number;
  readonly completedCount: number;
  readonly dropOffCount: number;
  readonly dropOffRate: number;
}

export interface OnboardingFunnelReport {
  readonly startedCount: number;
  readonly completedCount: number;
  readonly skippedCount: number;
  readonly completionRate: number;
  readonly skipRate: number;
  readonly perStepDropOff: readonly StepDropOffEntry[];
  readonly medianTimeToFirstArtifactMs: number | null;
  readonly activationComparison: {
    readonly baselineUsers: number;
    readonly baselineActivated: number;
    readonly baselineRate: number;
    readonly postOnboardingUsers: number;
    readonly postOnboardingActivated: number;
    readonly postOnboardingRate: number;
    readonly liftDelta: number;
  };
}

function safeRate(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function computeMedian(values: readonly number[]): number | null {
  const first = values[0];
  if (first === undefined) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? first;
  if (sorted.length % 2 === 1) {
    return upper;
  }
  const lower = sorted[mid - 1] ?? upper;
  return (lower + upper) / 2;
}

export function computeOnboardingFunnelReport(
  events: readonly TutorialTelemetryEvent[],
  totalSteps = 5,
): OnboardingFunnelReport {
  const startedUsers = new Set<string>();
  const completedUsers = new Set<string>();
  const skippedUsers = new Set<string>();
  const stepUsers = new Map<number, Set<string>>();
  const firstArtifactDurationsByUser = new Map<string, number>();

  const baselineUsers = new Set<string>();
  const baselineActivated = new Set<string>();
  const postOnboardingUsers = new Set<string>();
  const postOnboardingActivated = new Set<string>();

  for (const event of events) {
    if (event.cohort === 'pre-onboarding-baseline') {
      baselineUsers.add(event.userId);
      if (event.eventName === 'first_real_workflow_started') {
        baselineActivated.add(event.userId);
      }
    } else {
      postOnboardingUsers.add(event.userId);
      if (event.eventName === 'first_real_workflow_started') {
        postOnboardingActivated.add(event.userId);
      }
    }

    switch (event.eventName) {
      case 'tutorial_started':
        startedUsers.add(event.userId);
        break;
      case 'tutorial_completed':
        completedUsers.add(event.userId);
        break;
      case 'tutorial_skipped':
        skippedUsers.add(event.userId);
        break;
      case 'step_completed': {
        const { stepIndex } = event;
        if (
          stepIndex !== undefined &&
          Number.isInteger(stepIndex) &&
          stepIndex >= 0 &&
          stepIndex < totalSteps
        ) {
          let usersForStep = stepUsers.get(stepIndex);
          if (usersForStep === undefined) {
            usersForStep = new Set<string>();
            stepUsers.set(stepIndex, usersForStep);
          }
          usersForStep.add(event.userId);
        }
        break;
      }
      case 'first_artifact_created': {
        const eventTime = Date.parse(event.timestamp);
        const launchTime = Date.parse(event.firstLaunchAt);
        if (Number.isFinite(eventTime) && Number.isFinite(launchTime)) {
          const durationMs = eventTime - launchTime;
          const existing = firstArtifactDurationsByUser.get(event.userId);
          if (durationMs >= 0 && (existing === undefined || durationMs < existing)) {
            firstArtifactDurationsByUser.set(event.userId, durationMs);
          }
        }
        break;
      }
      case 'greeting_reached':
      case 'first_real_workflow_started':
        break;
    }
  }

  const startedCount = startedUsers.size;
  const completedCount = completedUsers.size;
  const skippedCount = skippedUsers.size;

  const perStepDropOff: StepDropOffEntry[] = [];
  let previousCount = startedCount;
  for (let stepIndex = 0; stepIndex < totalSteps; stepIndex += 1) {
    const stepCompletedCount = stepUsers.get(stepIndex)?.size ?? 0;
    const dropOffCount = Math.max(0, previousCount - stepCompletedCount);
    perStepDropOff.push({
      stepIndex,
      completedCount: stepCompletedCount,
      dropOffCount,
      dropOffRate: safeRate(dropOffCount, previousCount),
    });
    previousCount = stepCompletedCount;
  }

  const baselineRate = safeRate(baselineActivated.size, baselineUsers.size);
  const postOnboardingRate = safeRate(postOnboardingActivated.size, postOnboardingUsers.size);

  return {
    startedCount,
    completedCount,
    skippedCount,
    completionRate: safeRate(completedCount, startedCount),
    skipRate: safeRate(skippedCount, startedCount),
    perStepDropOff,
    medianTimeToFirstArtifactMs: computeMedian([...firstArtifactDurationsByUser.values()]),
    activationComparison: {
      baselineUsers: baselineUsers.size,
      baselineActivated: baselineActivated.size,
      baselineRate,
      postOnboardingUsers: postOnboardingUsers.size,
      postOnboardingActivated: postOnboardingActivated.size,
      postOnboardingRate,
      liftDelta: postOnboardingRate - baselineRate,
    },
  };
}
