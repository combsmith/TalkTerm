import type { ReactElement } from 'react';

interface DocumentViewProps {
  markdown: string;
  filePath?: string;
  onDismiss?: () => void;
  onSendTo?: (markdown: string) => void;
}

export function DocumentView({
  markdown,
  filePath,
  onDismiss,
  onSendTo,
}: DocumentViewProps): ReactElement {
  return (
    <div className="flex h-full flex-col overflow-y-auto p-4">
      {(onSendTo !== undefined || onDismiss !== undefined) && (
        <div className="mb-2 flex items-center justify-end gap-2">
          {onSendTo !== undefined && (
            <button
              type="button"
              aria-label="Send to external destination or file"
              className="min-h-8 rounded-lg border border-primary/60 px-3 py-1 text-caption font-medium text-text-on-dark transition-colors hover:border-primary hover:bg-primary/20"
              onClick={() => {
                onSendTo(markdown);
              }}
            >
              Send to...
            </button>
          )}
          {onDismiss !== undefined && (
            <button
              type="button"
              className="min-h-8 text-caption text-text-muted-on-dark hover:text-text-on-dark"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          )}
        </div>
      )}
      <div className="prose prose-invert max-w-none text-text-on-dark">
        <pre className="whitespace-pre-wrap text-body">{markdown}</pre>
      </div>
      {filePath !== undefined && (
        <div className="mt-4 border-t border-surface-muted pt-3">
          <span className="text-caption text-text-muted-on-dark">Saved to: {filePath}</span>
        </div>
      )}
    </div>
  );
}
