import { useState, type ReactElement } from 'react';
import {
  AUDIT_ACTION_TYPES,
  summariseAuditEntries,
  type AuditEntry,
  type AuditOutcome,
} from '../../../shared/types/domain/audit-entry';

interface AuditLogProps {
  entries: AuditEntry[];
  onClose?: () => void;
  onRefresh?: () => void;
}

const OUTCOME_FILTERS: readonly ('all' | AuditOutcome)[] = [
  'all',
  'success',
  'failure',
  'cancelled',
];

function getOutcomeClassName(outcome: AuditOutcome): string {
  switch (outcome) {
    case 'success':
      return 'text-semantic-success';
    case 'failure':
      return 'text-danger';
    case 'cancelled':
      return 'text-text-muted-on-dark';
  }
}

export function AuditLog({ entries, onClose, onRefresh }: AuditLogProps): ReactElement {
  const [filter, setFilter] = useState<'all' | AuditOutcome>('all');

  const rows = summariseAuditEntries(entries).map((receipt, index) => ({
    receipt,
    userIntent: entries[index]?.userIntent ?? '',
  }));
  const filtered = filter === 'all' ? rows : rows.filter((row) => row.receipt.outcome === filter);

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-subtitle text-text-on-dark">Action History</h2>
        <div className="flex items-center gap-2">
          {onRefresh !== undefined && (
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh action history"
              className="min-h-8 min-w-8 rounded-md bg-surface-muted px-3 text-caption text-text-on-dark transition-colors hover:bg-primary hover:text-white"
            >
              Refresh
            </button>
          )}
          {onClose !== undefined && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close action history"
              className="min-h-8 min-w-8 rounded-md bg-surface-muted px-3 text-caption text-text-on-dark transition-colors hover:bg-primary hover:text-white"
            >
              Close
            </button>
          )}
        </div>
      </div>

      <div className="flex gap-2">
        {OUTCOME_FILTERS.map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={filter === f}
            onClick={() => {
              setFilter(f);
            }}
            className={`rounded-full px-3 py-1 text-caption transition-colors ${
              filter === f
                ? 'bg-primary text-white'
                : 'bg-surface-muted text-text-muted-on-dark hover:text-text-on-dark'
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-2 overflow-y-auto">
        {filtered.length === 0 ? (
          <p
            role="status"
            className="rounded-md bg-surface-muted p-4 text-small text-text-muted-on-dark"
          >
            {entries.length === 0
              ? 'No actions recorded in this session yet.'
              : 'No actions match this filter.'}
          </p>
        ) : (
          filtered.map(({ receipt, userIntent }) => {
            const showIntent =
              userIntent.length > 0 &&
              userIntent !== receipt.summary &&
              receipt.actionType !== AUDIT_ACTION_TYPES.AGENT_TOOL_FAILED;
            return (
              <div
                key={receipt.id}
                className="flex flex-col gap-1 rounded-md bg-surface-muted p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex-1 text-small text-text-on-dark">{receipt.summary}</span>
                  <span className={`shrink-0 text-caption ${getOutcomeClassName(receipt.outcome)}`}>
                    {receipt.outcome}
                  </span>
                </div>
                {receipt.detail !== undefined && (
                  <span className="text-caption text-text-muted-on-dark">{receipt.detail}</span>
                )}
                {showIntent && (
                  <span className="truncate text-caption text-text-muted-on-dark">
                    {userIntent}
                  </span>
                )}
                <div className="flex items-center gap-2 text-caption text-text-muted-on-dark">
                  <span className="shrink-0">{receipt.timestamp}</span>
                  <span className="shrink-0 font-mono text-primary">{receipt.actionType}</span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
