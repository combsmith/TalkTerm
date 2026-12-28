import { type ReactElement, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  buildWritebackPreview,
  getDefaultWritebackType,
  sanitizeBranchName,
  type SessionOrigin,
  type WritebackTarget,
} from '../../../shared/types/domain/writeback';

type SelectableWritebackType = 'local-file' | 'pull-request' | 'ado-work-item';

export interface WritebackModalProps {
  content: string;
  defaultOrigin: SessionOrigin;
  workspacePath: string;
  initialAdoWorkItemId?: string;
  initialAdoProject?: string;
  isSubmitting?: boolean;
  errorMessage?: string | null;
  onConfirm: (target: WritebackTarget) => void | Promise<void>;
  onCancel: () => void;
}

const DEFAULT_OUTPUT_FILE = 'talkterm-output.md';
const DEFAULT_PR_TITLE = 'Add TalkTerm output';

const TAB_OPTIONS: ReadonlyArray<{
  readonly type: SelectableWritebackType;
  readonly label: string;
}> = [
  { type: 'local-file', label: 'Local File' },
  { type: 'pull-request', label: 'Open Pull Request' },
  { type: 'ado-work-item', label: 'Azure DevOps Work Item' },
];

function suggestTitleFromContent(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line !== '');
  if (firstLine === undefined) {
    return DEFAULT_PR_TITLE;
  }
  return firstLine.slice(0, 80);
}

function toSelectableType(defaultType: WritebackTarget['type']): SelectableWritebackType {
  if (defaultType === 'pull-request' || defaultType === 'ado-work-item') {
    return defaultType;
  }
  return 'local-file';
}

export function WritebackModal({
  content,
  defaultOrigin,
  workspacePath,
  initialAdoWorkItemId,
  initialAdoProject,
  isSubmitting = false,
  errorMessage = null,
  onConfirm,
  onCancel,
}: WritebackModalProps): ReactElement {
  const titleId = useId();
  const filePathId = useId();
  const branchNameId = useId();
  const prTitleId = useId();
  const workItemIdInputId = useId();
  const projectInputId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);

  const suggestedTitle = useMemo(() => suggestTitleFromContent(content), [content]);
  const [selectedType, setSelectedType] = useState<SelectableWritebackType>(() =>
    toSelectableType(getDefaultWritebackType(defaultOrigin)),
  );
  const [filePath, setFilePath] = useState(DEFAULT_OUTPUT_FILE);
  const [branchName, setBranchName] = useState(
    () => `talkterm/${sanitizeBranchName(suggestedTitle)}`,
  );
  const [prTitle, setPrTitle] = useState(suggestedTitle);
  const [workItemId, setWorkItemId] = useState(initialAdoWorkItemId ?? '');
  const [project, setProject] = useState(initialAdoProject ?? '');

  useEffect(() => {
    const primary = primaryButtonRef.current;
    if (primary !== null && !primary.disabled) {
      primary.focus();
      return;
    }
    const activeTab = dialogRef.current?.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-selected="true"]:not(:disabled)',
    );
    activeTab?.focus();
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !isSubmitting) {
        onCancel();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isSubmitting, onCancel]);

  const currentTarget: WritebackTarget = useMemo(() => {
    switch (selectedType) {
      case 'local-file':
        return { type: 'local-file', filePath: filePath.trim() };
      case 'pull-request':
        return {
          type: 'pull-request',
          repoPath: workspacePath,
          branchName: branchName.trim(),
          prTitle: prTitle.trim(),
        };
      case 'ado-work-item':
        return {
          type: 'ado-work-item',
          workItemId: workItemId.trim(),
          project: project.trim(),
        };
    }
  }, [selectedType, filePath, workspacePath, branchName, prTitle, workItemId, project]);

  const preview = useMemo(
    () => buildWritebackPreview(currentTarget, content),
    [currentTarget, content],
  );

  const isSubmitDisabled =
    (currentTarget.type === 'local-file' && currentTarget.filePath === '') ||
    (currentTarget.type === 'pull-request' &&
      (currentTarget.branchName === '' || currentTarget.prTitle === '')) ||
    (currentTarget.type === 'ado-work-item' &&
      (currentTarget.workItemId === '' || currentTarget.project === ''));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex w-full max-w-xl flex-col gap-4 rounded-2xl border border-primary/60 bg-surface-muted p-6 text-text-on-dark shadow-xl"
      >
        <div className="flex flex-col gap-1">
          <h2 id={titleId} className="text-title text-text-on-dark">
            {preview.heading}
          </h2>
          <p className="text-small text-text-muted-on-dark">
            Choose where to save or send this output and review the preview before confirming.
          </p>
        </div>

        <div role="tablist" aria-label="Writeback destination" className="flex flex-wrap gap-2">
          {TAB_OPTIONS.map((option) => {
            const isSelected = selectedType === option.type;
            return (
              <button
                key={option.type}
                type="button"
                role="tab"
                aria-selected={isSelected}
                disabled={isSubmitting}
                onClick={() => {
                  setSelectedType(option.type);
                }}
                className={`min-h-8 min-w-8 rounded-lg px-3 py-2 text-small font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  isSelected
                    ? 'bg-primary text-white'
                    : 'border border-text-muted-on-dark/40 text-text-on-dark hover:border-text-on-dark'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-col gap-3">
          {selectedType === 'local-file' && (
            <label htmlFor={filePathId} className="flex flex-col gap-1 text-small">
              <span className="font-medium text-text-on-dark">File path</span>
              <input
                id={filePathId}
                type="text"
                value={filePath}
                disabled={isSubmitting}
                onChange={(event) => {
                  setFilePath(event.target.value);
                }}
                className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-stage-bg px-3 py-2 text-body text-text-on-dark disabled:cursor-not-allowed disabled:opacity-50"
              />
            </label>
          )}

          {selectedType === 'pull-request' && (
            <>
              <label htmlFor={branchNameId} className="flex flex-col gap-1 text-small">
                <span className="font-medium text-text-on-dark">Branch name</span>
                <input
                  id={branchNameId}
                  type="text"
                  value={branchName}
                  disabled={isSubmitting}
                  onChange={(event) => {
                    setBranchName(event.target.value);
                  }}
                  className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-stage-bg px-3 py-2 text-body text-text-on-dark disabled:cursor-not-allowed disabled:opacity-50"
                />
              </label>
              <label htmlFor={prTitleId} className="flex flex-col gap-1 text-small">
                <span className="font-medium text-text-on-dark">Pull request title</span>
                <input
                  id={prTitleId}
                  type="text"
                  value={prTitle}
                  disabled={isSubmitting}
                  onChange={(event) => {
                    setPrTitle(event.target.value);
                  }}
                  className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-stage-bg px-3 py-2 text-body text-text-on-dark disabled:cursor-not-allowed disabled:opacity-50"
                />
              </label>
            </>
          )}

          {selectedType === 'ado-work-item' && (
            <>
              <label htmlFor={workItemIdInputId} className="flex flex-col gap-1 text-small">
                <span className="font-medium text-text-on-dark">Work item ID</span>
                <input
                  id={workItemIdInputId}
                  type="text"
                  value={workItemId}
                  disabled={isSubmitting}
                  onChange={(event) => {
                    setWorkItemId(event.target.value);
                  }}
                  className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-stage-bg px-3 py-2 text-body text-text-on-dark disabled:cursor-not-allowed disabled:opacity-50"
                />
              </label>
              <label htmlFor={projectInputId} className="flex flex-col gap-1 text-small">
                <span className="font-medium text-text-on-dark">Project</span>
                <input
                  id={projectInputId}
                  type="text"
                  value={project}
                  disabled={isSubmitting}
                  onChange={(event) => {
                    setProject(event.target.value);
                  }}
                  className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-stage-bg px-3 py-2 text-body text-text-on-dark disabled:cursor-not-allowed disabled:opacity-50"
                />
              </label>
              <p className="text-caption text-text-muted-on-dark">
                Automatic Azure DevOps updates require a connected MCP integration. You can also
                switch to Local File or Open Pull Request.
              </p>
            </>
          )}
        </div>

        <section
          aria-label="Preview"
          className="flex flex-col gap-2 rounded-xl border border-text-muted-on-dark/20 bg-stage-bg p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-text-muted-on-dark">
            <span className="font-medium text-text-on-dark">{preview.locationLabel}</span>
            <span>{String(preview.byteSize)} bytes</span>
          </div>
          <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-sans text-small text-text-muted-on-dark">
            {preview.contentPreview}
          </pre>
        </section>

        {errorMessage !== null && errorMessage !== '' && (
          <div
            role="alert"
            className="rounded-lg border border-danger/60 bg-danger/10 px-3 py-2 text-small text-danger"
          >
            {errorMessage}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onCancel}
            className="min-h-8 min-w-8 rounded-xl border border-text-muted-on-dark/40 px-4 py-2 text-small font-medium text-text-on-dark transition-colors hover:border-text-on-dark disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            ref={primaryButtonRef}
            type="button"
            disabled={isSubmitDisabled || isSubmitting}
            aria-busy={isSubmitting}
            onClick={() => {
              void onConfirm(currentTarget);
            }}
            className="min-h-8 min-w-8 rounded-xl bg-primary px-4 py-2 text-body font-semibold text-white transition-colors hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-50"
          >
            {preview.primaryActionLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
