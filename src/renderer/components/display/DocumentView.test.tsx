// @vitest-environment jsdom
import os from 'node:os';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { DocumentView } from './DocumentView';

const testFilePath = path.join(os.tmpdir(), 'talkterm-test', 'output.md');

describe('DocumentView', () => {
  it('renders markdown content', () => {
    render(<DocumentView markdown="# Hello World" />);
    expect(screen.getByText('# Hello World')).toBeInTheDocument();
  });
  it('shows file path when provided', () => {
    render(<DocumentView markdown="content" filePath={testFilePath} />);
    expect(
      screen.getByText(new RegExp(testFilePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))),
    ).toBeInTheDocument();
  });
  it('does not show file path when not provided', () => {
    render(<DocumentView markdown="content" />);
    expect(screen.queryByText(/Saved to/)).not.toBeInTheDocument();
  });
  it('renders accessible Send to button and invokes onSendTo with markdown', async () => {
    const onSendTo = vi.fn();
    const user = userEvent.setup();
    render(<DocumentView markdown="# Draft Spec" onSendTo={onSendTo} />);
    const btn = screen.getByRole('button', { name: 'Send to external destination or file' });
    expect(btn).toHaveTextContent('Send to...');
    expect(btn.classList.contains('min-h-8')).toBe(true);
    await user.click(btn);
    expect(onSendTo).toHaveBeenCalledWith('# Draft Spec');
  });
  it('does not render Send to button when onSendTo is omitted', () => {
    render(<DocumentView markdown="# Draft Spec" />);
    expect(
      screen.queryByRole('button', { name: 'Send to external destination or file' }),
    ).not.toBeInTheDocument();
  });
});
