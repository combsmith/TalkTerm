import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type OnboardingCohort,
  type TutorialTelemetryEvent,
  type TutorialTelemetryEventName,
  computeOnboardingFunnelReport,
  emitTutorialEventNonBlocking,
} from './tutorial-telemetry';

function makeEvent(
  eventName: TutorialTelemetryEventName,
  userId: string,
  options?: {
    timestamp?: string;
    firstLaunchAt?: string;
    cohort?: OnboardingCohort;
    stepIndex?: number;
  },
): TutorialTelemetryEvent {
  const base: TutorialTelemetryEvent = {
    eventName,
    userId,
    timestamp: options?.timestamp ?? '2026-12-26T10:01:00.000Z',
    firstLaunchAt: options?.firstLaunchAt ?? '2026-12-26T10:00:00.000Z',
    cohort: options?.cohort ?? 'guided-onboarding',
  };
  if (options?.stepIndex !== undefined) {
    return { ...base, stepIndex: options.stepIndex };
  }
  return base;
}

describe('emitTutorialEventNonBlocking', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('invokes sink asynchronously with the event and does not log on success', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const sink = vi.fn<(evt: TutorialTelemetryEvent) => void>();
    const event = makeEvent('tutorial_started', 'user-1');

    emitTutorialEventNonBlocking(event, sink);
    expect(sink).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(sink).toHaveBeenCalledTimes(1);
    });
    expect(sink).toHaveBeenCalledWith(event);
    expect(debugSpy).not.toHaveBeenCalled();
  });

  it('swallows synchronous errors thrown by sink and logs via console.debug', async () => {
    const boom = new Error('sync failure');
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const sink = vi.fn<(evt: TutorialTelemetryEvent) => void>(() => {
      throw boom;
    });
    const event = makeEvent('tutorial_started', 'user-1');

    expect(() => {
      emitTutorialEventNonBlocking(event, sink);
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(debugSpy).toHaveBeenCalledTimes(1);
    });
    expect(debugSpy).toHaveBeenCalledWith('Tutorial telemetry emit failed', boom);
  });

  it('swallows rejected promises returned by sink and logs via console.debug', async () => {
    const boom = new Error('async failure');
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const sink = vi.fn<(evt: TutorialTelemetryEvent) => Promise<void>>(() => Promise.reject(boom));
    const event = makeEvent('tutorial_completed', 'user-2');

    expect(() => {
      emitTutorialEventNonBlocking(event, sink);
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(debugSpy).toHaveBeenCalledTimes(1);
    });
    expect(debugSpy).toHaveBeenCalledWith('Tutorial telemetry emit failed', boom);
  });
});

describe('computeOnboardingFunnelReport', () => {
  it('returns zeroed metrics and null median when given no events', () => {
    const report = computeOnboardingFunnelReport([]);

    expect(report).toEqual({
      startedCount: 0,
      completedCount: 0,
      skippedCount: 0,
      completionRate: 0,
      skipRate: 0,
      perStepDropOff: [
        { stepIndex: 0, completedCount: 0, dropOffCount: 0, dropOffRate: 0 },
        { stepIndex: 1, completedCount: 0, dropOffCount: 0, dropOffRate: 0 },
        { stepIndex: 2, completedCount: 0, dropOffCount: 0, dropOffRate: 0 },
        { stepIndex: 3, completedCount: 0, dropOffCount: 0, dropOffRate: 0 },
        { stepIndex: 4, completedCount: 0, dropOffCount: 0, dropOffRate: 0 },
      ],
      medianTimeToFirstArtifactMs: null,
      activationComparison: {
        baselineUsers: 0,
        baselineActivated: 0,
        baselineRate: 0,
        postOnboardingUsers: 0,
        postOnboardingActivated: 0,
        postOnboardingRate: 0,
        liftDelta: 0,
      },
    });
  });

  it('supports custom totalSteps including zero steps', () => {
    const reportZero = computeOnboardingFunnelReport([], 0);
    expect(reportZero.perStepDropOff).toEqual([]);

    const events = [
      makeEvent('tutorial_started', 'u1'),
      makeEvent('step_completed', 'u1', { stepIndex: 0 }),
      makeEvent('step_completed', 'u1', { stepIndex: 1 }),
      makeEvent('step_completed', 'u1', { stepIndex: 2 }),
    ];
    const reportTwo = computeOnboardingFunnelReport(events, 2);
    expect(reportTwo.perStepDropOff).toEqual([
      { stepIndex: 0, completedCount: 1, dropOffCount: 0, dropOffRate: 0 },
      { stepIndex: 1, completedCount: 1, dropOffCount: 0, dropOffRate: 0 },
    ]);
  });

  it('deduplicates repeated replays per user and computes funnel rates and step drop-offs', () => {
    const events: TutorialTelemetryEvent[] = [
      // 4 users start (u1 replays start twice)
      makeEvent('tutorial_started', 'u1'),
      makeEvent('tutorial_started', 'u1'),
      makeEvent('tutorial_started', 'u2'),
      makeEvent('tutorial_started', 'u3'),
      makeEvent('tutorial_started', 'u4'),
      // step 0: u1 (x2), u2, u3 -> 3 completed, 1 dropped off (25%)
      makeEvent('step_completed', 'u1', { stepIndex: 0 }),
      makeEvent('step_completed', 'u1', { stepIndex: 0 }),
      makeEvent('step_completed', 'u2', { stepIndex: 0 }),
      makeEvent('step_completed', 'u3', { stepIndex: 0 }),
      // invalid stepIndex values ignored
      makeEvent('step_completed', 'u4'),
      makeEvent('step_completed', 'u4', { stepIndex: -1 }),
      makeEvent('step_completed', 'u4', { stepIndex: 1.5 }),
      makeEvent('step_completed', 'u4', { stepIndex: 5 }),
      // step 1: u1, u2 -> 2 completed, 1 dropped off (1/3)
      makeEvent('step_completed', 'u1', { stepIndex: 1 }),
      makeEvent('step_completed', 'u2', { stepIndex: 1 }),
      // step 2: u1 -> 1 completed, 1 dropped off (0.5)
      makeEvent('step_completed', 'u1', { stepIndex: 2 }),
      // step 3: u1 -> 1 completed, 0 dropped off (0)
      makeEvent('step_completed', 'u1', { stepIndex: 3 }),
      // step 4: u1 -> 1 completed, 0 dropped off (0)
      makeEvent('step_completed', 'u1', { stepIndex: 4 }),
      // completion & skip (replayed)
      makeEvent('tutorial_completed', 'u1'),
      makeEvent('tutorial_completed', 'u1'),
      makeEvent('tutorial_skipped', 'u4'),
      makeEvent('tutorial_skipped', 'u4'),
    ];

    const report = computeOnboardingFunnelReport(events);

    expect(report.startedCount).toBe(4);
    expect(report.completedCount).toBe(1);
    expect(report.skippedCount).toBe(1);
    expect(report.completionRate).toBeCloseTo(0.25);
    expect(report.skipRate).toBeCloseTo(0.25);
    expect(report.perStepDropOff).toEqual([
      { stepIndex: 0, completedCount: 3, dropOffCount: 1, dropOffRate: 0.25 },
      { stepIndex: 1, completedCount: 2, dropOffCount: 1, dropOffRate: 1 / 3 },
      { stepIndex: 2, completedCount: 1, dropOffCount: 1, dropOffRate: 0.5 },
      { stepIndex: 3, completedCount: 1, dropOffCount: 0, dropOffRate: 0 },
      { stepIndex: 4, completedCount: 1, dropOffCount: 0, dropOffRate: 0 },
    ]);
  });

  it('clamps step dropOffCount to zero when step completions exceed previous count', () => {
    const events = [
      makeEvent('tutorial_started', 'u1'),
      makeEvent('step_completed', 'u1', { stepIndex: 0 }),
      makeEvent('step_completed', 'u2', { stepIndex: 0 }),
    ];

    const report = computeOnboardingFunnelReport(events, 1);

    expect(report.perStepDropOff).toEqual([
      { stepIndex: 0, completedCount: 2, dropOffCount: 0, dropOffRate: 0 },
    ]);
  });

  it('computes odd and even medians for valid non-negative first_artifact_created durations', () => {
    const launch = '2026-12-26T10:00:00.000Z';

    const oddReport = computeOnboardingFunnelReport([
      makeEvent('first_artifact_created', 'u1', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:03:00.000Z',
      }),
      // earlier replay for u1 should win (120_000 ms)
      makeEvent('first_artifact_created', 'u1', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:02:00.000Z',
      }),
      // later replay for u1 should be ignored
      makeEvent('first_artifact_created', 'u1', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:10:00.000Z',
      }),
      makeEvent('first_artifact_created', 'u2', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:00:00.000Z',
      }),
      makeEvent('first_artifact_created', 'u3', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:05:00.000Z',
      }),
      // negative duration ignored
      makeEvent('first_artifact_created', 'u4', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T09:59:59.000Z',
      }),
      // invalid timestamps ignored
      makeEvent('first_artifact_created', 'u5', {
        firstLaunchAt: 'not-a-date',
        timestamp: '2026-12-26T10:01:00.000Z',
      }),
      makeEvent('first_artifact_created', 'u6', {
        firstLaunchAt: launch,
        timestamp: 'not-a-date',
      }),
    ]);

    expect(oddReport.medianTimeToFirstArtifactMs).toBe(120_000);

    const evenReport = computeOnboardingFunnelReport([
      makeEvent('first_artifact_created', 'u1', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:01:00.000Z',
      }),
      makeEvent('first_artifact_created', 'u2', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:03:00.000Z',
      }),
      makeEvent('first_artifact_created', 'u3', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:05:00.000Z',
      }),
      makeEvent('first_artifact_created', 'u4', {
        firstLaunchAt: launch,
        timestamp: '2026-12-26T10:09:00.000Z',
      }),
    ]);

    expect(evenReport.medianTimeToFirstArtifactMs).toBe(240_000);
  });

  it('compares pre-onboarding-baseline and guided-onboarding activation rates and lift delta', () => {
    const events: TutorialTelemetryEvent[] = [
      // baseline: 4 users, 1 activated (0.25)
      makeEvent('tutorial_started', 'b1', { cohort: 'pre-onboarding-baseline' }),
      makeEvent('first_real_workflow_started', 'b1', { cohort: 'pre-onboarding-baseline' }),
      makeEvent('first_real_workflow_started', 'b1', { cohort: 'pre-onboarding-baseline' }),
      makeEvent('tutorial_started', 'b2', { cohort: 'pre-onboarding-baseline' }),
      makeEvent('tutorial_started', 'b3', { cohort: 'pre-onboarding-baseline' }),
      makeEvent('tutorial_skipped', 'b4', { cohort: 'pre-onboarding-baseline' }),
      // guided: 4 users, 3 activated (0.75)
      makeEvent('tutorial_started', 'g1', { cohort: 'guided-onboarding' }),
      makeEvent('first_real_workflow_started', 'g1', { cohort: 'guided-onboarding' }),
      makeEvent('tutorial_completed', 'g2', { cohort: 'guided-onboarding' }),
      makeEvent('first_real_workflow_started', 'g2', { cohort: 'guided-onboarding' }),
      makeEvent('first_real_workflow_started', 'g3', { cohort: 'guided-onboarding' }),
      makeEvent('tutorial_started', 'g4', { cohort: 'guided-onboarding' }),
    ];

    const report = computeOnboardingFunnelReport(events);

    expect(report.activationComparison).toEqual({
      baselineUsers: 4,
      baselineActivated: 1,
      baselineRate: 0.25,
      postOnboardingUsers: 4,
      postOnboardingActivated: 3,
      postOnboardingRate: 0.75,
      liftDelta: 0.5,
    });
  });

  it('returns negative liftDelta when post-onboarding rate trails baseline rate', () => {
    const events: TutorialTelemetryEvent[] = [
      makeEvent('first_real_workflow_started', 'b1', { cohort: 'pre-onboarding-baseline' }),
      makeEvent('tutorial_started', 'g1', { cohort: 'guided-onboarding' }),
      makeEvent('tutorial_started', 'g2', { cohort: 'guided-onboarding' }),
      makeEvent('first_real_workflow_started', 'g1', { cohort: 'guided-onboarding' }),
    ];

    const report = computeOnboardingFunnelReport(events);

    expect(report.activationComparison.baselineRate).toBe(1);
    expect(report.activationComparison.postOnboardingRate).toBe(0.5);
    expect(report.activationComparison.liftDelta).toBe(-0.5);
  });
});
