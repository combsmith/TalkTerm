// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { WritebackModal } from './WritebackModal';

describe('WritebackModal', () => {
  it('renders an accessible dialog pre-selecting local-file for local-files origin', () => {
    render(
      <WritebackModal
        content={'# Project Summary\nAll checks passed.'}
        defaultOrigin="local-files"
        workspacePath="/workspace/local"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).not.toBeNull();
    expect(document.getElementById(labelledBy ?? '')).toHaveTextContent('Save to File');

    expect(screen.getByRole('tab', { name: 'Local File' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('tab', { name: 'Open Pull Request' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.getByRole('tab', { name: 'Azure DevOps Work Item' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.getByRole('button', { name: 'Save to File' })).toBeInTheDocument();
    expect(screen.getByText(/Project Summary/)).toBeInTheDocument();
    expect(screen.getByText(/bytes/i)).toBeInTheDocument();
  });

  it('pre-selects pull-request for git-repo origin and submits edited PR details', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <WritebackModal
        content={'# Onboarding Features\nDraft plan.'}
        defaultOrigin="git-repo"
        workspacePath="/workspace/repo"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: 'Open Pull Request' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    const branchInput = screen.getByLabelText('Branch name');
    const titleInput = screen.getByLabelText('Pull request title');
    expect(branchInput).toHaveValue('talkterm/onboarding-features');
    expect(titleInput).toHaveValue('Onboarding Features');

    await user.clear(branchInput);
    await user.type(branchInput, 'talkterm/custom-branch');
    await user.clear(titleInput);
    await user.type(titleInput, 'Add custom notes');

    await user.click(screen.getByRole('button', { name: 'Open Pull Request' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({
      type: 'pull-request',
      repoPath: '/workspace/repo',
      branchName: 'talkterm/custom-branch',
      prTitle: 'Add custom notes',
    });
  });

  it('pre-selects ado-work-item for ado-work-item origin with initial fields pre-filled', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <WritebackModal
        content="Updated acceptance criteria"
        defaultOrigin="ado-work-item"
        workspacePath="/workspace/ado"
        initialAdoWorkItemId="4512"
        initialAdoProject="TalkTerm"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: 'Azure DevOps Work Item' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByLabelText('Work item ID')).toHaveValue('4512');
    expect(screen.getByLabelText('Project')).toHaveValue('TalkTerm');
    expect(screen.getByText(/MCP integration/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Update Work Item' }));
    expect(onConfirm).toHaveBeenCalledWith({
      type: 'ado-work-item',
      workItemId: '4512',
      project: 'TalkTerm',
    });
  });

  it('allows switching between all three paths and updates live preview and submit target', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <WritebackModal
        content="Some workflow output"
        defaultOrigin="git-repo"
        workspacePath="/workspace/repo"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('tab', { name: 'Local File' }));
    const fileInput = screen.getByLabelText('File path');
    await user.clear(fileInput);
    await user.type(fileInput, 'docs/report.md');
    expect(screen.getByText('docs/report.md')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save to File' }));
    expect(onConfirm).toHaveBeenLastCalledWith({
      type: 'local-file',
      filePath: 'docs/report.md',
    });

    await user.click(screen.getByRole('tab', { name: 'Azure DevOps Work Item' }));
    const submitButton = screen.getByRole('button', { name: 'Update Work Item' });
    expect(submitButton).toBeDisabled();

    await user.type(screen.getByLabelText('Work item ID'), '101');
    await user.type(screen.getByLabelText('Project'), 'Engineering');
    expect(submitButton).toBeEnabled();
    expect(screen.getByText('Engineering / #101')).toBeInTheDocument();
  });

  it('cancels on Cancel button click and Escape key, ignoring other keys', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();

    render(
      <WritebackModal
        content="Draft"
        defaultOrigin="local-files"
        workspacePath="/workspace/local"
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );

    await user.keyboard('a');
    expect(onCancel).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('uses fallback branch name and PR title when content is blank', () => {
    render(
      <WritebackModal
        content={'   \n\t  '}
        defaultOrigin="git-repo"
        workspacePath="/workspace/repo"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByLabelText('Branch name')).toHaveValue('talkterm/add-talkterm-output');
    expect(screen.getByLabelText('Pull request title')).toHaveValue('Add TalkTerm output');
  });

  it('ensures interactive buttons meet minimum 32x32 target sizing classes', () => {
    render(
      <WritebackModal
        content="Draft"
        defaultOrigin="local-files"
        workspacePath="/workspace/local"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const buttons = [...screen.getAllByRole('button'), ...screen.getAllByRole('tab')];
    for (const button of buttons) {
      expect(button.className).toMatch(/min-h-8/);
      expect(button.className).toMatch(/min-w-8/);
    }
  });

  it('disables controls and ignores Escape while isSubmitting is true', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();

    render(
      <WritebackModal
        content="Draft"
        defaultOrigin="local-files"
        workspacePath="/workspace/local"
        isSubmitting={true}
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );

    for (const tab of screen.getAllByRole('tab')) {
      expect(tab).toBeDisabled();
    }
    expect(screen.getByLabelText('File path')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const submitButton = screen.getByRole('button', { name: 'Save to File' });
    expect(submitButton).toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-busy', 'true');

    await user.keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('renders errorMessage in role=alert without losing user edits', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <WritebackModal
        content={'# Title\nBody'}
        defaultOrigin="git-repo"
        workspacePath="/workspace/repo"
        errorMessage={null}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const branchInput = screen.getByLabelText('Branch name');
    const titleInput = screen.getByLabelText('Pull request title');
    await user.clear(branchInput);
    await user.type(branchInput, 'talkterm/keep-my-edit');
    await user.clear(titleInput);
    await user.type(titleInput, 'Keep My Title');

    rerender(
      <WritebackModal
        content={'# Title\nBody'}
        defaultOrigin="git-repo"
        workspacePath="/workspace/repo"
        errorMessage="Push failed — please verify branch permissions."
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Push failed — please verify branch permissions.',
    );
    expect(branchInput).toHaveValue('talkterm/keep-my-edit');
    expect(titleInput).toHaveValue('Keep My Title');
  });

  it('focuses the primary button when enabled and falls back to active tab when disabled', () => {
    const { unmount } = render(
      <WritebackModal
        content="Draft"
        defaultOrigin="local-files"
        workspacePath="/workspace/local"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Save to File' })).toHaveFocus();
    unmount();

    render(
      <WritebackModal
        content="Draft"
        defaultOrigin="ado-work-item"
        workspacePath="/workspace/ado"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Update Work Item' })).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Azure DevOps Work Item' })).toHaveFocus();
  });
});
