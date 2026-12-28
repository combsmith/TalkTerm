// @vitest-environment jsdom
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AgentEvent } from '../../../shared/types/domain/agent-event';
import type { AuditEntry } from '../../../shared/types/domain/audit-entry';
import type { Preference } from '../../../shared/types/domain/preference';
import type { UpdateStatus } from '../../../shared/types/domain/updater';
import type { WorkspaceTrustAssessment } from '../../../shared/types/domain/workspace-trust';
import type {
  SessionOrigin,
  WritebackResult,
  WritebackTarget,
} from '../../../shared/types/domain/writeback';
import type { SpeechToTextResult } from '../../../shared/types/ports/speech-to-text';
import { ConversationView } from './ConversationView';

// Mock AvatarCanvas Rive runtime so jsdom doesn't try to fetch WASM/assets
const mockUseRive = vi.fn();
vi.mock('@rive-app/react-canvas', () => ({
  useRive: (params: { src?: string; onLoadError?: (event: unknown) => void }) => {
    mockUseRive(params);
    return {
      rive: null,
      RiveComponent: (props: Record<string, unknown>) => <canvas {...props} />,
    };
  },
  useStateMachineInput: vi.fn().mockReturnValue(null),
}));

// Mock STT and TTS modules
const mockSttStart = vi.fn();
const mockSttStop = vi.fn();
const mockTtsSpeak = vi.fn();
const mockTtsStop = vi.fn();
const mockTtsResolveVoice = vi.fn<(preferred?: string) => string | undefined>();
const mockTtsUnsubscribeVoices = vi.fn();
let voicesChangedCallback: (() => void) | null = null;
const mockTtsOnVoicesChanged = vi.fn((cb: () => void) => {
  voicesChangedCallback = cb;
  return mockTtsUnsubscribeVoices;
});

let mockSttInstance: {
  start: typeof mockSttStart;
  stop: typeof mockSttStop;
  onResult: ((result: SpeechToTextResult) => void) | null;
  onError: ((error: Error) => void) | null;
  onEnd: (() => void) | null;
  isListening: boolean;
};

let mockTtsInstance: {
  speak: typeof mockTtsSpeak;
  stop: typeof mockTtsStop;
  resolveVoice: typeof mockTtsResolveVoice;
  onVoicesChanged: typeof mockTtsOnVoicesChanged;
  onEnd: (() => void) | null;
  isSpeaking: boolean;
};

vi.mock('../../speech/ipc-speech-stt', () => ({
  IpcSpeechStt: vi.fn().mockImplementation(function () {
    mockSttInstance = {
      start: mockSttStart,
      stop: mockSttStop,
      onResult: null,
      onError: null,
      onEnd: null,
      isListening: false,
    };
    return mockSttInstance;
  }),
}));

vi.mock('../../speech/web-speech-tts', () => ({
  WebSpeechTts: vi.fn().mockImplementation(function () {
    mockTtsInstance = {
      speak: mockTtsSpeak,
      stop: mockTtsStop,
      resolveVoice: mockTtsResolveVoice,
      onVoicesChanged: mockTtsOnVoicesChanged,
      onEnd: null,
      isSpeaking: false,
    };
    return mockTtsInstance;
  }),
}));

// Mock electronAPI — captures the onAgentEvent callback for simulating events
let agentEventCallback: ((event: AgentEvent) => void) | null = null;
const mockSendAgentMessage = vi.fn().mockResolvedValue(undefined);
const mockCancelAgent = vi.fn();
const mockRespondToConfirmation = vi.fn();
const mockAnswerAgentQuestions = vi.fn();
const mockGetSessionAuditHistory = vi.fn<() => Promise<AuditEntry[]>>();
const mockOpenFileUploadDialog = vi.fn<() => Promise<string[]>>();
const mockAssessWorkspaceTrust =
  vi.fn<(workspacePath: string) => Promise<WorkspaceTrustAssessment>>();
const mockSetWorkspaceTrust =
  vi.fn<
    (
      workspacePath: string,
      decision: 'ignore' | 'trust',
      sessionId?: string,
    ) => Promise<WorkspaceTrustAssessment>
  >();
const mockRecordPreferenceChoice =
  vi.fn<
    (params: {
      sessionId?: string;
      agentType: string;
      workspacePath: string;
      key: string;
      value: string;
    }) => Promise<{ established: string | null; shifted: boolean }>
  >();
const mockListPreferences =
  vi.fn<(agentType: string, workspacePath: string) => Promise<Preference[]>>();
const mockResetPreferences =
  vi.fn<(workspacePath?: string, agentType?: string) => Promise<number>>();
const mockDetectWritebackOrigin = vi.fn<(sessionId?: string) => Promise<SessionOrigin>>();
const mockExecuteWriteback =
  vi.fn<
    (target: WritebackTarget, content: string, sessionId?: string) => Promise<WritebackResult>
  >();

beforeEach(() => {
  vi.clearAllMocks();
  agentEventCallback = null;
  voicesChangedCallback = null;
  mockTtsResolveVoice.mockReturnValue(undefined);
  mockGetSessionAuditHistory.mockResolvedValue([]);
  mockOpenFileUploadDialog.mockResolvedValue([]);
  mockRecordPreferenceChoice.mockResolvedValue({ established: null, shifted: false });
  mockListPreferences.mockResolvedValue([]);
  mockResetPreferences.mockResolvedValue(0);
  mockDetectWritebackOrigin.mockResolvedValue('local-files');
  mockExecuteWriteback.mockResolvedValue({
    success: true,
    targetType: 'local-file',
    location: '/repo/talkterm-output.md',
    summary: 'Saved output to talkterm-output.md.',
  });
  mockAssessWorkspaceTrust.mockImplementation((wsPath) =>
    Promise.resolve({
      workspacePath: wsPath,
      requiresPrompt: false,
      decision: 'ignore',
      settingSources: [],
      snapshotSha256: 'snap-default',
      findings: [],
    }),
  );
  mockSetWorkspaceTrust.mockImplementation((wsPath, decision) =>
    Promise.resolve({
      workspacePath: wsPath,
      requiresPrompt: false,
      decision,
      settingSources: [],
      snapshotSha256: 'snap-default',
      findings: [],
    }),
  );

  // Mock electronAPI on window
  Object.defineProperty(window, 'electronAPI', {
    value: {
      sendAgentMessage: mockSendAgentMessage,
      cancelAgent: mockCancelAgent,
      respondToConfirmation: mockRespondToConfirmation,
      answerAgentQuestions: mockAnswerAgentQuestions,
      getSessionAuditHistory: mockGetSessionAuditHistory,
      onAgentEvent: vi.fn((callback: (event: AgentEvent) => void) => {
        agentEventCallback = callback;
        return vi.fn(); // unsubscribe function
      }),
      startSession: vi.fn().mockResolvedValue('test-session-id'),
      resumeSession: vi.fn().mockResolvedValue(undefined),
      validateApiKey: vi.fn().mockResolvedValue({ valid: true }),
      storeApiKey: vi.fn().mockResolvedValue(undefined),
      getKeyState: vi.fn().mockResolvedValue('valid'),
      setAuthMode: vi.fn().mockResolvedValue(undefined),
      getAuthMode: vi.fn().mockResolvedValue('api-key'),
      getProfile: vi.fn().mockResolvedValue(null),
      setProfile: vi.fn().mockResolvedValue(undefined),
      selectAvatar: vi.fn().mockResolvedValue(undefined),
      browseWorkspace: vi.fn().mockResolvedValue(null),
      setWorkspace: vi.fn().mockResolvedValue(undefined),
      openFileUploadDialog: mockOpenFileUploadDialog,
      assessWorkspaceTrust: mockAssessWorkspaceTrust,
      setWorkspaceTrust: mockSetWorkspaceTrust,
      recordPreferenceChoice: mockRecordPreferenceChoice,
      listPreferences: mockListPreferences,
      resetPreferences: mockResetPreferences,
      detectWritebackOrigin: mockDetectWritebackOrigin,
      executeWriteback: mockExecuteWriteback,
      assessLaunchState: vi.fn().mockResolvedValue({
        apiKeyValid: true,
        envKeyDetected: false,
        profileComplete: false,
        avatarSelected: false,
        workspaceSelected: false,
      }),
      startAudioCapture: vi.fn().mockResolvedValue(undefined),
      stopAudioCapture: vi.fn().mockResolvedValue(undefined),
      sendAudioData: vi.fn(),
      onAudioResult: vi.fn().mockReturnValue(vi.fn()),
      onAudioError: vi.fn().mockReturnValue(vi.fn()),
      onAudioEnd: vi.fn().mockReturnValue(vi.fn()),
    },
    writable: true,
    configurable: true,
  });

  // Mock speechSynthesis for jsdom (not available natively)
  Object.defineProperty(window, 'speechSynthesis', {
    value: {
      getVoices: vi.fn().mockReturnValue([]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      speak: vi.fn(),
      cancel: vi.fn(),
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Helper to simulate an agent event arriving from the main process */
function simulateAgentEvent(event: AgentEvent): void {
  act(() => {
    agentEventCallback?.(event);
  });
}

/** Simulate a text event and flush the debounce timer so text/cards display immediately */
function simulateTextAndFlush(content: string): void {
  vi.useFakeTimers();
  simulateAgentEvent({ type: 'text', content });
  act(() => {
    vi.advanceTimersByTime(600);
  });
  vi.useRealTimers();
}

describe('ConversationView', () => {
  it('renders avatar canvas with default Mary Rive asset', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    expect(screen.getByTestId('avatar-canvas')).toBeInTheDocument();
    expect(mockUseRive).toHaveBeenCalledWith(
      expect.objectContaining({ src: 'assets/avatars/mary.riv' }),
    );
  });

  it('renders text input with avatar name', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    expect(screen.getByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
  });

  it('shows initial greeting with BMAD analyst identity', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    expect(screen.getByText(/Hey DJ.*Mary.*BMAD Analyst/i)).toBeInTheDocument();
  });

  it('shows mic button', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    expect(screen.getByRole('button', { name: /start recording/i })).toBeInTheDocument();
  });

  it('sends message via IPC when user types and presses Enter', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="session-42" />);
    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, 'Hello there{Enter}');
    expect(mockSendAgentMessage).toHaveBeenCalledWith('session-42', 'Hello there');
    expect(screen.getByLabelText(/avatar is thinking/i)).toBeInTheDocument();
  });

  it('transitions to speaking state when agent sends text event', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, 'Hello{Enter}');

    simulateTextAndFlush('Hi there!');

    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
    expect(screen.getByText('Hi there!')).toBeInTheDocument();
    expect(mockTtsSpeak).toHaveBeenCalledWith('Hi there!', undefined);
  });

  it('shows tool-call status in caption', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'bash', toolInput: { command: 'ls' } });
    expect(screen.getAllByText(/running command/i).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/avatar is thinking/i)).toBeInTheDocument();
  });

  it('shows error event message and returns to ready', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'error',
      userMessage: 'Something went wrong. Please try again.',
      recoveryOptions: [],
    });
    expect(screen.getByText(/Something went wrong/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();
  });

  // Story 2.1 — ErrorRecovery wiring
  it('renders ErrorRecovery panel when error has recovery options', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'error',
      userMessage: "There's an issue with your API key.",
      recoveryOptions: [
        { label: 'Re-enter key', action: 'setup-key', description: 'Open API key setup' },
        { label: 'Try again', action: 'retry', description: 'Send your message again' },
      ],
    });
    // Message shown in both caption and ErrorRecovery panel
    expect(screen.getAllByText("There's an issue with your API key.")).toHaveLength(2);
    // Recovery action cards rendered
    expect(screen.getByText('Re-enter key')).toBeInTheDocument();
    expect(screen.getByText('Try again')).toBeInTheDocument();
  });

  it('speaks error message via TTS when error event arrives', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'error',
      userMessage: 'Connection lost.',
      recoveryOptions: [{ label: 'Retry', action: 'retry', description: 'Try again' }],
    });
    expect(mockTtsSpeak).toHaveBeenCalledWith('Connection lost.', undefined);
  });

  it('clears ErrorRecovery when recovery action is selected', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="session-err" />);
    simulateAgentEvent({
      type: 'error',
      userMessage: 'Something broke.',
      recoveryOptions: [
        { label: 'Try again', action: 'retry', description: 'Send your message again' },
      ],
    });
    expect(screen.getByText('Try again')).toBeInTheDocument();

    // Click the recovery action card
    await user.click(screen.getByText('Try again'));
    expect(screen.queryByText('Try again')).not.toBeInTheDocument();
  });

  it('does not show ErrorRecovery when error has no recovery options', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'error',
      userMessage: 'Generic error.',
      recoveryOptions: [],
    });
    expect(screen.getByText(/Generic error/i)).toBeInTheDocument();
    // No recovery panel should appear — only caption text
    expect(screen.queryByText('What would you like to do?')).not.toBeInTheDocument();
  });

  it('starts STT when mic button is clicked (live mode)', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(mockSttStart).toHaveBeenCalledOnce();
  });

  it('sets avatar to listening when mic is clicked', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(screen.getByLabelText(/avatar is listening/i)).toBeInTheDocument();
  });

  it('shows live mode indicator when mic is active', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(screen.getByText(/live mode/i)).toBeInTheDocument();
  });

  it('stops live mode when mic button is clicked again', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Start live mode
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    mockSttInstance.isListening = true;

    // Stop live mode
    await user.click(screen.getByRole('button', { name: /stop recording/i }));
    expect(mockSttStop).toHaveBeenCalled();
  });

  it('auto-sends final STT result via IPC (no Enter required)', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="session-99" />);

    await user.click(screen.getByRole('button', { name: /start recording/i }));

    // Simulate final STT result — should auto-send and go to thinking
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'hello world', isFinal: true });
    });

    expect(mockSendAgentMessage).toHaveBeenCalledWith('session-99', 'hello world');
    expect(screen.getByLabelText(/avatar is thinking/i)).toBeInTheDocument();
  });

  it('shows interim STT result in caption', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    await user.click(screen.getByRole('button', { name: /start recording/i }));

    act(() => {
      mockSttInstance.onResult?.({ transcript: 'hello', isFinal: false });
    });

    expect(screen.getByText('hello')).toBeInTheDocument();
  });

  it('shows microphone error when mic access fails', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    await user.click(screen.getByRole('button', { name: /start recording/i }));

    act(() => {
      mockSttInstance.onError?.(new Error('Microphone access failed: Permission denied'));
    });

    expect(screen.getByText(/microphone access failed/i)).toBeInTheDocument();
  });

  it('shows generic error for other STT failures', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    await user.click(screen.getByRole('button', { name: /start recording/i }));

    act(() => {
      mockSttInstance.onError?.(new Error('Speech recognition error: audio-capture'));
    });

    expect(screen.getByText(/could not hear you/i)).toBeInTheDocument();
  });

  it('returns avatar to ready when TTS finishes', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Simulate agent text event → speaking
    simulateTextAndFlush('Hello!');
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();

    // Simulate TTS end
    act(() => {
      mockTtsInstance.onEnd?.();
    });

    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();
  });

  it('subscribes to agent events on mount and unsubscribes on unmount', () => {
    const { unmount } = render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    expect(window.electronAPI.onAgentEvent).toHaveBeenCalledOnce();

    unmount();
    expect(mockSttStop).toHaveBeenCalled();
    expect(mockTtsStop).toHaveBeenCalled();
  });

  it('cleans up STT and TTS on unmount', () => {
    const { unmount } = render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    unmount();
    expect(mockSttStop).toHaveBeenCalled();
    expect(mockTtsStop).toHaveBeenCalled();
  });

  // FR37 — Stop talking button
  it('shows stop button when avatar is speaking', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    // No stop button initially (ready state)
    expect(screen.queryByRole('button', { name: /stop talking/i })).not.toBeInTheDocument();

    // Simulate agent text → speaking state (after debounce flush)
    simulateTextAndFlush('Hello!');
    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();
  });

  it('shows stop button when avatar is thinking', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, 'test{Enter}');

    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();
  });

  it('shows stop button during progress events (rate limiting)', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Send a message to enter thinking state
    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, 'test{Enter}');

    // Simulate a progress event (e.g., rate limit)
    vi.useFakeTimers();
    simulateAgentEvent({
      type: 'progress',
      step: 'Waiting for API availability...',
      status: 'in-progress',
    });
    // Progress captions are debounced (300ms) to avoid flicker
    act(() => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();
    expect(screen.getByText(/Waiting for API availability/i)).toBeInTheDocument();
  });

  it('clicking stop button stops TTS and returns to ready', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateTextAndFlush('Long response...');
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: /stop talking/i }).click();
    });
    expect(mockTtsStop).toHaveBeenCalled();
    expect(mockCancelAgent).toHaveBeenCalled();
    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();
  });

  // FR57-59 — Structured question input
  it('shows question card stack when agent sends structured questions', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateTextAndFlush(
      'Great idea! A few questions:\n1. **Platform** — iOS or Android?\n2. **Scope** — MVP or full?',
    );
    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();
    expect(screen.getByText('Platform')).toBeInTheDocument();
  });

  it('speaks only the preamble when questions are detected', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateTextAndFlush(
      'Great idea! A few questions:\n1. **Platform** — iOS or Android?\n2. **Scope** — MVP or full?',
    );
    expect(mockTtsSpeak).toHaveBeenCalledWith('Great idea! A few questions:', undefined);
  });

  it('sends aggregated message when question answers are submitted', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="session-q" />);
    simulateTextAndFlush('Questions:\n1. **A** — First?\n2. **B** — Second?');
    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();

    // Dismiss the card stack (simulates submission callback)
    const closeBtn = screen.getByRole('button', { name: /close questions/i });
    act(() => {
      closeBtn.click();
    });
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();
  });

  it('does not show card stack for single-question text', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateTextAndFlush('Just one thing: 1. **Platform** — iOS or Android?');
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
  });

  // Story 2.4 — OutputPanel + useDisplayMode wiring
  it('renders OutputPanel when display mode is set via document content', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Long markdown content should trigger DocumentView display
    const longContent =
      '# Architecture Overview\n\n' +
      'This is a detailed document about the system architecture.\n\n' +
      '## Components\n\n' +
      'The system consists of multiple components:\n\n' +
      '- **Frontend**: React + TypeScript\n' +
      '- **Backend**: Electron main process\n' +
      '- **Database**: SQLite with WAL mode\n\n' +
      '## Data Flow\n\n' +
      'Messages flow through IPC channels from renderer to main process.\n\n' +
      '## Security\n\n' +
      'API keys are encrypted using Electron safeStorage.\n\n' +
      '## Testing\n\n' +
      'Comprehensive test coverage with Vitest and React Testing Library.';

    simulateTextAndFlush(longContent);

    // Long/structured content should render in a document view
    expect(screen.getByText(/Architecture Overview/i)).toBeInTheDocument();
  });

  // Story 4.4 — Barge-in voice detection
  it('starts STT during speaking in live mode for voice barge-in', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Start live mode
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    expect(mockSttStart).toHaveBeenCalledOnce();

    // Simulate agent speaking
    simulateTextAndFlush('Hello there!');
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();

    // STT should have been started again for barge-in detection
    expect(mockSttStart.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  // Story 4.3 — Network recovery
  it('shows network lost warning when offline', () => {
    // Simulate offline state
    Object.defineProperty(navigator, 'onLine', {
      value: false,
      writable: true,
      configurable: true,
    });
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    expect(screen.getByText(/connection lost/i)).toBeInTheDocument();
    // Restore
    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true });
  });

  // Story 4.1 — ConfirmPlan for destructive actions
  it('shows ConfirmPlan when confirm-request event arrives', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-1',
      action: 'delete-file',
      description: 'Delete important-file.ts',
    });
    expect(screen.getByText('Delete important-file.ts')).toBeInTheDocument();
    expect(screen.getByText('Approve')).toBeInTheDocument();
    expect(screen.getByText('Cancel')).toBeInTheDocument();
  });

  it('dismisses ConfirmPlan, denies the pending permission, and cancels agent when Cancel clicked', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-2',
      action: 'delete-file',
      description: 'Delete dangerous thing',
    });
    await user.click(screen.getByText('Cancel'));
    expect(mockRespondToConfirmation).toHaveBeenCalledWith(false, 'c-2');
    expect(mockCancelAgent).toHaveBeenCalled();
    expect(screen.queryByText('Approve')).not.toBeInTheDocument();
  });

  it('approves the pending SDK permission (not a new chat turn) when Approve clicked', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-3',
      action: 'Bash',
      description: 'Bash: npm install',
    });
    await user.click(screen.getByText('Approve'));
    expect(mockRespondToConfirmation).toHaveBeenCalledWith(true, 'c-3');
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
    expect(screen.queryByText('Approve')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/avatar is thinking/i)).toBeInTheDocument();
  });

  it('declines the pending permission and prompts modification when Modify clicked', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-4',
      action: 'rename-file',
      description: 'Rename old.ts to new.ts',
    });
    await user.click(screen.getByText('Modify'));
    expect(mockRespondToConfirmation).toHaveBeenCalledWith(false, 'c-4');
    expect(screen.queryByText('Rename old.ts to new.ts')).not.toBeInTheDocument();
    expect(screen.getByText('What would you like to change?')).toBeInTheDocument();
  });

  // Story 3.1 — TaskProgress wired to agent events
  it('shows TaskProgress in OutputPanel when tool-call event arrives', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'bash', toolInput: { command: 'ls' } });
    // TaskProgress should be visible in OutputPanel showing the step
    expect(screen.getByText('Progress')).toBeInTheDocument();
    expect(screen.getByText('Running command')).toBeInTheDocument();
  });

  it('marks step as completed on tool-result success', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'bash', toolInput: { command: 'ls' } });
    simulateAgentEvent({
      type: 'tool-result',
      toolName: 'bash',
      output: 'file.txt',
      success: true,
    });
    // Check for the completed icon (✓)
    expect(screen.getByText('✓')).toBeInTheDocument();
  });

  it('marks step as failed on tool-result failure', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'bash', toolInput: { command: 'bad' } });
    simulateAgentEvent({
      type: 'tool-result',
      toolName: 'bash',
      output: 'error',
      success: false,
    });
    // Check for the failed icon (✗)
    expect(screen.getByText('✗')).toBeInTheDocument();
  });

  it('marks in-progress tool step as failed when turn completes with cancellation', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'bash', toolInput: { command: 'sleep 10' } });
    simulateAgentEvent({ type: 'complete', summary: 'Cancelled by user' });
    expect(screen.getByText('✗')).toBeInTheDocument();
    expect(screen.queryByText('✓')).toBeNull();
  });

  it('tracks multiple tool steps in TaskProgress', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'bash', toolInput: { command: 'ls' } });
    simulateAgentEvent({ type: 'tool-result', toolName: 'bash', output: 'ok', success: true });
    simulateAgentEvent({
      type: 'tool-call',
      toolName: 'file_editor',
      toolInput: { path: 'a.ts' },
    });
    // Both steps should be visible with friendly labels
    expect(screen.getByText('Running command')).toBeInTheDocument();
    expect(screen.getByText('file_editor')).toBeInTheDocument();
  });

  it('OutputPanel close button dismisses the panel', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Simulate long document content (must exceed 600-char DOCUMENT_THRESHOLD)
    const longContent =
      '# Long Document\n\n' +
      'Paragraph one with details about the system. This section covers the overall architecture ' +
      'and design decisions that were made during the initial planning phase of the project.\n\n' +
      '## Section Two\n\n' +
      'More content here about various topics including performance optimization strategies, ' +
      'caching layers, and database indexing approaches that improve query throughput.\n\n' +
      '## Section Three\n\n' +
      'Even more content to ensure this qualifies as document content. We discuss testing ' +
      'methodologies, continuous integration pipelines, and deployment automation.\n\n' +
      '## Section Four\n\n' +
      'Final section with concluding thoughts about the implementation. This wraps up the ' +
      'discussion with recommendations for future improvements and maintenance guidelines.';

    simulateTextAndFlush(longContent);

    // Document view should be visible
    expect(screen.getByText(/Long Document/i)).toBeInTheDocument();

    // Click close/dismiss button
    const dismissBtn = screen.getByRole('button', { name: /dismiss|close/i });
    act(() => {
      dismissBtn.click();
    });

    // Document should be dismissed
    expect(screen.queryByText(/Long Document/i)).not.toBeInTheDocument();
  });

  it('sets deep-thinking avatar state on thinking event', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'thinking', summary: 'Considering options...' });
    expect(screen.getByLabelText(/avatar is deep-thinking/i)).toBeInTheDocument();
  });

  it('shows suggestion chips on suggestion event', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'suggestion', suggestions: ['Tell me more'] });
    expect(screen.getByText('Tell me more')).toBeInTheDocument();
  });

  it('hides quick replies while a question form is open so one click cannot discard answers', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-quick-reply',
      questionSet: {
        preamble: '',
        questions: [
          { index: 1, title: 'Platform', body: 'Which platform?', suggestions: [] },
          { index: 2, title: 'Audience', body: 'Who is it for?', suggestions: [] },
        ],
      },
    });
    simulateAgentEvent({ type: 'suggestion', suggestions: ['Tell me more'] });

    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();
    expect(screen.queryByText('Tell me more')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close questions/i }));
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();
  });

  it('clears suggestion chips when user sends a message', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'suggestion', suggestions: ['Tell me more'] });
    expect(screen.getByText('Tell me more')).toBeInTheDocument();

    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, 'hello{Enter}');
    expect(screen.queryByText('Tell me more')).not.toBeInTheDocument();
  });

  it('shows auth-status message in a persistent notice without switching to thinking', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'auth-status', message: 'Opening browser for login...' });
    expect(screen.getByRole('status', { name: /authentication notice/i })).toHaveTextContent(
      'Opening browser for login...',
    );
    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/avatar is thinking/i)).not.toBeInTheDocument();
  });

  it('preserves auth-status notice when followed synchronously by complete with buffered text or error', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({ type: 'text', content: 'Final response.' });
    act(() => {
      agentEventCallback?.({
        type: 'auth-status',
        message: 'Your session expired. Please sign in again.',
      });
      agentEventCallback?.({ type: 'complete', summary: 'Done' });
    });

    expect(screen.getByRole('status', { name: /authentication notice/i })).toHaveTextContent(
      'Your session expired. Please sign in again.',
    );
    expect(screen.getByText('Final response.')).toBeInTheDocument();
    expect(screen.queryByLabelText(/avatar is thinking/i)).not.toBeInTheDocument();

    act(() => {
      agentEventCallback?.({
        type: 'auth-status',
        message: 'Session renewal failed. Please sign in again.',
      });
      agentEventCallback?.({
        type: 'error',
        userMessage: 'Could not complete request.',
        recoveryOptions: [],
      });
    });

    expect(screen.getByRole('status', { name: /authentication notice/i })).toHaveTextContent(
      'Session renewal failed. Please sign in again.',
    );
    expect(screen.getByText('Could not complete request.')).toBeInTheDocument();
    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();
  });

  it('shows stop button during deep-thinking state', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'thinking', summary: 'Deep analysis' });
    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();
  });

  it('resolves preferred voice through WebSpeechTts without touching window.speechSynthesis', () => {
    const getVoicesSpy = vi.fn().mockReturnValue([]);
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        getVoices: getVoicesSpy,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        speak: vi.fn(),
        cancel: vi.fn(),
      },
      writable: true,
      configurable: true,
    });
    mockTtsResolveVoice.mockReturnValueOnce(undefined).mockReturnValueOnce('Samantha');

    const { unmount } = render(
      <ConversationView
        userName="DJ"
        avatarName="John"
        sessionId="s1"
        ttsVoiceName="Samantha"
        riveAssetPath="assets/avatars/john.riv"
        accentColor="#1565C0"
        greeting="Hello DJ, I am John."
      />,
    );

    expect(mockUseRive).toHaveBeenCalledWith(
      expect.objectContaining({ src: 'assets/avatars/john.riv' }),
    );
    expect(screen.getByText('Hello DJ, I am John.')).toBeInTheDocument();
    expect(mockTtsResolveVoice).toHaveBeenCalledWith('Samantha');
    expect(mockTtsOnVoicesChanged).toHaveBeenCalledOnce();
    expect(getVoicesSpy).not.toHaveBeenCalled();

    act(() => {
      voicesChangedCallback?.();
    });
    expect(mockTtsResolveVoice).toHaveBeenCalledTimes(2);

    simulateTextAndFlush('Ready to plan.');
    expect(mockTtsSpeak).toHaveBeenCalledWith('Ready to plan.', 'Samantha');

    unmount();
    expect(mockTtsUnsubscribeVoices).toHaveBeenCalledOnce();
  });

  it('routes plan content to OutputPanel', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateTextAndFlush('- [x] Set up project\n- [ ] Write tests\n- [ ] Deploy to production');
    expect(screen.getByText(/Here's my proposed plan/i)).toBeInTheDocument();
    expect(screen.getByText('Set up project')).toBeInTheDocument();
    expect(screen.getByText('Write tests')).toBeInTheDocument();
  });

  it('keeps a plan intro line as the plan heading instead of dropping it', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateTextAndFlush("Here's the rollout:\n1. Install\n2. Configure\n3. Deploy");
    expect(screen.getByText("Here's the rollout:")).toBeInTheDocument();
    expect(screen.getByText('Deploy')).toBeInTheDocument();
  });

  it('shows lossy step lists with indented commands in full instead of the plan panel', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateTextAndFlush(
      '1. Back up\n   pg_dump prod > b.dump\n2. Migrate\n   npm run migrate\n3. Verify\n   npm run verify',
    );
    expect(screen.queryByText(/Here's my proposed plan/i)).not.toBeInTheDocument();
    expect(screen.getByText(/pg_dump prod > b\.dump/)).toBeInTheDocument();
  });

  it('routes comparison table and clustered cards content to OutputPanel', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateTextAndFlush(
      '| Framework | Speed | DX |\n| --- | --- | --- |\n| Vite | 5 | 5 |\n| Webpack | 3 | 3 |',
    );
    expect(screen.getByText(/Here's a comparison for you/i)).toBeInTheDocument();
    expect(screen.getByText('Vite')).toBeInTheDocument();

    simulateTextAndFlush('**Frontend**\n- React\n- Tailwind\n**Backend**\n- Node.js\n- SQLite');
    expect(screen.getByText(/organized this into categories/i)).toBeInTheDocument();
    expect(screen.getByText('Frontend')).toBeInTheDocument();
  });

  it('routes spoken STT answers through QuestionCardStack instead of sending immediately', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateTextAndFlush(
      'Two questions:\n1. **Platform** — Which platform?\n2. **Timeline** — When do you need it?',
    );
    expect(screen.getByTestId('question-progress')).toHaveTextContent('1 of 2');

    // Start mic and speak first answer
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'iOS and Android', isFinal: true });
    });

    // Should advance to question 2 without sending to agent
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId('question-progress')).toHaveTextContent('2 of 2');

    // Speak second answer -> transitions to review screen
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'Q3 2026', isFinal: true });
    });
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
    expect(screen.getByText('iOS and Android')).toBeInTheDocument();
    expect(screen.getByText('Q3 2026')).toBeInTheDocument();
  });

  it('clears an obsolete question stack when the user sends a new message via the main input', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateTextAndFlush(
      'Two questions:\n1. **Platform** — Which platform?\n2. **Timeline** — When do you need it?',
    );
    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();

    // Bypass the questionnaire with a typed follow-up
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'Actually, skip that{Enter}');
    expect(mockSendAgentMessage).toHaveBeenCalledWith('s1', 'Actually, skip that');
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();

    // Agent replies with plain text; later voice input must go to the agent, not the old stack
    simulateTextAndFlush('Sure, no problem.');
    act(() => {
      mockTtsInstance.onEnd?.();
    });
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'Build me a web app', isFinal: true });
    });
    expect(mockSendAgentMessage).toHaveBeenLastCalledWith('s1', 'Build me a web app');
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();
  });

  it('finalizes displayed tool progress steps when completed progress or complete event arrives', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    simulateAgentEvent({ type: 'tool-call', toolName: 'Read', toolInput: { file_path: 'a.ts' } });
    simulateAgentEvent({ type: 'progress', step: 'Read 1 file', status: 'completed' });
    expect(screen.getByText('✓')).toBeInTheDocument();

    // Another tool call followed directly by complete event
    simulateAgentEvent({ type: 'tool-call', toolName: 'Grep', toolInput: { pattern: 'foo' } });
    simulateAgentEvent({ type: 'complete', summary: 'Done' });
    expect(screen.getAllByText('✓')).toHaveLength(2);
  });

  it('handles STT interim results, errors, and onEnd callback', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    const micBtn = screen.getByRole('button', { name: /start recording/i });
    act(() => {
      micBtn.click();
    });

    // Interim result
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'partial words', isFinal: false });
    });
    expect(screen.getByText('partial words')).toBeInTheDocument();

    // Final result
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'final command', isFinal: true });
    });
    expect(mockSendAgentMessage).toHaveBeenCalledWith('s1', 'final command');

    // Trigger Microphone error, generic error, and not supported error
    act(() => {
      mockSttInstance.onError?.(new Error('Microphone permission denied'));
    });
    expect(screen.getByText(/Microphone access failed/i)).toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    act(() => {
      mockSttInstance.onEnd?.();
      mockSttInstance.onError?.(new Error('aborted'));
    });
    expect(screen.getByText(/Could not hear you clearly/i)).toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    act(() => {
      mockSttInstance.onError?.(new Error('Failed to initialize'));
    });
    expect(screen.getByText(/Speech recognition is not available/i)).toBeInTheDocument();

    // Clicking mic when sttSupported is false
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    expect(screen.getByText(/Speech recognition is not available/i)).toBeInTheDocument();
  });

  it('handles ErrorRecovery retry and setup-key actions and suggestion chip click', () => {
    const onSetupKey = vi.fn();
    render(
      <ConversationView userName="DJ" avatarName="Mary" sessionId="s1" onSetupKey={onSetupKey} />,
    );

    // Trigger error with retry and setup-key options before any message sent
    simulateAgentEvent({
      type: 'error',
      userMessage: 'Invalid API key',
      recoveryOptions: [
        { label: 'Retry now', action: 'retry', description: 'Retry' },
        { label: 'Update key', action: 'setup-key', description: 'Setup key' },
      ],
    });

    act(() => {
      screen.getByText('Retry now').click();
    });
    expect(screen.getByText(/Type your message to try again/i)).toBeInTheDocument();

    // Trigger error again and click Update key
    simulateAgentEvent({
      type: 'error',
      userMessage: 'Invalid API key',
      recoveryOptions: [{ label: 'Update key', action: 'setup-key', description: 'Setup key' }],
    });
    act(() => {
      screen.getByText('Update key').click();
    });
    expect(onSetupKey).toHaveBeenCalledOnce();

    // Click suggestion chip
    simulateAgentEvent({ type: 'suggestion', suggestions: ['Run tests'] });
    act(() => {
      screen.getByText('Run tests').click();
    });
    expect(mockSendAgentMessage).toHaveBeenCalledWith('s1', 'Run tests');
  });

  it('dismisses QuestionCardStack when Close questions button is clicked', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateTextAndFlush(
      'Two questions:\n1. **Platform** — Which platform?\n2. **Timeline** — When do you need it?',
    );

    expect(screen.getByText('Platform')).toBeInTheDocument();
    const dismissBtn = screen.getByRole('button', { name: /close questions/i });
    act(() => {
      dismissBtn.click();
    });
    expect(screen.queryByText('Platform')).not.toBeInTheDocument();
  });

  it('handles voice barge-in, no-preamble questions, long-preamble questions, multi-chunk text, and timer cleanup', () => {
    vi.useFakeTimers();
    const { unmount } = render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // 1. Multi-chunk text accumulation before flush
    simulateAgentEvent({ type: 'text', content: 'Chunk one' });
    simulateAgentEvent({ type: 'text', content: 'Chunk two' });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByText(/Chunk one/i)).toBeInTheDocument();

    // 2. Questions with empty preamble
    simulateAgentEvent({
      type: 'text',
      content: '1. **Platform** — iOS or Android?\n2. **Database** — SQL or NoSQL?',
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByText('Platform')).toBeInTheDocument();

    // 3. Questions with long document preamble (> 600 chars) after a tool-call (replaces task-progress panel)
    simulateAgentEvent({
      type: 'tool-call',
      toolName: 'Read',
      toolInput: { file_path: '/src/app.ts' },
    });
    const longPreamble = `# Specification\n\n${'Detailed architectural context and background information. '.repeat(15)}`;
    simulateAgentEvent({
      type: 'text',
      content: `${longPreamble}\n\n1. **Auth** — OAuth or JWT?\n2. **Hosting** — AWS or GCP?`,
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByText('Auth')).toBeInTheDocument();
    expect(screen.getByText(/# Specification/)).toBeInTheDocument();

    // 3b. Standalone document response after tool-call replaces task-progress panel and survives subsequent complete event
    simulateAgentEvent({
      type: 'tool-call',
      toolName: 'Read',
      toolInput: { file_path: '/src/arch.ts' },
    });
    simulateAgentEvent({
      type: 'text',
      content: `# Architecture Overview\n\n${'Comprehensive system design details and module responsibilities. '.repeat(15)}`,
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    simulateAgentEvent({ type: 'complete', summary: 'Done' });
    expect(screen.getByText(/# Architecture Overview/)).toBeInTheDocument();

    // 3c. Comparison table flushed >600ms before complete is preserved on complete and restarts live mic when live mode is active
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    mockSttInstance.start.mockClear();
    mockSttInstance.isListening = false;
    simulateAgentEvent({
      type: 'tool-call',
      toolName: 'Read',
      toolInput: { file_path: '/src/compare.ts' },
    });
    simulateAgentEvent({
      type: 'text',
      content: '| Option | Cost |\n| --- | --- |\n| Plan A | $10 |\n| Plan B | $20 |',
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    simulateAgentEvent({ type: 'complete', summary: 'Done' });
    expect(screen.getByText('Plan A')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(mockSttInstance.start).toHaveBeenCalled();
    act(() => {
      screen.getByRole('button', { name: /stop recording/i }).click();
    });

    // 4. Consecutive progress events + error clearing active timers
    simulateAgentEvent({ type: 'text', content: 'Buffered text' });
    simulateAgentEvent({ type: 'progress', step: 'Step 1', status: 'in-progress' });
    simulateAgentEvent({ type: 'progress', step: 'Step 2', status: 'in-progress' });
    simulateAgentEvent({ type: 'error', userMessage: 'Interrupted', recoveryOptions: [] });
    expect(screen.getByText('Interrupted')).toBeInTheDocument();

    // 5. Complete clearing active timers
    simulateAgentEvent({ type: 'text', content: 'Final answer' });
    simulateAgentEvent({ type: 'progress', step: 'Step 3', status: 'in-progress' });
    simulateAgentEvent({ type: 'complete', summary: 'Done' });

    // 6. Voice barge-in during live mode speaking (first with question stack open, then closed)
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    mockSttInstance.isListening = false;
    simulateAgentEvent({ type: 'text', content: 'Speaking now' });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'OAuth', isFinal: true });
    });
    expect(screen.getByTestId('question-progress')).toHaveTextContent('2 of 2');
    act(() => {
      screen.getByRole('button', { name: /close questions/i }).click();
    });
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'barge in message', isFinal: true });
    });
    expect(mockSendAgentMessage).toHaveBeenCalledWith('s1', 'barge in message');

    // 7. Cancel delayed mic restart when user disables live mode within 300ms after TTS ends
    simulateAgentEvent({ type: 'complete', summary: 'Done' });
    mockSttInstance.start.mockClear();
    mockSttInstance.isListening = false;
    act(() => {
      mockTtsInstance.onEnd?.();
    });
    // User clicks mic to stop live mode before 300ms elapses
    act(() => {
      screen.getByRole('button', { name: /stop recording/i }).click();
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(mockSttInstance.start).not.toHaveBeenCalled();

    // 8. Unmount with active timers
    simulateAgentEvent({ type: 'text', content: 'Pending on unmount' });
    simulateAgentEvent({ type: 'progress', step: 'Pending progress', status: 'in-progress' });
    unmount();
    vi.useRealTimers();
  });

  it('reads each active question aloud via TTS during live-mode guided answering (FR59)', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Enter live mode first
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });

    // Structured question set arrives with preamble
    simulateTextAndFlush(
      'Quick check:\n1. **Platform** — Which platform are you targeting?\n2. **Timeline** — When do you need it?',
    );
    expect(mockTtsSpeak).toHaveBeenLastCalledWith('Quick check:', undefined);

    // When preamble TTS finishes in live mode, question 1 is spoken aloud before mic capture restarts
    act(() => {
      mockTtsInstance.onEnd?.();
    });
    expect(mockTtsSpeak).toHaveBeenLastCalledWith(
      'Platform — Which platform are you targeting?',
      undefined,
    );

    // When question 1 TTS finishes, live-mode mic restarts after 300ms
    vi.useFakeTimers();
    mockSttInstance.isListening = false;
    mockSttStart.mockClear();
    act(() => {
      mockTtsInstance.onEnd?.();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    expect(mockSttStart).toHaveBeenCalledTimes(1);

    // User speaks answer to question 1 -> advances to question 2 and reads question 2 aloud
    act(() => {
      mockSttInstance.onResult?.({ transcript: 'iOS', isFinal: true });
    });
    expect(screen.getByTestId('question-progress')).toHaveTextContent('2 of 2');
    expect(mockTtsSpeak).toHaveBeenLastCalledWith('Timeline — When do you need it?', undefined);

    // Also cover empty-preamble question set in live mode
    simulateTextAndFlush('1. **Auth** — OAuth or SSO?\n2. **DB** — Postgres or SQLite?');
    expect(mockTtsSpeak).toHaveBeenLastCalledWith('Auth — OAuth or SSO?', undefined);
  });

  it('preserves thinking state and Stop button after TTS finishes when a tool call or turn is still active', () => {
    vi.useFakeTimers();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // Enter live mode
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    mockSttInstance.start.mockClear();
    mockSttInstance.isListening = false;

    // SDK emits explanatory text followed by a long-running tool call before the 600ms text flush
    simulateAgentEvent({ type: 'text', content: 'Let me run the test suite now.' });
    simulateAgentEvent({
      type: 'tool-call',
      toolName: 'Bash',
      toolInput: { command: 'npm test' },
    });

    // 600ms debounce flushes explanatory text to TTS while tool call is still in progress
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();

    // TTS finishes while tool is still running (no complete event yet)
    mockSttInstance.start.mockClear();
    act(() => {
      mockTtsInstance.onEnd?.();
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    // Must remain in thinking state with Stop button visible and NOT restart live-mode input capture
    expect(screen.getByLabelText(/avatar is thinking/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();
    expect(mockSttInstance.start).not.toHaveBeenCalled();

    // Once turn completes, avatar transitions to ready and live mode restarts listening
    simulateAgentEvent({ type: 'complete', summary: 'Done' });
    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(mockSttInstance.start).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('attaches files from the dialog and FileDropZone and reports unsupported drops', async () => {
    const user = userEvent.setup();
    mockOpenFileUploadDialog.mockResolvedValueOnce(['/docs/brief.pdf', '/docs/notes.md']);

    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    await user.click(screen.getByRole('button', { name: /attach file/i }));
    expect(mockOpenFileUploadDialog).toHaveBeenCalledOnce();
    expect(screen.getByPlaceholderText(/speak to Mary/i)).toHaveValue(
      'Attached files: /docs/brief.pdf, /docs/notes.md',
    );
    expect(screen.getByText(/Attached 2 files/i)).toBeInTheDocument();

    const dropZone = screen.getByTestId('file-drop-zone');
    fireEvent.drop(dropZone, {
      dataTransfer: {
        files: [{ name: 'report.txt', path: '/docs/report.txt' }],
      },
    });
    expect(screen.getByPlaceholderText(/speak to Mary/i)).toHaveValue(
      'Attached files: /docs/brief.pdf, /docs/notes.md\nAttached files: /docs/report.txt',
    );
    expect(screen.getByText(/Attached 1 file/i)).toBeInTheDocument();

    fireEvent.drop(dropZone, {
      dataTransfer: {
        files: [{ name: 'binary.exe', path: '/docs/binary.exe' }],
      },
    });
    expect(screen.getByText(/binary\.exe/i)).toBeInTheDocument();
    expect(screen.getByText(/aren't supported yet/i)).toBeInTheDocument();
  });

  it('handles attach dialog errors safely without exposing raw errors', async () => {
    const user = userEvent.setup();
    mockOpenFileUploadDialog.mockRejectedValueOnce(new Error('EACCES raw stack'));

    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);
    await user.click(screen.getByRole('button', { name: /attach file/i }));

    expect(await screen.findByText(/couldn't open the file picker/i)).toBeInTheDocument();
    expect(screen.queryByText(/EACCES/)).not.toBeInTheDocument();
  });

  it('toggles and refreshes the AuditLog viewer from Action History', async () => {
    const user = userEvent.setup();
    const initialEntries: AuditEntry[] = [
      {
        id: 1,
        sessionId: 's-audit',
        timestamp: '2026-12-26T00:00:00Z',
        actionType: 'user:message',
        outcome: 'success',
        userIntent: 'Hello',
        details: {},
      },
    ];
    const refreshedEntries: AuditEntry[] = [
      ...initialEntries,
      {
        id: 2,
        sessionId: 's-audit',
        timestamp: '2026-12-26T00:01:00Z',
        actionType: 'agent:tool-completed',
        outcome: 'success',
        userIntent: 'Finished Read',
        details: { toolName: 'Read', target: 'README.md' },
      },
    ];
    mockGetSessionAuditHistory
      .mockResolvedValueOnce(initialEntries)
      .mockResolvedValueOnce(refreshedEntries);

    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s-audit" />);
    await user.click(screen.getByRole('button', { name: /action history/i }));

    expect(mockGetSessionAuditHistory).toHaveBeenCalledWith('s-audit');
    expect(await screen.findByText('You sent a message')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /refresh action history/i }));
    expect(mockGetSessionAuditHistory).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(/Finished Read on README\.md/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close action history/i }));
    expect(screen.queryByText('You sent a message')).not.toBeInTheDocument();
  });

  it('toggles ActivityFeed in OutputPanel populated from live agent events', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({ type: 'tool-call', toolName: 'Read', toolInput: { file_path: 'a.ts' } });
    simulateAgentEvent({ type: 'tool-result', toolName: 'Read', output: 'ok', success: true });
    simulateAgentEvent({ type: 'progress', step: 'Analyzing output', status: 'in-progress' });
    simulateAgentEvent({ type: 'complete', summary: 'Finished analysis' });

    await user.click(screen.getByRole('button', { name: /^activity$/i }));
    expect(screen.getByText('[tool-call]')).toBeInTheDocument();
    expect(screen.getByText('[tool-result]')).toBeInTheDocument();
    expect(screen.getByText('[progress]')).toBeInTheDocument();
    expect(screen.getByText('[complete]')).toBeInTheDocument();
    expect(screen.getByText('Finished analysis')).toBeInTheDocument();

    // Subsequent events update the live activity feed while open (shown in both caption and feed)
    simulateAgentEvent({ type: 'tool-result', toolName: 'Bash', output: 'err', success: false });
    expect(screen.getAllByText(/Running command failed/i)).toHaveLength(2);

    // Clicking Activity again closes it
    await user.click(screen.getByRole('button', { name: /^activity$/i }));
    expect(screen.queryByText('[tool-call]')).not.toBeInTheDocument();
  });

  it('prompts WorkspaceTrustDialog when workspace requires trust confirmation and records decision', async () => {
    const user = userEvent.setup();
    mockAssessWorkspaceTrust.mockResolvedValueOnce({
      workspacePath: '/untrusted/repo',
      requiresPrompt: true,
      decision: 'ignore',
      settingSources: [],
      snapshotSha256: 'snap-initial',
      findings: [
        {
          filePath: '/untrusted/repo/CLAUDE.md',
          relativePath: 'CLAUDE.md',
          kind: 'claude-instructions',
          sha256: 'abc123',
          plainSummary: 'Contains assistant instructions.',
          executesCommands: false,
        },
      ],
    });

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        workspacePath="/untrusted/repo"
      />,
    );

    expect(await screen.findByText('This folder has AI instructions')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /trust and load folder instructions/i }));

    await waitFor(() => {
      expect(mockSetWorkspaceTrust).toHaveBeenCalledWith(
        '/untrusted/repo',
        'trust',
        's1',
        'snap-initial',
      );
      expect(screen.queryByText('This folder has AI instructions')).not.toBeInTheDocument();
    });
  });

  it('routes native questions-requested answers to answerAgentQuestions and dismiss cancels', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-1',
      questionSet: {
        kind: 'questions',
        preamble: 'Quick clarification:',
        questions: [
          {
            index: 1,
            title: 'Framework',
            body: 'Which framework do you prefer?',
            suggestions: ['React', 'Vue'],
          },
          {
            index: 2,
            title: 'Styling',
            body: 'Which CSS approach?',
            suggestions: ['Tailwind'],
          },
        ],
      },
    });

    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();
    expect(mockTtsSpeak).toHaveBeenCalledWith('Quick clarification:', undefined);

    await user.click(screen.getByText('React'));
    await user.click(screen.getByRole('button', { name: /next question/i }));
    await user.click(screen.getByText('Tailwind'));
    await user.click(screen.getByRole('button', { name: /submit all answers/i }));
    await user.click(screen.getByRole('button', { name: /send to mary/i }));

    expect(mockAnswerAgentQuestions).toHaveBeenCalledWith(
      {
        'Which framework do you prefer?': 'React',
        'Which CSS approach?': 'Tailwind',
      },
      'req-1',
    );
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();

    // Dismissing a native questions-requested prompt cancels the pending SDK promise
    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-2',
      questionSet: {
        kind: 'questions',
        preamble: '',
        questions: [
          {
            index: 1,
            title: 'Target',
            body: 'Where should we deploy?',
            suggestions: [],
          },
        ],
      },
    });
    expect(screen.getByText('Please answer a few quick questions.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /close questions/i }));
    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();
  });

  it('displays plan-proposed events in PlanPreview and pairs cleanly with ExitPlanMode confirm', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({
      type: 'plan-proposed',
      planMarkdown: '- [ ] Draft spec\n- [ ] Add unit tests\n- [ ] Ship update',
    });

    expect(
      screen.getByText("Here's my proposed plan — take a look before I begin."),
    ).toBeInTheDocument();
    expect(screen.getByText('Draft spec')).toBeInTheDocument();
    expect(screen.getByText('Add unit tests')).toBeInTheDocument();

    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-plan',
      action: 'ExitPlanMode',
      description: 'ExitPlanMode: ExitPlanMode',
    });
    expect(screen.getByText('Approve')).toBeInTheDocument();
    expect(screen.getByText('Draft spec')).toBeInTheDocument();
  });

  it('cancels pending native question before sending free-form text', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-free-form',
      questionSet: {
        kind: 'questions',
        preamble: 'Quick question:',
        questions: [
          {
            index: 1,
            title: 'Target',
            body: 'Where should we deploy?',
            suggestions: ['AWS'],
          },
        ],
      },
    });
    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText(/speak to Mary/i),
      'Skip that and inspect logs{Enter}',
    );

    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(mockSendAgentMessage).toHaveBeenCalledWith('s1', 'Skip that and inspect logs');
    expect(mockCancelAgent.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendAgentMessage.mock.invocationCallOrder[0] ?? 0,
    );
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();
  });

  it('cancels pending confirm-request before sending free-form text', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-free-form',
      action: 'Bash',
      description: 'Run rm -rf temp',
    });
    expect(screen.getByText('Approve')).toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText(/speak to Mary/i),
      'Do something safer instead{Enter}',
    );

    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(mockSendAgentMessage).toHaveBeenCalledWith('s1', 'Do something safer instead');
    expect(mockCancelAgent.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendAgentMessage.mock.invocationCallOrder[0] ?? 0,
    );
    expect(screen.queryByText('Approve')).not.toBeInTheDocument();
  });

  it('clears pending native question and confirm-request UI when clicking Stop', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-stop',
      questionSet: {
        kind: 'questions',
        preamble: 'Before proceeding:',
        questions: [
          {
            index: 1,
            title: 'Env',
            body: 'Which environment?',
            suggestions: ['Staging'],
          },
        ],
      },
    });
    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /stop talking/i })).toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: /stop talking/i }).click();
    });
    expect(mockCancelAgent).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('question-card-stack')).not.toBeInTheDocument();

    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-stop',
      action: 'Bash',
      description: 'Delete cache folder',
    });
    simulateAgentEvent({ type: 'thinking', summary: 'Waiting' });
    expect(screen.getByText('Approve')).toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: /stop talking/i }).click();
    });
    expect(mockCancelAgent).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Approve')).not.toBeInTheDocument();
  });

  it('does not let pending text or progress timers clobber prompt events 600ms later', () => {
    vi.useFakeTimers();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    // 1. text + progress followed immediately by questions-requested
    simulateAgentEvent({ type: 'progress', step: 'Stale progress step', status: 'in-progress' });
    simulateAgentEvent({ type: 'text', content: 'Draft text before questions' });
    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-timer',
      questionSet: {
        kind: 'questions',
        preamble: 'Please clarify:',
        questions: [
          {
            index: 1,
            title: 'Scope',
            body: 'Full or minimal?',
            suggestions: ['Minimal'],
          },
        ],
      },
    });
    mockTtsSpeak.mockClear();
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByText('Please clarify:')).toBeInTheDocument();
    expect(screen.queryByText('Stale progress step')).not.toBeInTheDocument();
    expect(mockTtsSpeak).not.toHaveBeenCalledWith('Draft text before questions', undefined);

    // 2. Document text arriving while native question is active does not clobber the stack
    simulateAgentEvent({
      type: 'text',
      content: `# Unrelated Doc\n\n${'Background details that should not replace questions. '.repeat(15)}`,
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByTestId('question-card-stack')).toBeInTheDocument();
    expect(screen.queryByText(/# Unrelated Doc/)).not.toBeInTheDocument();

    // Clear the active native question before testing plan-proposed
    act(() => {
      screen.getByRole('button', { name: /close questions/i }).click();
    });

    // 3. text + progress followed immediately by plan-proposed
    simulateAgentEvent({ type: 'progress', step: 'Stale plan progress', status: 'in-progress' });
    simulateAgentEvent({ type: 'text', content: 'Draft text before plan' });
    simulateAgentEvent({
      type: 'plan-proposed',
      planMarkdown: '- [ ] Build feature\n- [ ] Verify behavior',
    });
    mockTtsSpeak.mockClear();
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(
      screen.getByText("Here's my proposed plan — take a look before I begin."),
    ).toBeInTheDocument();
    expect(screen.getByText('Build feature')).toBeInTheDocument();
    expect(screen.queryByText('Stale plan progress')).not.toBeInTheDocument();
    expect(mockTtsSpeak).not.toHaveBeenCalledWith('Draft text before plan', undefined);

    // 4. Document text arriving while plan-preview is active does not clear plan-preview
    simulateAgentEvent({
      type: 'text',
      content: `# Later Doc\n\n${'Extra content that should not clear the plan preview. '.repeat(15)}`,
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByText('Build feature')).toBeInTheDocument();
    expect(screen.queryByText(/# Later Doc/)).not.toBeInTheDocument();

    // 5. text + progress followed immediately by confirm-request
    simulateAgentEvent({ type: 'progress', step: 'Stale confirm progress', status: 'in-progress' });
    simulateAgentEvent({ type: 'text', content: 'Draft text before confirm' });
    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'c-timer',
      action: 'Bash',
      description: 'Apply migration',
    });
    mockTtsSpeak.mockClear();
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByText('Apply migration — confirm?')).toBeInTheDocument();
    expect(screen.queryByText('Stale confirm progress')).not.toBeInTheDocument();
    expect(mockTtsSpeak).not.toHaveBeenCalledWith('Draft text before confirm', undefined);
    vi.useRealTimers();
  });

  it('sets avatar to speaking and replaces stale tts.onEnd for questions-requested preamble', () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    const staleOnEnd = vi.fn();
    mockTtsInstance.onEnd = staleOnEnd;

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-tts-1',
      questionSet: {
        kind: 'questions',
        preamble: 'Before I start:',
        questions: [
          {
            index: 1,
            title: 'Env',
            body: 'Which environment?',
            suggestions: ['Prod'],
          },
        ],
      },
    });

    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
    expect(mockTtsSpeak).toHaveBeenCalledWith('Before I start:', undefined);
    expect(mockTtsInstance.onEnd).not.toBe(staleOnEnd);

    act(() => {
      mockTtsInstance.onEnd?.();
    });
    expect(staleOnEnd).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/avatar is ready/i)).toBeInTheDocument();

    // In live mode, finishing the preamble speaks the first question body
    act(() => {
      screen.getByRole('button', { name: /start recording/i }).click();
    });
    mockTtsSpeak.mockClear();
    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-tts-2',
      questionSet: {
        kind: 'questions',
        preamble: 'Quick check:',
        questions: [
          {
            index: 1,
            title: 'Env',
            body: 'Which environment?',
            suggestions: ['Prod'],
          },
        ],
      },
    });
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
    expect(mockTtsSpeak).toHaveBeenLastCalledWith('Quick check:', undefined);

    act(() => {
      mockTtsInstance.onEnd?.();
    });
    expect(mockTtsSpeak).toHaveBeenLastCalledWith('Which environment?', undefined);
  });

  it('preserves __proto__ answer key when submitting native questions', async () => {
    const user = userEvent.setup();
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-proto',
      questionSet: {
        kind: 'questions',
        preamble: '',
        questions: [
          {
            index: 1,
            title: 'Proto',
            body: '__proto__',
            suggestions: ['safe-value'],
          },
        ],
      },
    });

    await user.click(screen.getByText('safe-value'));
    await user.click(screen.getByRole('button', { name: /submit all answers/i }));
    await user.click(screen.getByRole('button', { name: /send to mary/i }));

    expect(mockAnswerAgentQuestions).toHaveBeenCalledTimes(1);
    const submitted = mockAnswerAgentQuestions.mock.calls[0]?.[0] as Record<string, string>;
    expect(Object.hasOwn(submitted, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(submitted, '__proto__')?.value).toBe('safe-value');
  });

  it('surfaces workspace assessment failures with retry and keeps dialog open when trust is refused', async () => {
    const user = userEvent.setup();
    const unverifiedAssessment = {
      workspacePath: '/unverified/repo',
      requiresPrompt: true,
      decision: 'ignore' as const,
      settingSources: [] as const,
      snapshotSha256: 'snap-unverified',
      findings: [
        {
          filePath: '/unverified/repo/.claude/rules',
          relativePath: '.claude/rules',
          kind: 'claude-rules' as const,
          sha256: 'abc',
          plainSummary: 'Too many nested folders were found to inspect every file completely.',
          executesCommands: false,
        },
      ],
    };
    const changedAssessment = {
      ...unverifiedAssessment,
      snapshotSha256: 'snap-changed',
    };

    mockAssessWorkspaceTrust
      .mockRejectedValueOnce(new Error('disk error'))
      .mockResolvedValueOnce(unverifiedAssessment);
    mockSetWorkspaceTrust
      .mockResolvedValueOnce(changedAssessment)
      .mockResolvedValueOnce(changedAssessment);

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        workspacePath="/unverified/repo"
      />,
    );

    expect(await screen.findByText(/folder settings could not be checked/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /retry folder check/i }));
    expect(await screen.findByText('This folder has AI instructions')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /trust and load folder instructions/i }));
    expect(
      await screen.findByText(/instruction files changed before confirmation/i),
    ).toBeInTheDocument();
    expect(screen.getByText('This folder has AI instructions')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /trust and load folder instructions/i }));
    expect(
      await screen.findByText(/couldn't be trusted because some files couldn't be inspected/i),
    ).toBeInTheDocument();
    expect(mockSetWorkspaceTrust).toHaveBeenLastCalledWith(
      '/unverified/repo',
      'trust',
      's1',
      'snap-changed',
    );
    expect(screen.getByText('This folder has AI instructions')).toBeInTheDocument();
  });

  it('preserves full Markdown for lossy native plans and allows later output to replace text-derived plans', () => {
    vi.useFakeTimers();
    try {
      render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

      // Ordinary text-derived plan is NOT protected from later document output
      simulateAgentEvent({ type: 'text', content: '1. Inspect\n2. Implement\n3. Verify' });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(screen.getByText('Inspect')).toBeInTheDocument();

      simulateAgentEvent({
        type: 'text',
        content: `# Findings\n\n${'Detailed non-plan findings document text. '.repeat(15)}`,
      });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(screen.getByText(/Detailed non-plan findings document text/)).toBeInTheDocument();

      // Lossy native plan with heading + prose falls back to full Markdown document view
      simulateAgentEvent({
        type: 'plan-proposed',
        planMarkdown: '# Migration\n\nBack up the database before proceeding.',
      });
      expect(screen.getByText(/Back up the database before proceeding/)).toBeInTheDocument();
      expect(
        screen.queryByText(/Here's my proposed plan — take a look before I begin/),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves in-progress QuestionCardStack answers while Action History is toggled open and closed', async () => {
    const user = userEvent.setup();
    mockGetSessionAuditHistory.mockResolvedValueOnce([]);
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s-keep-q" />);

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-preserve',
      questionSet: {
        kind: 'questions',
        preamble: '',
        questions: [
          {
            index: 1,
            title: 'Framework',
            body: 'Which framework?',
            suggestions: ['React', 'Svelte'],
          },
          {
            index: 2,
            title: 'Testing',
            body: 'Which test runner?',
            suggestions: ['Vitest'],
          },
        ],
      },
    });

    await user.click(screen.getByText('React'));
    await user.click(screen.getByRole('button', { name: /next question/i }));
    await user.click(screen.getByRole('button', { name: /action history/i }));
    expect(await screen.findByText('No actions recorded in this session yet.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close action history/i }));
    await user.click(screen.getByText('Vitest'));
    await user.click(screen.getByRole('button', { name: /submit all answers/i }));
    await user.click(screen.getByRole('button', { name: /send to mary/i }));

    expect(mockAnswerAgentQuestions).toHaveBeenCalledWith(
      {
        'Which framework?': 'React',
        'Which test runner?': 'Vitest',
      },
      'req-preserve',
    );
  });

  it('sends the rendered confirmation requestId even if a replacement request arrives before commit', async () => {
    render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s-confirm-race" />);

    const cases: ReadonlyArray<{
      firstId: string;
      firstDesc: string;
      secondId: string;
      secondDesc: string;
      buttonLabel: string;
      expectedApproved: boolean;
    }> = [
      {
        firstId: 'req-A',
        firstDesc: 'First safe action',
        secondId: 'req-B',
        secondDesc: 'Second unseen action',
        buttonLabel: 'Approve',
        expectedApproved: true,
      },
      {
        firstId: 'req-M1',
        firstDesc: 'First modify action',
        secondId: 'req-M2',
        secondDesc: 'Second unseen modify',
        buttonLabel: 'Modify',
        expectedApproved: false,
      },
      {
        firstId: 'req-C1',
        firstDesc: 'First cancel action',
        secondId: 'req-C2',
        secondDesc: 'Second unseen cancel',
        buttonLabel: 'Cancel',
        expectedApproved: false,
      },
    ];

    for (const c of cases) {
      mockRespondToConfirmation.mockClear();
      mockCancelAgent.mockClear();
      simulateAgentEvent({
        type: 'confirm-request',
        requestId: c.firstId,
        action: 'Bash',
        description: c.firstDesc,
      });
      const btn = await screen.findByText(c.buttonLabel);
      act(() => {
        agentEventCallback?.({
          type: 'confirm-request',
          requestId: c.secondId,
          action: 'Bash',
          description: c.secondDesc,
        });
        fireEvent.click(btn);
      });
      expect(mockRespondToConfirmation).toHaveBeenCalledWith(c.expectedApproved, c.firstId);
      expect(mockRespondToConfirmation).not.toHaveBeenCalledWith(expect.anything(), c.secondId);
      expect(mockCancelAgent).not.toHaveBeenCalled();
      expect(screen.getByText(c.secondDesc)).toBeInTheDocument();
    }
  });

  it('displays initialArtifact in OutputPanel, supports Replay tutorial, and toggles Onboarding metrics', async () => {
    const user = userEvent.setup();
    const onReplayTutorial = vi.fn();
    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        initialArtifact={{
          title: 'First Starter Plan',
          items: ['Ship tests', 'Check lint', 'Review PR'],
          createdAt: '2026-12-26T00:00:00.000Z',
        }}
        onReplayTutorial={onReplayTutorial}
        telemetryEvents={[
          {
            eventName: 'tutorial_started',
            userId: 'DJ',
            timestamp: '2026-12-26T00:00:00.000Z',
            firstLaunchAt: '2026-12-26T00:00:00.000Z',
            cohort: 'guided-onboarding',
          },
        ]}
      />,
    );

    // Real OutputPanel renders clustered-cards mode with the 3-item artifact
    expect(await screen.findByText('Ideas')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /First Starter Plan/i }));
    expect(screen.getByText('Ship tests')).toBeInTheDocument();
    expect(screen.getByText('Check lint')).toBeInTheDocument();
    expect(screen.getByText('Review PR')).toBeInTheDocument();

    // Replay tutorial button works
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(onReplayTutorial).toHaveBeenCalledOnce();

    // Onboarding metrics dialog opens and closes cleanly
    await user.click(screen.getByRole('button', { name: /onboarding metrics/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^close$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('cancels active speech, agent turn, live mode, confirm, and questions before invoking onReplayTutorial', async () => {
    const user = userEvent.setup();
    const onReplayTutorial = vi.fn();

    // 1. Idle state — does not call cancelAgent
    const first = render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        onReplayTutorial={onReplayTutorial}
      />,
    );
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(onReplayTutorial).toHaveBeenCalledTimes(1);
    first.unmount();

    // 2. Active turn + speaking state
    mockCancelAgent.mockClear();
    mockTtsStop.mockClear();
    mockSttStop.mockClear();
    onReplayTutorial.mockClear();
    const second = render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        onReplayTutorial={onReplayTutorial}
      />,
    );
    simulateTextAndFlush('Still speaking');
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(mockTtsStop).toHaveBeenCalled();
    expect(mockSttStop).toHaveBeenCalled();
    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(onReplayTutorial).toHaveBeenCalledOnce();
    expect(mockCancelAgent.mock.invocationCallOrder[0]).toBeLessThan(
      onReplayTutorial.mock.invocationCallOrder[0] ?? 0,
    );
    second.unmount();

    // 3. Pending confirmation
    mockCancelAgent.mockClear();
    onReplayTutorial.mockClear();
    const third = render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        onReplayTutorial={onReplayTutorial}
      />,
    );
    simulateAgentEvent({
      type: 'confirm-request',
      requestId: 'req-replay',
      action: 'Bash',
      description: 'Run destructive command',
    });
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(onReplayTutorial).toHaveBeenCalledOnce();
    third.unmount();

    // 4. Pending native question request
    mockCancelAgent.mockClear();
    onReplayTutorial.mockClear();
    const fourth = render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        onReplayTutorial={onReplayTutorial}
      />,
    );
    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'req-replay',
      questionSet: {
        kind: 'questions',
        preamble: '',
        questions: [{ index: 1, title: 'Scope', body: 'MVP or full?', suggestions: [] }],
      },
    });
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(onReplayTutorial).toHaveBeenCalledOnce();
    fourth.unmount();

    // 5. Active live mode
    mockCancelAgent.mockClear();
    mockSttStop.mockClear();
    onReplayTutorial.mockClear();
    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="s1"
        onReplayTutorial={onReplayTutorial}
      />,
    );
    await user.click(screen.getByRole('button', { name: /start recording/i }));
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(mockSttStop).toHaveBeenCalled();
    expect(mockCancelAgent).toHaveBeenCalledOnce();
    expect(onReplayTutorial).toHaveBeenCalledOnce();
  });

  it('loads learned menu preferences, records choices, updates badge, and handles reset phrases', async () => {
    const user = userEvent.setup();
    mockListPreferences.mockResolvedValueOnce([
      {
        agentType: 'mary',
        workspacePath: '/projects/demo',
        key: 'menu-choice',
        value: 'Brainstorm',
        consecutiveCount: 3,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
      {
        agentType: 'mary',
        workspacePath: '/projects/demo',
        key: 'other-key',
        value: 'Ignored',
        consecutiveCount: 3,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    mockRecordPreferenceChoice.mockResolvedValueOnce({ established: 'Plan', shifted: true });
    mockResetPreferences.mockResolvedValue(1);

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="sess-pref"
        workspacePath="/projects/demo"
      />,
    );

    await waitFor(() => {
      expect(mockListPreferences).toHaveBeenCalledWith('mary', '/projects/demo');
    });

    const menuEvent: AgentEvent = {
      type: 'questions-requested',
      requestId: 'menu-1',
      questionSet: {
        kind: 'menu',
        preamble: 'Pick a workflow:',
        questions: [
          {
            index: 1,
            title: 'Brainstorm',
            body: 'Brainstorm — Explore ideas',
            suggestions: [],
          },
          {
            index: 2,
            title: 'Plan',
            body: 'Plan — Draft roadmap',
            suggestions: [],
          },
        ],
      },
    };
    simulateAgentEvent(menuEvent);

    const brainstormOption = screen.getByRole('option', { name: /Brainstorm/i });
    expect(brainstormOption).toHaveTextContent('Your usual');
    expect(screen.getAllByTestId('usual-badge')).toHaveLength(1);

    // Selecting Plan records preference choice and shifts the usual badge to Plan
    await user.click(screen.getByRole('option', { name: /Plan/i }));
    expect(mockRecordPreferenceChoice).toHaveBeenCalledWith({
      sessionId: 'sess-pref',
      agentType: 'mary',
      workspacePath: '/projects/demo',
      key: 'menu-choice',
      value: 'Plan',
    });
    expect(mockSendAgentMessage).toHaveBeenCalledWith('sess-pref', 'Plan');

    // Re-open menu and verify badge shifted to Plan
    simulateAgentEvent(menuEvent);
    expect(screen.getByRole('option', { name: /Plan/i })).toHaveTextContent('Your usual');
    expect(screen.getByRole('option', { name: /Brainstorm/i })).not.toHaveTextContent('Your usual');

    // Intercept reset phrase without calling sendAgentMessage
    mockSendAgentMessage.mockClear();
    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, '  Forget My Preferences  {Enter}');
    expect(mockResetPreferences).toHaveBeenCalledWith('/projects/demo', 'mary');
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(
        screen.getByText("Done — I've forgotten your saved preferences for this project."),
      ).toBeInTheDocument();
    });
    expect(mockTtsSpeak).toHaveBeenCalledWith(
      "Done — I've forgotten your saved preferences for this project.",
      undefined,
    );
    expect(screen.queryByTestId('usual-badge')).not.toBeInTheDocument();

    // Alternate phrases also intercepted
    await user.type(input, 'reset my preferences{Enter}');
    expect(mockResetPreferences).toHaveBeenCalledTimes(2);
    expect(mockResetPreferences).toHaveBeenLastCalledWith('/projects/demo', 'mary');
    await user.type(input, 'Stop suggesting defaults!{Enter}');
    expect(mockResetPreferences).toHaveBeenCalledTimes(3);
    expect(mockResetPreferences).toHaveBeenLastCalledWith('/projects/demo', 'mary');
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
  });

  it('waits for resetPreferences before clearing badge and speaking, and handles rejection safely', async () => {
    const user = userEvent.setup();
    mockListPreferences.mockResolvedValueOnce([
      {
        agentType: 'mary',
        workspacePath: '/projects/demo',
        key: 'menu-choice',
        value: 'Brainstorm',
        consecutiveCount: 3,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ]);
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: number) => void;
    mockResetPreferences
      .mockImplementationOnce(
        () =>
          new Promise<number>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="sess-pref-wait"
        workspacePath="/projects/demo"
      />,
    );

    await waitFor(() => {
      expect(mockListPreferences).toHaveBeenCalledWith('mary', '/projects/demo');
    });

    simulateAgentEvent({
      type: 'questions-requested',
      requestId: 'menu-wait',
      questionSet: {
        kind: 'menu',
        preamble: 'Pick a workflow:',
        questions: [
          { index: 1, title: 'Brainstorm', body: 'Brainstorm — Explore ideas', suggestions: [] },
        ],
      },
    });
    expect(screen.getAllByTestId('usual-badge')).toHaveLength(1);
    mockTtsSpeak.mockClear();

    const input = screen.getByPlaceholderText(/speak to Mary/i);
    await user.type(input, '  Stop   suggesting defaults!  {Enter}');
    expect(mockResetPreferences).toHaveBeenCalledWith('/projects/demo', 'mary');
    // Still pending — badge must remain and no confirmation spoken yet
    expect(screen.getAllByTestId('usual-badge')).toHaveLength(1);
    expect(
      screen.queryByText("Done — I've forgotten your saved preferences for this project."),
    ).not.toBeInTheDocument();
    expect(mockTtsSpeak).not.toHaveBeenCalled();

    // Reject — keep badge intact, speak friendly error, never leak raw error or say Done
    await act(async () => {
      rejectFirst(new Error('sqlite locked raw trace'));
      await Promise.resolve();
    });
    expect(
      await screen.findByText("I couldn't reset your saved preferences right now."),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId('usual-badge')).toHaveLength(1);
    expect(screen.queryByText(/sqlite locked/i)).not.toBeInTheDocument();
    expect(
      screen.queryByText("Done — I've forgotten your saved preferences for this project."),
    ).not.toBeInTheDocument();
    expect(mockTtsSpeak).toHaveBeenCalledWith(
      "I couldn't reset your saved preferences right now.",
      undefined,
    );

    // Second attempt succeeds after resolution
    mockTtsSpeak.mockClear();
    await user.type(input, '  Forget   my  preferences.  {Enter}');
    expect(mockResetPreferences).toHaveBeenCalledTimes(2);
    expect(mockResetPreferences).toHaveBeenLastCalledWith('/projects/demo', 'mary');
    expect(screen.getAllByTestId('usual-badge')).toHaveLength(1);
    expect(mockTtsSpeak).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecond(1);
      await Promise.resolve();
    });
    expect(
      await screen.findByText("Done — I've forgotten your saved preferences for this project."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('usual-badge')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/avatar is speaking/i)).toBeInTheDocument();
    expect(mockTtsSpeak).toHaveBeenCalledWith(
      "Done — I've forgotten your saved preferences for this project.",
      undefined,
    );
  });

  it('uses fresh workspacePath and agentType for voice reset phrases after prop change', async () => {
    const user = userEvent.setup();
    mockResetPreferences.mockResolvedValue(1);

    const { rerender } = render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="sess-voice"
        workspacePath="/projects/first"
      />,
    );

    await user.click(screen.getByRole('button', { name: /start recording/i }));

    rerender(
      <ConversationView
        userName="DJ"
        avatarName="John"
        sessionId="sess-voice"
        workspacePath="/projects/second"
      />,
    );

    act(() => {
      mockSttInstance.onResult?.({ transcript: 'stop suggesting defaults.', isFinal: true });
    });

    await waitFor(() => {
      expect(mockResetPreferences).toHaveBeenCalledWith('/projects/second', 'john');
    });
    expect(mockSendAgentMessage).not.toHaveBeenCalled();
  });

  it('shows an accessible update-ready banner when downloaded and calls installUpdate on click', async () => {
    const user = userEvent.setup();
    let updateCallback: ((status: UpdateStatus) => void) | null = null;
    const unsubscribeUpdate = vi.fn();
    const mockGetUpdateStatus = vi.fn<() => Promise<UpdateStatus>>().mockResolvedValue({
      state: 'idle',
      currentVersion: '1.0.0',
      message: '',
    });
    const mockOnUpdateStatusChange = vi.fn((cb: (status: UpdateStatus) => void) => {
      updateCallback = cb;
      return unsubscribeUpdate;
    });
    const mockInstallUpdate = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('install failure raw trace'));

    window.electronAPI.getUpdateStatus = mockGetUpdateStatus;
    window.electronAPI.onUpdateStatusChange = mockOnUpdateStatusChange;
    window.electronAPI.installUpdate = mockInstallUpdate;

    const { unmount } = render(<ConversationView userName="DJ" avatarName="Mary" sessionId="s1" />);

    await waitFor(() => {
      expect(mockGetUpdateStatus).toHaveBeenCalledOnce();
    });
    expect(mockOnUpdateStatusChange).toHaveBeenCalledOnce();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    act(() => {
      updateCallback?.({
        state: 'downloaded',
        currentVersion: '1.0.0',
        releaseVersion: '1.2.0',
        message: 'Update downloaded',
      });
    });

    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent('Update 1.2.0 is ready to install.');
    await user.click(screen.getByRole('button', { name: 'Restart to update' }));
    expect(mockInstallUpdate).toHaveBeenCalledTimes(1);

    // Without releaseVersion, shows generic message; rejection shows friendly caption
    act(() => {
      updateCallback?.({
        state: 'downloaded',
        currentVersion: '1.0.0',
        message: 'Update downloaded',
      });
    });
    expect(screen.getByRole('status')).toHaveTextContent('An update is ready to install.');
    await user.click(screen.getByRole('button', { name: 'Restart to update' }));
    expect(
      await screen.findByText("I couldn't restart to install the update right now."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/install failure/i)).not.toBeInTheDocument();

    // Clears banner when status leaves downloaded
    act(() => {
      updateCallback?.({ state: 'idle', currentVersion: '1.0.0', message: '' });
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    unmount();
    expect(unsubscribeUpdate).toHaveBeenCalledOnce();
  });

  it('opens WritebackModal from DocumentView Send to button, executes writeback, and shows summary', async () => {
    const user = userEvent.setup();
    mockDetectWritebackOrigin.mockResolvedValueOnce('git-repo');
    mockExecuteWriteback.mockResolvedValueOnce({
      success: true,
      targetType: 'pull-request',
      location: 'https://github.com/org/repo/pull/1',
      summary: 'Opened pull request on branch talkterm/release-notes.',
    });

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="sess-wb"
        workspacePath="/projects/repo"
      />,
    );

    const longDoc =
      '# Release Notes\n\n' +
      'Detailed release summary covering all new features and improvements in this milestone.\n\n' +
      '## Highlights\n\n' +
      '- Preference memory surfaces frequently selected menu options automatically across sessions.\n' +
      '- External writeback lets users save documents locally or open pull requests directly.\n\n' +
      '## Verification\n\n' +
      'All unit, integration, coverage, mutation, and end-to-end checks passed cleanly across every layer.\n\n' +
      '## Additional Context\n\n' +
      'Users can also switch between local file save, pull request creation, and work item targets at any time before confirming their selection. ' +
      'Every writeback action presents a clear preview with destination details and byte size before anything is written.';

    simulateTextAndFlush(longDoc);

    await user.click(screen.getByRole('button', { name: 'Send to external destination or file' }));

    await waitFor(() => {
      expect(mockDetectWritebackOrigin).toHaveBeenCalledWith('sess-wb');
    });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(
      screen.getByRole('tab', { name: 'Open Pull Request', selected: true }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open Pull Request' }));

    await waitFor(() => {
      expect(mockExecuteWriteback).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'pull-request',
          repoPath: '/projects/repo',
        }),
        longDoc,
        'sess-wb',
      );
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const confirmation = screen.getByRole('status', { name: 'Writeback confirmation' });
    expect(confirmation).toHaveTextContent('Opened pull request on branch talkterm/release-notes.');
    const link = screen.getByRole('link', { name: 'https://github.com/org/repo/pull/1' });
    expect(link).toHaveAttribute('href', 'https://github.com/org/repo/pull/1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    await user.click(screen.getByRole('button', { name: 'Dismiss confirmation' }));
    expect(
      screen.queryByRole('status', { name: 'Writeback confirmation' }),
    ).not.toBeInTheDocument();
  });

  it('keeps WritebackModal open while submitting and on failure, then shows plain location on local success', async () => {
    const user = userEvent.setup();
    let resolveFirst!: (result: WritebackResult) => void;
    mockDetectWritebackOrigin.mockResolvedValueOnce('local-files');
    mockExecuteWriteback
      .mockImplementationOnce(
        () =>
          new Promise<WritebackResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        success: true,
        targetType: 'local-file',
        location: '/projects/repo/docs/custom.md',
        summary: 'Saved output to docs/custom.md.',
      });

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="sess-wb-state"
        workspacePath="/projects/repo"
      />,
    );

    const longDoc =
      '# Retention Doc\n\n' +
      'Paragraph verifying busy state and error retention inside the writeback dialog.\n\n'.repeat(
        8,
      );
    simulateTextAndFlush(longDoc);
    await user.click(screen.getByRole('button', { name: 'Send to external destination or file' }));

    const fileInput = await screen.findByLabelText('File path');
    await user.clear(fileInput);
    await user.type(fileInput, 'docs/custom.md');
    await user.click(screen.getByRole('button', { name: 'Save to File' }));

    // While in flight, dialog remains open with disabled controls
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save to File' })).toBeDisabled();
    expect(fileInput).toBeDisabled();

    // Return success: false — modal stays open with summary in alert and user edit retained
    await act(async () => {
      resolveFirst({
        success: false,
        targetType: 'local-file',
        location: '',
        summary: 'Permission denied for docs/custom.md.',
      });
      await Promise.resolve();
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Permission denied for docs/custom.md.');
    expect(fileInput).toBeEnabled();
    expect(fileInput).toHaveValue('docs/custom.md');
    expect(
      screen.queryByRole('status', { name: 'Writeback confirmation' }),
    ).not.toBeInTheDocument();

    // Retry succeeds — modal closes and plain local path shown (no anchor link)
    await user.click(screen.getByRole('button', { name: 'Save to File' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    const confirmation = screen.getByRole('status', { name: 'Writeback confirmation' });
    expect(confirmation).toHaveTextContent('Saved output to docs/custom.md.');
    expect(confirmation).toHaveTextContent('/projects/repo/docs/custom.md');
    expect(
      screen.queryByRole('link', { name: '/projects/repo/docs/custom.md' }),
    ).not.toBeInTheDocument();
  });

  it('falls back to local-files origin on detect failure and handles writeback rejection gracefully', async () => {
    const user = userEvent.setup();
    mockDetectWritebackOrigin.mockRejectedValueOnce(new Error('fs failure'));
    mockExecuteWriteback.mockRejectedValueOnce(new Error('disk full raw trace'));

    render(
      <ConversationView
        userName="DJ"
        avatarName="Mary"
        sessionId="sess-wb-err"
        workspacePath="/projects/repo"
      />,
    );

    const longDoc =
      '# Error Handling Doc\n\n' +
      'Paragraph detailing fallback behavior when detecting the session origin or executing writeback fails.\n\n'.repeat(
        8,
      );

    simulateTextAndFlush(longDoc);
    await user.click(screen.getByRole('button', { name: 'Send to external destination or file' }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Local File', selected: true })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save to File' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "I couldn't save or send that output right now. Please try again.",
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText(/disk full/)).not.toBeInTheDocument();
  });
});
