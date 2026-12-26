// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { AUDIT_ACTION_TYPES, type AuditEntry } from '../../../shared/types/domain/audit-entry';
import { AuditLog } from './AuditLog';

const entries: AuditEntry[] = [
  {
    sessionId: 's1',
    timestamp: '12:00:01',
    actionType: 'tool:bash',
    outcome: 'success',
    userIntent: 'run tests',
    details: {},
  },
  {
    sessionId: 's1',
    timestamp: '12:00:02',
    actionType: 'tool:edit',
    outcome: 'failure',
    userIntent: 'edit file',
    details: {},
  },
];

describe('AuditLog', () => {
  it('renders header title and all entries with metadata', () => {
    render(<AuditLog entries={entries} />);
    expect(screen.getByRole('heading', { name: 'Action History' })).toBeInTheDocument();
    expect(screen.getByText('run tests')).toBeInTheDocument();
    expect(screen.getByText('edit file')).toBeInTheDocument();
    expect(screen.getByText('12:00:01')).toBeInTheDocument();
    expect(screen.getByText('tool:bash')).toBeInTheDocument();
    expect(screen.getByText('12:00:02')).toBeInTheDocument();
    expect(screen.getByText('tool:edit')).toBeInTheDocument();
  });

  it('shows all filter buttons including cancelled', () => {
    render(<AuditLog entries={entries} />);
    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'success' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByRole('button', { name: 'failure' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByRole('button', { name: 'cancelled' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('filters by outcome and updates pressed state', async () => {
    const user = userEvent.setup();
    render(<AuditLog entries={entries} />);
    await user.click(screen.getByRole('button', { name: 'failure' }));
    expect(screen.getByRole('button', { name: 'failure' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('edit file')).toBeInTheDocument();
    expect(screen.queryByText('run tests')).not.toBeInTheDocument();
  });

  it('renders entries with cancelled outcome using muted style', () => {
    const cancelledEntry: AuditEntry = {
      sessionId: 's1',
      timestamp: '12:00:03',
      actionType: 'tool:read',
      outcome: 'cancelled',
      userIntent: 'read config',
      details: {},
    };
    render(<AuditLog entries={[cancelledEntry]} />);
    expect(screen.getByText('read config')).toBeInTheDocument();
    expect(screen.getByText('cancelled', { selector: 'span' })).toHaveClass(
      'text-text-muted-on-dark',
    );
  });

  it('renders plain-language receipt summaries and safe details without leaking failure error text', () => {
    const receiptEntries: AuditEntry[] = [
      {
        sessionId: 's1',
        timestamp: '12:01:00',
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_APPROVED,
        outcome: 'success',
        userIntent: 'Read project README',
        details: {
          toolName: 'Read',
          target: 'README.md',
          decisionSource: 'workspace-read',
        },
      },
      {
        sessionId: 's1',
        timestamp: '12:01:05',
        actionType: AUDIT_ACTION_TYPES.SECURITY_WORKSPACE_CONFIG_IGNORED,
        outcome: 'success',
        userIntent: 'Ignore untrusted workspace hooks',
        details: {
          workspacePath: '/tmp/untrusted',
          findingCount: 2,
        },
      },
      {
        sessionId: 's1',
        timestamp: '12:01:10',
        actionType: AUDIT_ACTION_TYPES.AGENT_TOOL_FAILED,
        outcome: 'failure',
        userIntent: 'Error: raw stack trace leak',
        details: {
          toolName: 'Bash',
          stderr: 'fatal: permission denied',
        },
      },
    ];

    render(<AuditLog entries={receiptEntries} />);
    expect(screen.getByText('Read README.md (auto-allowed inside project)')).toBeInTheDocument();
    expect(screen.getByText('Read project README')).toBeInTheDocument();
    expect(
      screen.getByText('Ignored folder AI configuration in /tmp/untrusted'),
    ).toBeInTheDocument();
    expect(screen.getByText('2 configuration items flagged')).toBeInTheDocument();
    expect(screen.getByText('Bash could not complete')).toBeInTheDocument();
    expect(screen.queryByText(/raw stack trace leak/)).not.toBeInTheDocument();
    expect(screen.queryByText(/fatal: permission denied/)).not.toBeInTheDocument();
  });

  it('renders duplicate timestamp and actionType entries without React key warnings', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const duplicates: AuditEntry[] = [
      {
        sessionId: 's1',
        timestamp: '12:00:00',
        actionType: AUDIT_ACTION_TYPES.USER_MESSAGE,
        outcome: 'success',
        userIntent: 'first',
        details: {},
      },
      {
        sessionId: 's1',
        timestamp: '12:00:00',
        actionType: AUDIT_ACTION_TYPES.USER_MESSAGE,
        outcome: 'success',
        userIntent: 'second',
        details: {},
      },
    ];

    render(<AuditLog entries={duplicates} />);
    expect(screen.getAllByText('You sent a message')).toHaveLength(2);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('shows friendly empty state when there are no entries or no filter matches', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<AuditLog entries={[]} />);
    expect(screen.getByText('No actions recorded in this session yet.')).toBeInTheDocument();

    rerender(<AuditLog entries={entries} />);
    await user.click(screen.getByRole('button', { name: 'cancelled' }));
    expect(screen.getByText('No actions recorded in this session yet.')).toBeInTheDocument();
  });

  it('renders optional Refresh and Close buttons with accessible labels and invokes callbacks', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const onClose = vi.fn();

    render(<AuditLog entries={entries} onRefresh={onRefresh} onClose={onClose} />);
    const refreshBtn = screen.getByRole('button', { name: 'Refresh action history' });
    const closeBtn = screen.getByRole('button', { name: 'Close action history' });

    expect(refreshBtn).toHaveClass('min-h-8', 'min-w-8');
    expect(closeBtn).toHaveClass('min-h-8', 'min-w-8');

    await user.click(refreshBtn);
    await user.click(closeBtn);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('omits Refresh and Close buttons when callbacks are not provided', () => {
    render(<AuditLog entries={entries} />);
    expect(
      screen.queryByRole('button', { name: 'Refresh action history' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close action history' })).not.toBeInTheDocument();
  });
});
