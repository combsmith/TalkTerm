// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { ActionCard, type ActionCardData } from './ActionCard';

const mockCard: ActionCardData = { label: 'A', title: 'Option A', description: 'First option' };

describe('ActionCard', () => {
  it('renders label, title, and description', () => {
    render(<ActionCard card={mockCard} selected={false} onSelect={vi.fn()} />);
    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.getByText('Option A')).toBeInTheDocument();
    expect(screen.getByText('First option')).toBeInTheDocument();
  });

  it('has role=option with aria-label', () => {
    render(<ActionCard card={mockCard} selected={false} onSelect={vi.fn()} />);
    expect(screen.getByRole('option')).toHaveAttribute('aria-label', 'A: Option A — First option');
  });

  it('calls onSelect with label when clicked', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<ActionCard card={mockCard} selected={false} onSelect={onSelect} />);
    await user.click(screen.getByRole('option'));
    expect(onSelect).toHaveBeenCalledWith('A');
  });

  it('is disabled when card.disabled is true', () => {
    const disabledCard = { ...mockCard, disabled: true };
    render(<ActionCard card={disabledCard} selected={false} onSelect={vi.fn()} />);
    expect(screen.getByRole('option')).toBeDisabled();
  });

  it('shows "Your usual" badge when preferred', () => {
    const preferredCard = { ...mockCard, preferred: true };
    render(<ActionCard card={preferredCard} selected={false} onSelect={vi.fn()} />);
    const badge = screen.getByTestId('usual-badge');
    expect(badge).toHaveTextContent('Your usual');
    expect(badge).toHaveClass('bg-primary-light', 'text-stage-bg');
  });

  it('does not show "Your usual" badge by default', () => {
    render(<ActionCard card={mockCard} selected={false} onSelect={vi.fn()} />);
    expect(screen.queryByTestId('usual-badge')).not.toBeInTheDocument();
  });

  it('shows "Your usual" badge and pre-selected border when isPreferred is true', () => {
    render(<ActionCard card={mockCard} selected={false} isPreferred={true} onSelect={vi.fn()} />);
    const badge = screen.getByTestId('usual-badge');
    expect(badge).toHaveTextContent('Your usual');
    expect(badge).toHaveClass('bg-primary-light', 'text-stage-bg');
    const option = screen.getByRole('option');
    expect(option).toHaveClass('border-primary', 'ring-1', 'ring-primary-light');
    expect(option).toHaveAttribute('aria-selected', 'false');
  });

  it('allows explicit isPreferred={false} to override card.preferred', () => {
    const preferredCard = { ...mockCard, preferred: true };
    render(
      <ActionCard card={preferredCard} selected={false} isPreferred={false} onSelect={vi.fn()} />,
    );
    expect(screen.queryByTestId('usual-badge')).not.toBeInTheDocument();
    expect(screen.getByRole('option')).toHaveClass('border-[#E0E0E0]');
  });

  it('preserves selected glow styling when both isPreferred and selected are true', () => {
    render(<ActionCard card={mockCard} selected={true} isPreferred={true} onSelect={vi.fn()} />);
    const option = screen.getByRole('option');
    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(option).toHaveClass('border-primary', 'shadow-[0_0_12px_rgba(235,140,0,0.3)]');
    expect(option).not.toHaveClass('ring-1');
    expect(screen.getByTestId('usual-badge')).toBeInTheDocument();
  });

  it('preserves disabled styling when isPreferred and disabled are both true', () => {
    const disabledCard = { ...mockCard, disabled: true };
    render(
      <ActionCard card={disabledCard} selected={false} isPreferred={true} onSelect={vi.fn()} />,
    );
    const option = screen.getByRole('option');
    expect(option).toBeDisabled();
    expect(option).toHaveClass('cursor-not-allowed', 'opacity-50');
    expect(option).not.toHaveClass('border-primary');
  });

  it('applies default border, hover, and focus-visible classes when unselected and not preferred', () => {
    render(<ActionCard card={mockCard} selected={false} onSelect={vi.fn()} />);
    expect(screen.getByRole('option')).toHaveClass(
      'border-[#E0E0E0]',
      'hover:-translate-y-0.5',
      'hover:border-primary',
      'focus-visible:outline-none',
      'focus-visible:ring-2',
      'focus-visible:ring-primary',
    );
  });

  it('sets aria-selected when selected', () => {
    render(<ActionCard card={mockCard} selected={true} onSelect={vi.fn()} />);
    expect(screen.getByRole('option')).toHaveAttribute('aria-selected', 'true');
  });
});
