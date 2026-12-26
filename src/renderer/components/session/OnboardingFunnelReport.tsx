import { useEffect, useId, useRef, type ReactElement } from 'react';
import {
  computeOnboardingFunnelReport,
  type TutorialTelemetryEvent,
} from '../../../shared/types/domain/tutorial-telemetry';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface OnboardingFunnelReportProps {
  events: readonly TutorialTelemetryEvent[];
  onClose: () => void;
}

function formatPercent(rate: number): string {
  return `${String(Math.round(rate * 100))}%`;
}

function formatLiftDelta(delta: number): string {
  const points = Math.round(delta * 100);
  const prefix = points > 0 ? '+' : '';
  return `${prefix}${String(points)} pp`;
}

function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null) {
    return '—';
  }
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) {
    return `${String(totalSeconds)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes)}m ${String(seconds)}s`;
}

export function OnboardingFunnelReport({
  events,
  onClose,
}: OnboardingFunnelReportProps): ReactElement {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const report = computeOnboardingFunnelReport(events);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    return () => {
      if (previouslyFocused?.isConnected === true) {
        previouslyFocused.focus();
      }
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const dialog = dialogRef.current;
      if (dialog === null) {
        return;
      }
      const focusables = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (first === undefined || last === undefined) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex w-full max-w-xl flex-col gap-5 rounded-2xl border border-text-muted-on-dark/40 bg-surface-muted p-6 text-text-on-dark shadow-xl"
      >
        <div className="flex items-center justify-between gap-4">
          <h2 id={titleId} className="text-title text-text-on-dark">
            Onboarding Metrics
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="rounded-lg border border-text-muted-on-dark/40 px-3 py-1.5 text-caption font-medium text-text-on-dark transition-colors hover:border-primary"
          >
            Close
          </button>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-xl bg-stage-bg p-3">
            <p className="text-caption text-text-muted-on-dark">Completion rate</p>
            <p className="text-subtitle font-semibold text-text-on-dark">
              {formatPercent(report.completionRate)}
            </p>
            <p className="text-caption text-text-muted-on-dark">
              {String(report.completedCount)} / {String(report.startedCount)} started
            </p>
          </div>
          <div className="rounded-xl bg-stage-bg p-3">
            <p className="text-caption text-text-muted-on-dark">Skip rate</p>
            <p className="text-subtitle font-semibold text-text-on-dark">
              {formatPercent(report.skipRate)}
            </p>
            <p className="text-caption text-text-muted-on-dark">
              {String(report.skippedCount)} / {String(report.startedCount)} skipped
            </p>
          </div>
          <div className="rounded-xl bg-stage-bg p-3">
            <p className="text-caption text-text-muted-on-dark">Median time to artifact</p>
            <p className="text-subtitle font-semibold text-text-on-dark">
              {formatDurationMs(report.medianTimeToFirstArtifactMs)}
            </p>
          </div>
        </div>

        <section className="flex flex-col gap-2">
          <h3 className="text-small font-semibold text-text-on-dark">Per-step drop-off</h3>
          <ul className="flex flex-col gap-2">
            {report.perStepDropOff.map((entry) => {
              const dropOffPct = Math.round(entry.dropOffRate * 100);
              return (
                <li key={entry.stepIndex} className="flex flex-col gap-1">
                  <div className="flex items-center justify-between text-caption">
                    <span className="text-text-on-dark">Step {String(entry.stepIndex + 1)}</span>
                    <span className="text-text-muted-on-dark">
                      {String(entry.completedCount)} completed · {String(entry.dropOffCount)}{' '}
                      dropped ({String(dropOffPct)}%)
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-stage-bg">
                    <div
                      className="h-full rounded-full bg-primary transition-all"
                      style={{ width: `${String(dropOffPct)}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="flex flex-col gap-2 rounded-xl bg-stage-bg p-4">
          <h3 className="text-small font-semibold text-text-on-dark">
            Activation: Baseline vs Post-onboarding
          </h3>
          <div className="grid grid-cols-3 gap-3 text-caption">
            <div>
              <p className="text-text-muted-on-dark">Baseline</p>
              <p className="text-body font-semibold text-text-on-dark">
                {formatPercent(report.activationComparison.baselineRate)}
              </p>
              <p className="text-text-muted-on-dark">
                {String(report.activationComparison.baselineActivated)} /{' '}
                {String(report.activationComparison.baselineUsers)} users
              </p>
            </div>
            <div>
              <p className="text-text-muted-on-dark">Post-onboarding</p>
              <p className="text-body font-semibold text-text-on-dark">
                {formatPercent(report.activationComparison.postOnboardingRate)}
              </p>
              <p className="text-text-muted-on-dark">
                {String(report.activationComparison.postOnboardingActivated)} /{' '}
                {String(report.activationComparison.postOnboardingUsers)} users
              </p>
            </div>
            <div>
              <p className="text-text-muted-on-dark">Lift delta</p>
              <p className="text-body font-semibold text-primary">
                {formatLiftDelta(report.activationComparison.liftDelta)}
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
