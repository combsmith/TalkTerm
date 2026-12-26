import { type ReactElement, useEffect, useId, useRef, useState } from 'react';
import {
  summarizeFindingsForUser,
  type WorkspaceTrustAssessment,
  type WorkspaceTrustDecision,
} from '../../../shared/types/domain/workspace-trust';

export interface WorkspaceTrustDialogProps {
  assessment: WorkspaceTrustAssessment;
  onDecision: (decision: WorkspaceTrustDecision) => void;
}

export function WorkspaceTrustDialog({
  assessment,
  onDecision,
}: WorkspaceTrustDialogProps): ReactElement {
  const [showDetails, setShowDetails] = useState(false);
  const titleId = useId();
  const detailsId = useId();
  const ignoreButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const summary = summarizeFindingsForUser(assessment.findings);
  const hasCommandExecution = assessment.findings.some((finding) => finding.executesCommands);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ignoreButtonRef.current?.focus();
    return () => {
      if (previouslyFocused?.isConnected === true) {
        previouslyFocused.focus();
      }
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        onDecision('ignore');
        return;
      }
      if (event.key !== 'Tab' || dialogRef.current === null) {
        return;
      }
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) {
        return;
      }
      const active = document.activeElement;
      const isInside = active instanceof Node && dialogRef.current.contains(active);
      if (event.shiftKey) {
        if (!isInside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!isInside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onDecision]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`flex w-full max-w-lg flex-col gap-4 rounded-2xl border bg-surface-muted p-6 text-text-on-dark shadow-xl ${
          hasCommandExecution ? 'border-danger' : 'border-primary/60'
        }`}
      >
        <div className="flex flex-col gap-2">
          <h2 id={titleId} className="text-title text-text-on-dark">
            This folder has AI instructions
          </h2>
          <p className="text-body text-text-muted-on-dark">{summary}</p>
        </div>

        <div className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={showDetails}
            aria-controls={detailsId}
            onClick={() => {
              setShowDetails((prev) => !prev);
            }}
            className="self-start text-small font-medium text-primary hover:text-primary-light"
          >
            {showDetails ? 'Hide details' : 'Show me'}
          </button>

          {showDetails && (
            <ul
              id={detailsId}
              className="flex max-h-48 flex-col gap-2 overflow-y-auto rounded-xl bg-stage-bg p-3"
            >
              {assessment.findings.map((finding) => (
                <li key={finding.filePath} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-small font-semibold text-text-on-dark">
                      {finding.relativePath}
                    </span>
                    {finding.executesCommands && (
                      <span className="rounded-full border border-danger px-2 py-0.5 text-caption font-medium text-danger">
                        Can run commands
                      </span>
                    )}
                  </div>
                  <p className="text-caption text-text-muted-on-dark">{finding.plainSummary}</p>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-col gap-2 pt-2">
          <button
            ref={ignoreButtonRef}
            type="button"
            onClick={() => {
              onDecision('ignore');
            }}
            className="w-full rounded-xl bg-primary px-4 py-3 text-body font-semibold text-white transition-colors hover:bg-primary-dark"
          >
            Ignore these instructions (Recommended)
          </button>
          <button
            type="button"
            onClick={() => {
              onDecision('trust');
            }}
            className="w-full rounded-xl border border-text-muted-on-dark/40 px-4 py-2.5 text-small font-medium text-text-on-dark transition-colors hover:border-text-on-dark"
          >
            Trust and load folder instructions
          </button>
        </div>
      </div>
    </div>
  );
}
