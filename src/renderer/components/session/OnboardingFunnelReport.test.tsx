// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TutorialTelemetryEvent } from '../../../shared/types/domain/tutorial-telemetry';
import { OnboardingFunnelReport } from './OnboardingFunnelReport';

describe('OnboardingFunnelReport', () => {
  it('renders accessible dialog with empty metrics and dash for missing median duration', () => {
    render(<OnboardingFunnelReport events={[]} onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(screen.getByText(/onboarding metrics/i)).toHaveAttribute('id', labelledBy ?? '');

    expect(screen.getByText(/completion rate/i)).toBeInTheDocument();
    expect(screen.getByText(/skip rate/i)).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
    for (let step = 1; step <= 5; step += 1) {
      expect(screen.getByText(`Step ${String(step)}`)).toBeInTheDocument();
    }
  });

  it('displays computed rates, per-step drop-off, formatted durations, and cohort lift', () => {
    const events: TutorialTelemetryEvent[] = [
      // Baseline cohort: 2 users, 1 activated (50%)
      {
        eventName: 'first_real_workflow_started',
        userId: 'b1',
        timestamp: '2026-12-20T00:05:00.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'pre-onboarding-baseline',
      },
      {
        eventName: 'first_artifact_created',
        userId: 'b2',
        timestamp: '2026-12-20T00:02:15.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'pre-onboarding-baseline',
      },
      // Guided cohort: 2 users started, 1 completed, 1 skipped, 2 activated (100%, +50 pp lift)
      {
        eventName: 'tutorial_started',
        userId: 'g1',
        timestamp: '2026-12-26T00:00:00.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'step_completed',
        userId: 'g1',
        stepIndex: 0,
        timestamp: '2026-12-26T00:00:10.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'step_completed',
        userId: 'g1',
        stepIndex: 1,
        timestamp: '2026-12-26T00:00:25.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'first_artifact_created',
        userId: 'g1',
        timestamp: '2026-12-26T00:02:15.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'tutorial_completed',
        userId: 'g1',
        timestamp: '2026-12-26T00:02:30.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'first_real_workflow_started',
        userId: 'g1',
        timestamp: '2026-12-26T00:03:00.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'tutorial_started',
        userId: 'g2',
        timestamp: '2026-12-26T01:00:00.000Z',
        firstLaunchAt: '2026-12-26T01:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'tutorial_skipped',
        userId: 'g2',
        timestamp: '2026-12-26T01:00:20.000Z',
        firstLaunchAt: '2026-12-26T01:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'first_real_workflow_started',
        userId: 'g2',
        timestamp: '2026-12-26T01:01:00.000Z',
        firstLaunchAt: '2026-12-26T01:00:00.000Z',
        cohort: 'guided-onboarding',
      },
    ];

    render(<OnboardingFunnelReport events={events} onClose={vi.fn()} />);

    expect(screen.getAllByText('50%').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('1 / 2 started')).toBeInTheDocument();
    expect(screen.getByText('1 / 2 skipped')).toBeInTheDocument();
    expect(screen.getByText('2m 15s')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('+50 pp')).toBeInTheDocument();
  });

  it('formats sub-minute median durations in seconds and closes on button or Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const events: TutorialTelemetryEvent[] = [
      {
        eventName: 'first_artifact_created',
        userId: 'u1',
        timestamp: '2026-12-26T00:00:45.000Z',
        firstLaunchAt: '2026-12-26T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
    ];

    render(<OnboardingFunnelReport events={events} onClose={onClose} />);
    expect(screen.getByText('45s')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('focuses Close on mount, traps Tab and Shift+Tab inside the dialog, and restores focus on unmount', async () => {
    const user = userEvent.setup();
    const trigger = document.createElement('button');
    trigger.textContent = 'Open metrics';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { unmount } = render(<OnboardingFunnelReport events={[]} onClose={vi.fn()} />);

    const closeButton = screen.getByRole<HTMLButtonElement>('button', { name: /close/i });
    expect(document.activeElement).toBe(closeButton);

    // Single focusable element wraps Tab and Shift+Tab back to Close.
    await user.tab();
    expect(document.activeElement).toBe(closeButton);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(closeButton);

    // If focus escapes outside the dialog, Tab/Shift+Tab pull it back in.
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    await user.tab();
    expect(document.activeElement).toBe(closeButton);

    trigger.focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(closeButton);

    // With multiple focusable elements, Tab wraps last->first and Shift+Tab wraps first->last.
    const dialog = screen.getByRole('dialog');
    const secondButton = document.createElement('button');
    secondButton.textContent = 'Secondary action';
    dialog.appendChild(secondButton);

    closeButton.focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(secondButton);
    await user.tab();
    expect(document.activeElement).toBe(closeButton);

    // When no enabled focusable elements remain, Tab is prevented from escaping.
    secondButton.remove();
    closeButton.disabled = true;
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);

    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
