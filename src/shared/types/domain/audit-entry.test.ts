import { describe, it, expect } from 'vitest';
import {
  AUDIT_ACTION_TYPES,
  createAuditEntry,
  summariseAuditEntries,
  type AuditEntry,
} from './audit-entry';

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    sessionId: 'sess-1',
    timestamp: '2026-12-26T04:00:00.000Z',
    actionType: 'tool:bash',
    outcome: 'success',
    userIntent: 'run tests',
    details: {},
    ...overrides,
  };
}

describe('createAuditEntry', () => {
  it('creates an entry with all fields', () => {
    const entry = createAuditEntry('sess-1', 'tool:bash', 'success', 'run tests');
    expect(entry.sessionId).toBe('sess-1');
    expect(entry.actionType).toBe('tool:bash');
    expect(entry.outcome).toBe('success');
    expect(entry.userIntent).toBe('run tests');
    expect(entry.details).toEqual({});
  });

  it('uses ISO 8601 timestamp', () => {
    const entry = createAuditEntry('sess-1', 'tool:edit', 'success', 'edit file');
    expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('includes optional details', () => {
    const entry = createAuditEntry('sess-1', 'user:approve', 'success', 'approve plan', {
      planId: 'plan-1',
    });
    expect(entry.details).toEqual({ planId: 'plan-1' });
  });
});

describe('AUDIT_ACTION_TYPES', () => {
  it('defines all canonical audit action type strings', () => {
    expect(AUDIT_ACTION_TYPES).toEqual({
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
    });
  });
});

describe('summariseAuditEntries', () => {
  it('returns an empty array when given no entries', () => {
    expect(summariseAuditEntries([])).toEqual([]);
  });

  it('uses numeric entry id as string when present, including zero', () => {
    const [first, second] = summariseAuditEntries([makeEntry({ id: 0 }), makeEntry({ id: 42 })]);
    expect(first?.id).toBe('0');
    expect(second?.id).toBe('42');
  });

  it('generates deterministic unique fallback ids when entries lack ids and share timestamp and actionType', () => {
    const shared = makeEntry({
      timestamp: '2026-12-26T04:00:00.000Z',
      actionType: AUDIT_ACTION_TYPES.USER_MESSAGE,
    });
    const [first, second] = summariseAuditEntries([shared, shared]);
    expect(first?.id).toBe('2026-12-26T04:00:00.000Z-user:message-0');
    expect(second?.id).toBe('2026-12-26T04:00:00.000Z-user:message-1');
    expect(first?.id).not.toBe(second?.id);
  });

  it('summarises user:message and agent:response with optional charLength detail', () => {
    const [userMsg, userMsgNoDetail, agentMsg, agentMsgSingular] = summariseAuditEntries([
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.USER_MESSAGE,
        details: { charLength: 24 },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.USER_MESSAGE,
        details: { charLength: '24' },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_RESPONSE,
        details: { charLength: Number.NaN },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_RESPONSE,
        details: { charLength: 1 },
      }),
    ]);

    expect(userMsg?.summary).toBe('You sent a message');
    expect(userMsg?.detail).toBe('24 characters');
    expect(userMsgNoDetail?.summary).toBe('You sent a message');
    expect(userMsgNoDetail).not.toHaveProperty('detail');
    expect(agentMsg?.summary).toBe('Assistant responded');
    expect(agentMsg).not.toHaveProperty('detail');
    expect(agentMsgSingular?.detail).toBe('1 character');
  });

  it('summarises agent:tool-approved for auto-allowed workspace reads and manual approvals', () => {
    const [autoRead, autoReadNoTarget, approvedWithTarget, approvedNoTarget, approvedBlankTool] =
      summariseAuditEntries([
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED,
          details: {
            toolName: 'Read',
            target: '  src/app.ts  ',
            decisionSource: 'workspace-read',
          },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED,
          details: {
            toolName: 'Read',
            target: '   ',
            decisionSource: 'workspace-read',
          },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED,
          details: {
            toolName: 'Edit',
            target: 'README.md',
            decisionSource: 'user',
          },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED,
          details: {
            toolName: 'Bash',
          },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED,
          details: {
            toolName: '   ',
            target: 123,
          },
        }),
      ]);

    expect(autoRead?.summary).toBe('Read src/app.ts (auto-allowed inside project)');
    expect(autoReadNoTarget?.summary).toBe('Read inside project (auto-allowed)');
    expect(approvedWithTarget?.summary).toBe('Approved Edit on README.md');
    expect(approvedNoTarget?.summary).toBe('Approved Bash');
    expect(approvedBlankTool?.summary).toBe('Approved action');
  });

  it('summarises tool request, denial, and completion with and without targets', () => {
    const [reqTarget, reqNoTarget, deniedTarget, deniedNoTarget, doneTarget, doneNoTarget] =
      summariseAuditEntries([
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_REQUESTED,
          details: { toolName: 'Bash', target: 'npm test' },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_REQUESTED,
          details: {},
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_DENIED,
          outcome: 'cancelled',
          details: { toolName: 'Write', target: 'notes.md' },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_DENIED,
          outcome: 'cancelled',
          details: { toolName: 42 },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_COMPLETED,
          details: { toolName: 'Edit', target: 'notes.md' },
        }),
        makeEntry({
          actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_COMPLETED,
          details: { toolName: '' },
        }),
      ]);

    expect(reqTarget?.summary).toBe('Requested Bash on npm test');
    expect(reqNoTarget?.summary).toBe('Requested action');
    expect(deniedTarget?.summary).toBe('Declined Write on notes.md');
    expect(deniedNoTarget?.summary).toBe('Declined action');
    expect(doneTarget?.summary).toBe('Finished Edit on notes.md');
    expect(doneNoTarget?.summary).toBe('Finished action');
  });

  it('never exposes raw tool errors, stdout, stderr, or stack traces for agent:tool-failed', () => {
    const [withTool, withoutTool] = summariseAuditEntries([
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_FAILED,
        outcome: 'failure',
        userIntent: 'Error: EACCES permission denied\n  at fs.openSync',
        details: {
          toolName: 'Bash',
          stdout: 'secret stdout output',
          stderr: 'fatal: repository corrupted',
          error: 'Command failed with exit code 128',
          stack: 'Error: boom\n    at run (/app/index.js:12:4)',
        },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_FAILED,
        outcome: 'failure',
        userIntent: 'raw error text',
        details: {
          stderr: 'sensitive stderr',
        },
      }),
    ]);

    expect(withTool?.summary).toBe('Bash could not complete');
    expect(withTool).not.toHaveProperty('detail');
    expect(withoutTool?.summary).toBe('Action could not complete');
    expect(withoutTool).not.toHaveProperty('detail');

    const serialized = JSON.stringify([withTool, withoutTool]);
    expect(serialized).not.toContain('EACCES');
    expect(serialized).not.toContain('secret stdout');
    expect(serialized).not.toContain('fatal:');
    expect(serialized).not.toContain('exit code 128');
    expect(serialized).not.toContain('/app/index.js');
    expect(serialized).not.toContain('sensitive stderr');
    expect(serialized).not.toContain('raw error text');
  });

  it('summarises session cancellation and budget stops', () => {
    const [cancelled, budgetStopped] = summariseAuditEntries([
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SESSION_CANCELLED,
        outcome: 'cancelled',
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_BUDGET_STOPPED,
        outcome: 'cancelled',
      }),
    ]);

    expect(cancelled?.summary).toBe('Action stopped by user');
    expect(budgetStopped?.summary).toBe('Stopped after reaching the session cost budget');
  });

  it('summarises workspace trust and config ignored events with optional findingCount detail', () => {
    const [trusted, trustedNoPath, ignoredOne, ignoredMany, ignoredNoPath] = summariseAuditEntries([
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_TRUSTED,
        details: { workspacePath: '/Users/demo/project' },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_TRUSTED,
        details: {},
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_CONFIG_IGNORED,
        details: { workspacePath: '/Users/demo/untrusted', findingCount: 1 },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_CONFIG_IGNORED,
        details: { workspacePath: '/Users/demo/untrusted', findingCount: 3 },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_CONFIG_IGNORED,
        details: { findingCount: '3' },
      }),
    ]);

    expect(trusted?.summary).toBe('Trusted folder AI configuration in /Users/demo/project');
    expect(trusted).not.toHaveProperty('detail');
    expect(trustedNoPath?.summary).toBe('Trusted folder AI configuration');
    expect(ignoredOne?.summary).toBe('Ignored folder AI configuration in /Users/demo/untrusted');
    expect(ignoredOne?.detail).toBe('1 configuration item flagged');
    expect(ignoredMany?.detail).toBe('3 configuration items flagged');
    expect(ignoredNoPath?.summary).toBe('Ignored folder AI configuration');
    expect(ignoredNoPath).not.toHaveProperty('detail');
  });

  it('combines findingCount and charLength details when both are finite numbers', () => {
    const [receipt] = summariseAuditEntries([
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_CONFIG_IGNORED,
        details: { findingCount: 2, charLength: 10 },
      }),
    ]);

    expect(receipt?.detail).toBe('2 configuration items flagged · 10 characters');
  });

  it('falls back to userIntent or actionType for unknown action types', () => {
    const [withIntent, emptyIntent, whitespaceIntent] = summariseAuditEntries([
      makeEntry({ actionType: 'custom:event', userIntent: 'custom user action' }),
      makeEntry({ actionType: 'custom:empty', userIntent: '' }),
      makeEntry({ actionType: 'custom:blank', userIntent: '   ' }),
    ]);

    expect(withIntent?.summary).toBe('custom user action');
    expect(emptyIntent?.summary).toBe('custom:empty');
    expect(whitespaceIntent?.summary).toBe('custom:blank');
  });

  it('truncates targets and workspace paths longer than 80 characters cleanly', () => {
    const exact80 = 'a'.repeat(80);
    const over80 = 'b'.repeat(95);
    const [exactReceipt, overReceipt, longWorkspace] = summariseAuditEntries([
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_COMPLETED,
        details: { toolName: 'Read', target: exact80 },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_COMPLETED,
        details: { toolName: 'Read', target: over80 },
      }),
      makeEntry({
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_TRUSTED,
        details: { workspacePath: over80 },
      }),
    ]);

    expect(exactReceipt?.summary).toBe(`Finished Read on ${exact80}`);
    expect(overReceipt?.summary).toBe(`Finished Read on ${'b'.repeat(77)}...`);
    expect(overReceipt?.summary.slice('Finished Read on '.length)).toHaveLength(80);
    expect(longWorkspace?.summary).toBe(`Trusted folder AI configuration in ${'b'.repeat(77)}...`);
  });

  it('preserves timestamp, actionType, and outcome on every receipt', () => {
    const [receipt] = summariseAuditEntries([
      makeEntry({
        timestamp: '2026-12-26T05:15:00.000Z',
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_DENIED,
        outcome: 'cancelled',
        details: { toolName: 'Bash' },
      }),
    ]);

    expect(receipt).toEqual({
      id: '2026-12-26T05:15:00.000Z-agent:tool-denied-0',
      timestamp: '2026-12-26T05:15:00.000Z',
      actionType: 'agent:tool-denied',
      outcome: 'cancelled',
      summary: 'Declined Bash',
    });
  });
});
