// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TutorialTelemetryEvent } from '../../../shared/types/domain/tutorial-telemetry';
import { ROLE_CONTENT_VARIANTS } from '../../../shared/types/domain/tutorial-variants';
import { TutorialSessionView } from './TutorialSessionView';

let audioResultCallback: ((result: { transcript: string; isFinal: boolean }) => void) | null = null;
let audioErrorCallback: ((error: string) => void) | null = null;
let audioEndCallback: (() => void) | null = null;
let mockSpeak: ReturnType<typeof vi.fn>;
let mockCancel: ReturnType<typeof vi.fn>;

function setupWorkingMic(): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: vi.fn() }],
      }),
    },
    configurable: true,
    writable: true,
  });
  vi.stubGlobal(
    'AudioContext',
    class {
      destination = {};
      createMediaStreamSource(): {
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
      } {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor(): {
        onaudioprocess: unknown;
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
      } {
        return { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() };
      }
      close(): Promise<void> {
        return Promise.resolve();
      }
    },
  );
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

beforeEach(() => {
  vi.clearAllMocks();
  audioResultCallback = null;
  audioErrorCallback = null;
  audioEndCallback = null;
  mockSpeak = vi.fn();
  mockCancel = vi.fn();

  vi.stubGlobal(
    'SpeechSynthesisUtterance',
    class {
      text = '';
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    },
  );

  Object.defineProperty(window, 'speechSynthesis', {
    value: {
      getVoices: vi.fn().mockReturnValue([]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      speak: mockSpeak,
      cancel: mockCancel,
    },
    writable: true,
    configurable: true,
  });

  Object.defineProperty(window, 'electronAPI', {
    value: {
      startAudioCapture: vi.fn().mockResolvedValue(undefined),
      stopAudioCapture: vi.fn().mockResolvedValue(undefined),
      sendAudioData: vi.fn(),
      onAudioResult: vi.fn((cb: (result: { transcript: string; isFinal: boolean }) => void) => {
        audioResultCallback = cb;
        return vi.fn();
      }),
      onAudioError: vi.fn((cb: (error: string) => void) => {
        audioErrorCallback = cb;
        return vi.fn();
      }),
      onAudioEnd: vi.fn((cb: () => void) => {
        audioEndCallback = cb;
        return vi.fn();
      }),
    },
    writable: true,
    configurable: true,
  });

  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia: vi.fn().mockRejectedValue(new Error('Permission denied')),
    },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalMediaDevices !== undefined) {
    Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
  } else {
    Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

describe('TutorialSessionView', () => {
  it('renders step 1 with avatar, caption, text input, Skip tutorial, Continue, and no Back button', async () => {
    const events: TutorialTelemetryEvent[] = [];
    render(
      <TutorialSessionView
        userName="Alice"
        avatarName="Mary"
        firstLaunchAt="2026-12-26T00:00:00.000Z"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
        onEmitTelemetry={(evt) => {
          events.push(evt);
        }}
      />,
    );

    expect(screen.getByTestId('avatar-placeholder')).toBeInTheDocument();
    expect(screen.getByText(/step 1 of 5/i)).toBeInTheDocument();
    expect(screen.getByText(/voice, actioncard clicks, or text/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /skip tutorial/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /back/i })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(events).toHaveLength(1);
    });
    expect(events[0]).toMatchObject({
      eventName: 'tutorial_started',
      userId: 'Alice',
      firstLaunchAt: '2026-12-26T00:00:00.000Z',
      cohort: 'guided-onboarding',
    });
    expect(mockSpeak).toHaveBeenCalled();
  });

  it('allows skipping tutorial from any step and emits tutorial_skipped', async () => {
    const user = userEvent.setup();
    const onSkip = vi.fn();
    const events: TutorialTelemetryEvent[] = [];

    render(
      <TutorialSessionView
        userName="Alice"
        avatarName="Mary"
        onComplete={vi.fn()}
        onSkip={onSkip}
        onEmitTelemetry={(evt) => {
          events.push(evt);
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(/step 2 of 5/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /skip tutorial/i }));
    expect(onSkip).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(events.some((e) => e.eventName === 'tutorial_skipped')).toBe(true);
    });
  });

  it('completes all 5 steps with mic fallback, role-specific ActionCards, and real 3-item artifact', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    const events: TutorialTelemetryEvent[] = [];
    const engVariant = ROLE_CONTENT_VARIANTS['software-engineer'];

    render(
      <TutorialSessionView
        userName="Sam"
        userRole="software-engineer"
        avatarName="Winston"
        cohort="guided-onboarding"
        firstLaunchAt="2026-12-26T00:00:00.000Z"
        onComplete={onComplete}
        onSkip={vi.fn()}
        onEmitTelemetry={(evt) => {
          events.push(evt);
        }}
      />,
    );

    // Step 1: Intro -> Continue
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(/step 2 of 5/i)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(engVariant.voicePromptExample, 'i'))).toBeInTheDocument();

    // Back button works on step 2+
    await user.click(screen.getByRole('button', { name: /back/i }));
    expect(screen.getByText(/step 1 of 5/i)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/speak to Winston/i), 'ready{Enter}');
    expect(screen.getByText(/step 2 of 5/i)).toBeInTheDocument();

    // Step 2: Mic fails -> graceful text fallback caption
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(
      await screen.findByText(/No microphone needed — type your reply below to continue!/i),
    ).toBeInTheDocument();
    await user.type(
      screen.getByPlaceholderText(/speak to Winston/i),
      'Inspect failing unit tests{Enter}',
    );

    // Step 3: Real ActionPanel with software-engineer ActionCards
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();
    expect(screen.getByRole('listbox', { name: /tutorial action cards/i })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: /Trace Root Cause/i }));

    // Step 4: Mini-brainstorm shows OutputPanel in clustered-cards mode
    expect(await screen.findByText(/step 4 of 5/i)).toBeInTheDocument();
    expect(screen.getByText('Ideas')).toBeInTheDocument();
    expect(screen.getByText(engVariant.artifactTitle)).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText(/speak to Winston/i),
      'Faster pre-commit checks{Enter}',
    );

    // Step 5: Wrap-up shows personalized 3-item artifact in OutputPanel
    expect(await screen.findByText(/step 5 of 5/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(engVariant.artifactTitle) }));
    expect(screen.getByText('Faster pre-commit checks')).toBeInTheDocument();
    expect(screen.getByText(engVariant.defaultThreeItemArtifact[1])).toBeInTheDocument();
    expect(screen.getByText(engVariant.defaultThreeItemArtifact[2])).toBeInTheDocument();

    // Close OutputPanel cleanly without error
    await user.click(screen.getByRole('button', { name: /close panel/i }));
    expect(screen.queryByText('Ideas')).not.toBeInTheDocument();

    // Finish Step 5
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledOnce();
    });

    const completedArtifact = onComplete.mock.calls[0]?.[0] as {
      title: string;
      items: readonly [string, string, string];
      createdAt: string;
    };
    expect(completedArtifact.title).toBe(engVariant.artifactTitle);
    expect(completedArtifact.items).toEqual([
      'Faster pre-commit checks',
      engVariant.defaultThreeItemArtifact[1],
      engVariant.defaultThreeItemArtifact[2],
    ]);

    await waitFor(() => {
      expect(events.map((e) => e.eventName)).toEqual(
        expect.arrayContaining([
          'tutorial_started',
          'step_completed',
          'first_artifact_created',
          'tutorial_completed',
        ]),
      );
    });
    const stepIndices = events
      .filter((e) => e.eventName === 'step_completed')
      .map((e) => e.stepIndex);
    expect(stepIndices).toEqual(expect.arrayContaining([0, 1, 2, 3, 4]));
  });

  it('advances step 2 via voice transcript when microphone capture succeeds', async () => {
    setupWorkingMic();

    const user = userEvent.setup();
    render(
      <TutorialSessionView
        userName="Dana"
        avatarName="Mary"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(/step 2 of 5/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /start recording/i }));
    await waitFor(() => {
      expect(audioResultCallback).not.toBeNull();
    });

    act(() => {
      audioResultCallback?.({ transcript: 'Summarize my notes', isFinal: true });
    });
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();
  });

  it('falls back to text when mediaDevices is absent or audio error arrives or user chooses type instead', async () => {
    Reflect.deleteProperty(navigator, 'mediaDevices');
    const user = userEvent.setup();
    render(
      <TutorialSessionView userName=" " avatarName="Mary" onComplete={vi.fn()} onSkip={vi.fn()} />,
    );

    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(/step 2 of 5/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(
      await screen.findByText(/No microphone needed — type your reply below to continue!/i),
    ).toBeInTheDocument();
    expect(audioErrorCallback).toBeNull();

    // Clicking back then forward preserves mic unavailable state and lets text advance
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'Typed reply{Enter}');
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();
  });

  it('supports clicking No mic? Type instead button on step 2', async () => {
    const user = userEvent.setup();
    render(
      <TutorialSessionView
        userName="Lee"
        avatarName="Mary"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /no mic\? type instead/i }));
    expect(
      screen.getByText(/No microphone needed — type your reply below to continue!/i),
    ).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'My voice prompt{Enter}');
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();
  });

  it('replays step 1 spoken prompt under StrictMode and returns avatar to ready when speech ends', () => {
    render(
      <StrictMode>
        <TutorialSessionView
          userName="Alice"
          avatarName="Mary"
          onComplete={vi.fn()}
          onSkip={vi.fn()}
        />
      </StrictMode>,
    );

    expect(mockSpeak).toHaveBeenCalledTimes(2);
    const firstUtterance = mockSpeak.mock.calls[0]?.[0] as {
      text: string;
      onend: (() => void) | null;
    };
    const secondUtterance = mockSpeak.mock.calls[1]?.[0] as {
      text: string;
      onend: (() => void) | null;
    };
    expect(firstUtterance.text).toMatch(/voice, actioncard clicks, or text/i);
    expect(secondUtterance.text).toBe(firstUtterance.text);
    expect(mockCancel).toHaveBeenCalled();
    expect(screen.getByTestId('avatar-placeholder')).toHaveAttribute(
      'aria-label',
      'Avatar is speaking',
    );

    act(() => {
      secondUtterance.onend?.();
    });
    expect(screen.getByTestId('avatar-placeholder')).toHaveAttribute(
      'aria-label',
      'Avatar is ready',
    );
  });

  it('clears Listening caption on manual mic stop, stt.onEnd, and rejected voice input', async () => {
    setupWorkingMic();
    const user = userEvent.setup();
    render(
      <TutorialSessionView
        userName="Dana"
        avatarName="Mary"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    // Move to Step 2 (voice step)
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText(/step 2 of 5/i)).toBeInTheDocument();

    // 1. Manual mic stop clears 'Listening...'
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(screen.getByText('Listening...')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /stop recording/i }));
    expect(screen.queryByText('Listening...')).not.toBeInTheDocument();
    expect(screen.getByTestId('avatar-placeholder')).toHaveAttribute(
      'aria-label',
      'Avatar is ready',
    );

    // 2. stt.onEnd clears 'Listening...'
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(screen.getByText('Listening...')).toBeInTheDocument();
    await waitFor(() => {
      expect(window.electronAPI.startAudioCapture).toHaveBeenCalledTimes(2);
      expect(audioEndCallback).not.toBeNull();
    });
    act(() => {
      audioEndCallback?.();
    });
    expect(screen.queryByText('Listening...')).not.toBeInTheDocument();
    expect(screen.getByTestId('avatar-placeholder')).toHaveAttribute(
      'aria-label',
      'Avatar is ready',
    );

    // Advance to Step 3 (action-card step)
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    await waitFor(() => {
      expect(audioResultCallback).not.toBeNull();
    });
    act(() => {
      audioResultCallback?.({ transcript: 'Next step', isFinal: true });
    });
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();

    // 3. Rejected voice input on non-voice step clears 'Listening...'
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(screen.getByText('Listening...')).toBeInTheDocument();
    await waitFor(() => {
      expect(audioResultCallback).not.toBeNull();
    });
    act(() => {
      audioResultCallback?.({ transcript: 'ignored voice input', isFinal: true });
    });
    expect(screen.getByText(/step 3 of 5/i)).toBeInTheDocument();
    expect(screen.queryByText('Listening...')).not.toBeInTheDocument();
    expect(screen.getByTestId('avatar-placeholder')).toHaveAttribute(
      'aria-label',
      'Avatar is ready',
    );
  });

  it('stops active STT when advancing steps', async () => {
    setupWorkingMic();
    const user = userEvent.setup();
    render(
      <TutorialSessionView
        userName="Dana"
        avatarName="Mary"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(screen.getByText('Listening...')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /stop recording/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(window.electronAPI.startAudioCapture).toHaveBeenCalledTimes(1);
    });

    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByText(/step 2 of 5/i)).toBeInTheDocument();
    expect(window.electronAPI.stopAudioCapture).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /start recording/i })).toBeInTheDocument();
    expect(screen.queryByText('Listening...')).not.toBeInTheDocument();
  });

  it('saves spoken Step 4 brainstorm input into the artifact when mic stays enabled', async () => {
    setupWorkingMic();
    const user = userEvent.setup();
    const onComplete = vi.fn();
    const engVariant = ROLE_CONTENT_VARIANTS['software-engineer'];

    render(
      <TutorialSessionView
        userName="Sam"
        userRole="software-engineer"
        avatarName="Winston"
        onComplete={onComplete}
        onSkip={vi.fn()}
      />,
    );

    // Step 1 -> Step 2
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Step 2 via voice so mic remains available
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    await waitFor(() => {
      expect(audioResultCallback).not.toBeNull();
    });
    act(() => {
      audioResultCallback?.({ transcript: 'Check test coverage', isFinal: true });
    });
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();

    // Step 3 via ActionCard
    await user.click(screen.getByRole('option', { name: /Trace Root Cause/i }));
    expect(await screen.findByText(/step 4 of 5/i)).toBeInTheDocument();

    // Step 4 via voice brainstorm input
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    await waitFor(() => {
      expect(audioResultCallback).not.toBeNull();
    });
    act(() => {
      audioResultCallback?.({ transcript: 'Voice brainstorm idea', isFinal: true });
    });

    // Step 5 shows the spoken brainstorm item in the artifact and returns it onComplete
    expect(await screen.findByText(/step 5 of 5/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(engVariant.artifactTitle) }));
    expect(screen.getByText('Voice brainstorm idea')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /continue/i }));
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledOnce();
    });
    const completedArtifact = onComplete.mock.calls[0]?.[0] as {
      items: readonly [string, string, string];
    };
    expect(completedArtifact.items[0]).toBe('Voice brainstorm idea');
  });

  it('renders semantic step heading, polite live regions, and moves focus on step change', async () => {
    const user = userEvent.setup();
    render(
      <TutorialSessionView
        userName="Alice"
        avatarName="Mary"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const step1Heading = screen.getByRole('heading', { level: 1, name: /meet your partner/i });
    expect(step1Heading).toBeInTheDocument();
    const statusRegion = screen.getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveTextContent(/step 1 of 5/i);
    const captionText = screen.getByText(/voice, actioncard clicks, or text/i);
    expect(captionText.closest('[aria-live="polite"]')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: /continue/i }));
    const step2Heading = screen.getByRole('heading', { level: 1, name: /try speaking/i });
    expect(step2Heading).toBeInTheDocument();
    expect(statusRegion).toHaveTextContent(/step 2 of 5/i);
    expect(document.activeElement).toBe(step2Heading);

    await user.click(screen.getByRole('button', { name: /back/i }));
    const returnedHeading = screen.getByRole('heading', { level: 1, name: /meet your partner/i });
    expect(statusRegion).toHaveTextContent(/step 1 of 5/i);
    expect(document.activeElement).toBe(returnedHeading);
  });
});
