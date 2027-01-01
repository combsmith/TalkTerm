// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceTrustAssessment } from '../../../shared/types/domain/workspace-trust';
import { WorkspaceTrustDialog } from './WorkspaceTrustDialog';

const baseAssessment: WorkspaceTrustAssessment = {
  workspacePath: '/Users/demo/project',
  requiresPrompt: true,
  decision: 'ignore',
  settingSources: [],
  snapshotSha256: 'snapshot-digest-001',
  findings: [
    {
      filePath: '/Users/demo/project/CLAUDE.md',
      relativePath: 'CLAUDE.md',
      kind: 'claude-instructions',
      sha256: 'deadbeef0123456789',
      plainSummary: 'Written instructions telling the AI assistant how to behave in this folder.',
      executesCommands: false,
    },
    {
      filePath: '/Users/demo/project/.mcp.json',
      relativePath: '.mcp.json',
      kind: 'mcp-config',
      sha256: 'cafebabe9876543210',
      plainSummary: 'External tool setup that can start programs or connect to outside services.',
      executesCommands: true,
    },
  ],
};

describe('WorkspaceTrustDialog', () => {
  it('renders an accessible dialog with plain-language summary and safe default button', () => {
    render(<WorkspaceTrustDialog assessment={baseAssessment} onDecision={vi.fn()} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).not.toBeNull();
    expect(document.getElementById(labelledBy ?? '')).toBeInTheDocument();

    expect(screen.getByText(/instructions written for AI assistants/i)).toBeInTheDocument();
    expect(screen.getByText(/run programs or commands/i)).toBeInTheDocument();

    const ignoreButton = screen.getByRole('button', {
      name: 'Ignore these instructions (Recommended)',
    });
    const trustButton = screen.getByRole('button', {
      name: 'Trust and load folder instructions',
    });
    expect(ignoreButton).toBeInTheDocument();
    expect(trustButton).toBeInTheDocument();
    expect(ignoreButton).toHaveFocus();
  });

  it('toggles expandable "Show me" details without exposing hashes or raw contents', async () => {
    const user = userEvent.setup();
    render(<WorkspaceTrustDialog assessment={baseAssessment} onDecision={vi.fn()} />);

    expect(screen.queryByText('CLAUDE.md')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Show me' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('CLAUDE.md')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Written instructions telling the AI assistant how to behave in this folder.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('.mcp.json')).toBeInTheDocument();
    expect(
      screen.getByText(
        'External tool setup that can start programs or connect to outside services.',
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Can run commands')).toHaveLength(1);
    expect(screen.queryByText(/deadbeef/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/cafebabe/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByText('CLAUDE.md')).not.toBeInTheDocument();
  });

  it('renders without command warning badge when no finding executes commands', async () => {
    const user = userEvent.setup();
    const safeAssessment: WorkspaceTrustAssessment = {
      ...baseAssessment,
      findings: [baseAssessment.findings[0] as (typeof baseAssessment.findings)[number]],
    };
    render(<WorkspaceTrustDialog assessment={safeAssessment} onDecision={vi.fn()} />);

    expect(screen.queryByText(/run programs or commands/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show me' }));
    expect(screen.getByText('CLAUDE.md')).toBeInTheDocument();
    expect(screen.queryByText('Can run commands')).not.toBeInTheDocument();
  });

  it('calls onDecision with "ignore" when recommended button is clicked', async () => {
    const onDecision = vi.fn();
    const user = userEvent.setup();
    render(<WorkspaceTrustDialog assessment={baseAssessment} onDecision={onDecision} />);

    await user.click(
      screen.getByRole('button', { name: 'Ignore these instructions (Recommended)' }),
    );
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith('ignore');
  });

  it('calls onDecision with "trust" when trust button is clicked', async () => {
    const onDecision = vi.fn();
    const user = userEvent.setup();
    render(<WorkspaceTrustDialog assessment={baseAssessment} onDecision={onDecision} />);

    await user.click(screen.getByRole('button', { name: 'Trust and load folder instructions' }));
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith('trust');
  });

  it('calls onDecision with "ignore" when Escape key is pressed and ignores other keys', async () => {
    const onDecision = vi.fn();
    const user = userEvent.setup();
    render(<WorkspaceTrustDialog assessment={baseAssessment} onDecision={onDecision} />);

    await user.keyboard('a');
    expect(onDecision).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith('ignore');
  });

  it('traps Tab and Shift+Tab inside the dialog and restores focus on unmount', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <div>
        <input aria-label="Prompt input" />
        <button type="button">Background button</button>
      </div>,
    );
    const input = screen.getByRole('textbox', { name: 'Prompt input' });
    input.focus();
    expect(input).toHaveFocus();

    const dialogRender = render(
      <WorkspaceTrustDialog assessment={baseAssessment} onDecision={vi.fn()} />,
    );
    const showDetailsButton = screen.getByRole('button', { name: 'Show me' });
    const ignoreButton = screen.getByRole('button', {
      name: 'Ignore these instructions (Recommended)',
    });
    const trustButton = screen.getByRole('button', {
      name: 'Trust and load folder instructions',
    });

    expect(ignoreButton).toHaveFocus();
    await user.tab();
    expect(trustButton).toHaveFocus();
    await user.tab();
    expect(showDetailsButton).toHaveFocus();
    await user.tab({ shift: true });
    expect(trustButton).toHaveFocus();
    await user.tab({ shift: true });
    expect(ignoreButton).toHaveFocus();
    await user.tab({ shift: true });
    expect(showDetailsButton).toHaveFocus();

    // Even if focus drifts outside the dialog, Tab wraps back into it.
    input.focus();
    await user.tab();
    expect(showDetailsButton).toHaveFocus();
    input.focus();
    await user.tab({ shift: true });
    expect(trustButton).toHaveFocus();

    // Restores previously focused input on unmount.
    dialogRender.unmount();
    expect(input).toHaveFocus();
    unmount();
  });
});
