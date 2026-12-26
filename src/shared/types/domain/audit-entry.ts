export type AuditOutcome = 'success' | 'failure' | 'cancelled';

export const AUDIT_ACTION_TYPES = {
  USER_MESSAGE: 'user:message',
  AGENT_RESPONSE: 'agent:response',
  AGENT_TOOL_REQUESTED: 'agent:tool-requested',
  AGENT_TOOL_APPROVED: 'agent:tool-approved',
  AGENT_TOOL_DENIED: 'agent:tool-denied',
  AGENT_TOOL_COMPLETED: 'agent:tool-completed',
  AGENT_TOOL_FAILED: 'agent:tool-failed',
  SESSION_CANCELLED: 'session:cancelled',
  AGENT_BUDGET_STOPPED: 'agent:budget-stopped',
  SECURITY_WORKSPACE_TRUSTED: 'security:workspace-trusted',
  SECURITY_WORKSPACE_CONFIG_IGNORED: 'security:workspace-config-ignored',
} as const;

export type AuditActionType = (typeof AUDIT_ACTION_TYPES)[keyof typeof AUDIT_ACTION_TYPES];

export interface AuditEntry {
  readonly id?: number;
  readonly sessionId: string;
  readonly timestamp: string;
  readonly actionType: string;
  readonly outcome: AuditOutcome;
  readonly userIntent: string;
  readonly details: Record<string, unknown>;
}

export interface ActionReceipt {
  readonly id: string;
  readonly timestamp: string;
  readonly actionType: string;
  readonly outcome: AuditOutcome;
  readonly summary: string;
  readonly detail?: string;
}

const MAX_TARGET_LENGTH = 80;

export function createAuditEntry(
  sessionId: string,
  actionType: string,
  outcome: AuditOutcome,
  userIntent: string,
  details?: Record<string, unknown>,
): AuditEntry {
  return {
    sessionId,
    timestamp: new Date().toISOString(),
    actionType,
    outcome,
    userIntent,
    details: details ?? {},
  };
}

function truncateText(value: string): string {
  if (value.length <= MAX_TARGET_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_TARGET_LENGTH - 3)}...`;
}

function readNonEmptyString(details: Record<string, unknown>, key: string): string | undefined {
  const value = details[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readFiniteNumber(details: Record<string, unknown>, key: string): number | undefined {
  const value = details[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatToolSummary(verb: string, details: Record<string, unknown>): string {
  const toolName = readNonEmptyString(details, 'toolName') ?? 'action';
  const target = readNonEmptyString(details, 'target');
  return target !== undefined
    ? `${verb} ${toolName} on ${truncateText(target)}`
    : `${verb} ${toolName}`;
}

function formatWorkspaceSummary(verb: string, details: Record<string, unknown>): string {
  const workspacePath = readNonEmptyString(details, 'workspacePath');
  return workspacePath !== undefined
    ? `${verb} folder AI configuration in ${truncateText(workspacePath)}`
    : `${verb} folder AI configuration`;
}

function formatReceiptSummary(entry: AuditEntry): string {
  switch (entry.actionType) {
    case AUDIT_ACTION_TYPES.USER_MESSAGE:
      return 'You sent a message';
    case AUDIT_ACTION_TYPES.AGENT_RESPONSE:
      return 'Assistant responded';
    case AUDIT_ACTION_TYPES.AGENT_TOOL_REQUESTED:
      return formatToolSummary('Requested', entry.details);
    case AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED: {
      const decisionSource = readNonEmptyString(entry.details, 'decisionSource');
      if (decisionSource === 'workspace-read') {
        const target = readNonEmptyString(entry.details, 'target');
        return target !== undefined
          ? `Read ${truncateText(target)} (auto-allowed inside project)`
          : 'Read inside project (auto-allowed)';
      }
      return formatToolSummary('Approved', entry.details);
    }
    case AUDIT_ACTION_TYPES.AGENT_TOOL_DENIED:
      return formatToolSummary('Declined', entry.details);
    case AUDIT_ACTION_TYPES.AGENT_TOOL_COMPLETED:
      return formatToolSummary('Finished', entry.details);
    case AUDIT_ACTION_TYPES.AGENT_TOOL_FAILED: {
      const toolName = readNonEmptyString(entry.details, 'toolName') ?? 'Action';
      return `${toolName} could not complete`;
    }
    case AUDIT_ACTION_TYPES.SESSION_CANCELLED:
      return 'Action stopped by user';
    case AUDIT_ACTION_TYPES.AGENT_BUDGET_STOPPED:
      return 'Stopped after reaching the session cost budget';
    case AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_TRUSTED:
      return formatWorkspaceSummary('Trusted', entry.details);
    case AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_CONFIG_IGNORED:
      return formatWorkspaceSummary('Ignored', entry.details);
    default:
      return entry.userIntent.trim().length > 0 ? entry.userIntent : entry.actionType;
  }
}

function formatReceiptDetail(details: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  const findingCount = readFiniteNumber(details, 'findingCount');
  if (findingCount !== undefined) {
    parts.push(
      findingCount === 1
        ? '1 configuration item flagged'
        : `${String(findingCount)} configuration items flagged`,
    );
  }
  const charLength = readFiniteNumber(details, 'charLength');
  if (charLength !== undefined) {
    parts.push(charLength === 1 ? '1 character' : `${String(charLength)} characters`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function summariseAuditEntries(entries: readonly AuditEntry[]): ActionReceipt[] {
  return entries.map((entry, index) => {
    const id =
      entry.id !== undefined
        ? String(entry.id)
        : `${entry.timestamp}-${entry.actionType}-${String(index)}`;
    const detail = formatReceiptDetail(entry.details);
    const receipt: ActionReceipt = {
      id,
      timestamp: entry.timestamp,
      actionType: entry.actionType,
      outcome: entry.outcome,
      summary: formatReceiptSummary(entry),
    };
    return detail !== undefined ? { ...receipt, detail } : receipt;
  });
}
