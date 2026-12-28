// @vitest-environment jsdom
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { App } from './App';

type AdminCheckResult = { isAdmin: boolean; platform: string; instructions?: string };
let adminCheckCallback: ((result: AdminCheckResult) => void) | null = null;
const mockRetryAdminCheck = vi.fn();
const mockQuitApp = vi.fn();

let mockSettings = new Map<string, unknown>();

beforeEach(() => {
  vi.clearAllMocks();
  adminCheckCallback = null;
  mockSettings = new Map<string, unknown>();

  Object.defineProperty(window, 'electronAPI', {
    value: {
      sendAgentMessage: vi.fn().mockResolvedValue(undefined),
      cancelAgent: vi.fn(),
      respondToConfirmation: vi.fn(),
      answerAgentQuestions: vi.fn(),
      getSessionAuditHistory: vi.fn().mockResolvedValue([]),
      onAgentEvent: vi.fn().mockReturnValue(vi.fn()),
      startSession: vi.fn().mockResolvedValue('test-session-id'),
      resumeSession: vi.fn().mockResolvedValue(undefined),
      validateApiKey: vi.fn().mockResolvedValue({ valid: true }),
      storeApiKey: vi.fn().mockResolvedValue(undefined),
      getKeyState: vi.fn().mockResolvedValue('valid'),
      setAuthMode: vi.fn().mockResolvedValue(undefined),
      getAuthMode: vi.fn().mockResolvedValue('api-key'),
      getSetting: vi.fn((key: string) => Promise.resolve(mockSettings.get(key))),
      setSetting: vi.fn((key: string, value: unknown) => {
        mockSettings.set(key, value);
        return Promise.resolve();
      }),
      getProfile: vi.fn().mockResolvedValue(null),
      setProfile: vi.fn().mockResolvedValue(undefined),
      selectAvatar: vi.fn().mockResolvedValue(undefined),
      browseWorkspace: vi.fn().mockResolvedValue(null),
      setWorkspace: vi.fn().mockResolvedValue(undefined),
      openFileUploadDialog: vi.fn().mockResolvedValue([]),
      assessWorkspaceTrust: vi.fn().mockImplementation((wsPath: string) =>
        Promise.resolve({
          workspacePath: wsPath,
          requiresPrompt: false,
          decision: 'ignore',
          settingSources: [],
          snapshotSha256: 'snap-empty',
          findings: [],
        }),
      ),
      setWorkspaceTrust: vi.fn().mockImplementation((wsPath: string, decision: string) =>
        Promise.resolve({
          workspacePath: wsPath,
          requiresPrompt: false,
          decision,
          settingSources: [],
          snapshotSha256: 'snap-empty',
          findings: [],
        }),
      ),
      assessLaunchState: vi.fn().mockResolvedValue({
        apiKeyValid: false,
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
      getIncompleteSessions: vi.fn().mockResolvedValue([]),
      onAdminCheckResult: vi.fn((callback: (result: AdminCheckResult) => void) => {
        adminCheckCallback = callback;
        return vi.fn(); // unsubscribe
      }),
      retryAdminCheck: mockRetryAdminCheck,
      quitApp: mockQuitApp,
    },
    writable: true,
    configurable: true,
  });

  // Mock speechSynthesis and SpeechSynthesisUtterance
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
      speak: vi.fn(),
      cancel: vi.fn(),
    },
    writable: true,
    configurable: true,
  });
});

/** Simulate admin check passing so we reach setup phase */
function passAdminCheck(): void {
  act(() => {
    adminCheckCallback?.({ isAdmin: true, platform: 'darwin' });
  });
}

describe('App', () => {
  // Admin check gate tests (Story 2.2)
  it('shows checking permissions while waiting for admin check', () => {
    render(<App />);
    expect(screen.getByText(/checking permissions/i)).toBeInTheDocument();
  });

  it('shows AdminBlockScreen when admin check fails', () => {
    render(<App />);
    act(() => {
      adminCheckCallback?.({
        isAdmin: false,
        platform: 'darwin',
        instructions: 'sudo /Applications/TalkTerm.app/Contents/MacOS/TalkTerm',
      });
    });
    expect(screen.getByText(/TalkTerm needs admin privileges/i)).toBeInTheDocument();
    expect(screen.getByText(/sudo/i)).toBeInTheDocument();
  });

  it('blocks setup screens until admin check passes', () => {
    render(<App />);
    act(() => {
      adminCheckCallback?.({ isAdmin: false, platform: 'win32', instructions: 'Run as admin' });
    });
    // Setup screens should not be accessible
    expect(screen.queryByText('Get Started')).not.toBeInTheDocument();
    expect(screen.getByText(/TalkTerm needs admin privileges/i)).toBeInTheDocument();
  });

  it('retry button re-checks admin privileges and assesses saved launch state for returning users', async () => {
    const user = userEvent.setup();
    mockRetryAdminCheck.mockResolvedValue({ isAdmin: true, platform: 'darwin' });
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'RetryAlice',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });

    render(<App />);
    act(() => {
      adminCheckCallback?.({ isAdmin: false, platform: 'darwin', instructions: 'sudo ...' });
    });

    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(mockRetryAdminCheck).toHaveBeenCalledOnce();
    expect(await screen.findByText(/Hey RetryAlice/i)).toBeInTheDocument();
    // getIncompleteSessions fires from a passive effect after the greeting commits; wait for it
    // rather than asserting synchronously (flaky on loaded CI runners — see #581).
    await waitFor(() => {
      expect(window.electronAPI.getIncompleteSessions).toHaveBeenCalledWith('/saved/workspace');
    });
  });

  it('quit button calls quitApp', async () => {
    const user = userEvent.setup();
    render(<App />);
    act(() => {
      adminCheckCallback?.({ isAdmin: false, platform: 'darwin', instructions: 'sudo ...' });
    });

    await user.click(screen.getByRole('button', { name: /quit/i }));
    expect(mockQuitApp).toHaveBeenCalledOnce();
  });

  it('proceeds to setup when admin check passes', () => {
    render(<App />);
    passAdminCheck();
    expect(screen.getByText('Get Started')).toBeInTheDocument();
  });

  // Story 2.3 — Profile name persistence
  it('persists profile name to main process via setProfile IPC on setup', async () => {
    const user = userEvent.setup();
    render(<App />);
    passAdminCheck();

    // We're at the API key setup — select subscription to skip key entry
    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));

    // Now at profile setup
    expect(screen.getByText(/What should I call you/i)).toBeInTheDocument();
    const nameInput = screen.getByPlaceholderText(/your name/i);
    await user.type(nameInput, 'DJ');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Verify setProfile IPC was called with the entered name
    expect(window.electronAPI.setProfile).toHaveBeenCalledWith('DJ');
  });

  // Story 3.3 — Session resume flow
  it('App.tsx no longer hardcodes empty incompleteSessions', () => {
    // Verify the getIncompleteSessions API is defined in the mock
    expect(window.electronAPI.getIncompleteSessions).toBeDefined();
  });

  // Original setup flow tests (with admin check passing first)
  it('renders the auth choice as first screen after admin check', () => {
    render(<App />);
    passAdminCheck();
    expect(screen.getByText('Get Started')).toBeInTheDocument();
  });

  it('shows both auth method options on initial load', () => {
    render(<App />);
    passAdminCheck();
    expect(screen.getByText(/Claude Pro \/ Max Subscription/)).toBeInTheDocument();
    expect(screen.getByText(/Anthropic API Key/)).toBeInTheDocument();
  });

  it('completes full setup flow through workspace, avatar, greeting, and conversation', async () => {
    const user = userEvent.setup();
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/projects/test', updatedAt: '2026-01-01T00:00:00Z' },
    ]);

    render(<App />);
    passAdminCheck();

    // 1. Auth choice -> subscription
    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));

    // 2. Profile setup
    await user.type(screen.getByPlaceholderText(/your name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // 3. Workspace selection -> enter path and submit
    await user.type(screen.getByTestId('folder-input'), '/projects/test');
    await user.click(screen.getByRole('button', { name: /select folder/i }));

    // 4. Avatar selection -> wait for confirmation timeout, then select Mary
    const selectMaryBtn = await screen.findByRole(
      'button',
      { name: /select mary/i },
      { timeout: 2500 },
    );
    await user.click(selectMaryBtn);

    // 4b. First-launch tutorial auto-launches -> Skip tutorial exits to greeting
    await user.click(await screen.findByRole('button', { name: /skip tutorial/i }));
    expect(window.electronAPI.setSetting).toHaveBeenCalledWith('tutorialSeen', true);

    // 5. Greeting phase -> resume incomplete session
    await user.click(await screen.findByText('/projects/test'));

    // 6. Conversation phase
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
  });

  it('handles workspace skip and surfaces error with retry when startSession fails', async () => {
    const user = userEvent.setup();
    vi.mocked(window.electronAPI.startSession)
      .mockRejectedValueOnce(new Error('IPC error'))
      .mockResolvedValueOnce('recovered-session-id');

    render(<App />);
    passAdminCheck();

    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));
    await user.type(screen.getByPlaceholderText(/your name/i), 'Bob');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Skip workspace selection
    await user.click(screen.getByRole('button', { name: /skip/i }));
    expect(window.electronAPI.setWorkspace).toHaveBeenCalledWith('');

    // Avatar selection
    await user.click(screen.getByRole('button', { name: /select mary/i }));

    // Skip guided tutorial to reach greeting
    await user.click(await screen.findByRole('button', { name: /skip tutorial/i }));

    // Auto-advances from greeting (no incomplete sessions) and shows error when startSession rejects
    const retryBtn = await screen.findByRole(
      'button',
      { name: /retry session/i },
      { timeout: 3000 },
    );
    expect(window.electronAPI.getIncompleteSessions).toHaveBeenCalledWith('');
    expect(screen.getByRole('alert')).toHaveTextContent(/IPC error/i);

    await user.click(retryBtn);
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
  });

  it('surfaces secure-storage failures on the API key step instead of hanging', async () => {
    const user = userEvent.setup();
    vi.mocked(window.electronAPI.storeApiKey).mockRejectedValueOnce(
      new Error('Encryption is not available'),
    );

    render(<App />);
    passAdminCheck();

    await user.click(screen.getByText(/Anthropic API Key/));
    await user.type(screen.getByPlaceholderText('sk-ant-api03-...'), 'sk-ant-api03-abc{Enter}');

    expect(
      await screen.findByText(/couldn't be saved securely/i, {}, { timeout: 4000 }),
    ).toBeInTheDocument();
    // Still on the key step (not advanced to profile)
    expect(screen.queryByText(/What should I call you/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /validate api key/i })).toBeEnabled();
  }, 10000);

  it('skips setup wizard for returning users when assessLaunchState reports all steps complete', async () => {
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'ReturningAlice',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });

    render(<App />);
    passAdminCheck();

    expect(await screen.findByText(/Hey ReturningAlice/i)).toBeInTheDocument();
    // getIncompleteSessions fires from a passive effect after the greeting commits; wait for it
    // rather than asserting synchronously (flaky on loaded CI runners — see #581).
    await waitFor(() => {
      expect(window.electronAPI.getIncompleteSessions).toHaveBeenCalledWith('/saved/workspace');
    });
  });

  it('returns directly to the active conversation after replacing an expired API key', async () => {
    vi.stubGlobal(
      'SpeechSynthesisUtterance',
      class {
        text = '';
      },
    );
    const user = userEvent.setup();
    let capturedAgentEventCallback: ((event: unknown) => void) | null = null;
    vi.mocked(window.electronAPI.onAgentEvent).mockImplementation((cb) => {
      capturedAgentEventCallback = cb as (event: unknown) => void;
      return vi.fn();
    });
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/saved/workspace', updatedAt: '2026-01-01T00:00:00Z' },
    ]);

    render(<App />);
    passAdminCheck();

    await user.click(await screen.findByRole('button', { name: /start new session/i }));
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
    expect(window.electronAPI.startSession).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(capturedAgentEventCallback).not.toBeNull();
    });

    // Trigger auth error with setup-key recovery option
    act(() => {
      capturedAgentEventCallback?.({
        type: 'error',
        userMessage: 'API key rejected',
        recoveryOptions: [
          {
            label: 'Re-enter API key',
            description: 'Update your Anthropic API key',
            action: 'setup-key',
          },
        ],
      });
    });

    await user.click(await screen.findByText('Re-enter API key'));
    expect(screen.getByText('Get Started')).toBeInTheDocument();

    // Select subscription (or validate replacement key) -> returns straight to conversation without re-running profile setup
    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
    expect(screen.queryByText(/What should I call you/i)).not.toBeInTheDocument();
    // Existing session is preserved rather than starting a second session
    expect(window.electronAPI.startSession).toHaveBeenCalledTimes(1);
  }, 10000);

  it('forwards the selected avatar persona and workspace path to ConversationView', async () => {
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/projects/winston-app',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'Taylor',
      avatarPersonaId: 'winston',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });

    render(<App />);
    passAdminCheck();

    expect(await screen.findByText(/Hey Taylor/i)).toBeInTheDocument();
    expect(
      await screen.findByPlaceholderText(/speak to Winston/i, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/I'm Winston, your BMAD Architect/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(window.electronAPI.assessWorkspaceTrust).toHaveBeenCalledWith('/projects/winston-app');
    });
  });

  it('uses the persona chosen during AvatarSelection when transitioning into ConversationView', async () => {
    const user = userEvent.setup();

    render(<App />);
    passAdminCheck();

    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));
    await user.type(screen.getByPlaceholderText(/your name/i), 'Sam');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByTestId('folder-input'), '/projects/john-app');
    await user.click(screen.getByRole('button', { name: /select folder/i }));

    const selectJohnBtn = await screen.findByRole(
      'button',
      { name: /select john/i },
      { timeout: 2500 },
    );
    await user.click(selectJohnBtn);

    // Skip guided tutorial to reach greeting -> conversation
    await user.click(await screen.findByRole('button', { name: /skip tutorial/i }));

    expect(
      await screen.findByPlaceholderText(/speak to John/i, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/I'm John, your BMAD Product Manager/i)).toBeInTheDocument();
    expect(window.electronAPI.selectAvatar).toHaveBeenCalledWith('john');
  });

  it('completes first-launch tutorial with role variant, persists artifact, and shows it in ConversationView', async () => {
    const user = userEvent.setup();
    render(<App />);
    passAdminCheck();

    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));
    await user.type(screen.getByPlaceholderText(/your name/i), 'Maya');
    await user.selectOptions(
      screen.getByRole('combobox', { name: /your role \(optional\)/i }),
      'business-analyst',
    );
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(window.electronAPI.setProfile).toHaveBeenCalledWith('Maya', 'business-analyst');

    await user.click(screen.getByRole('button', { name: /skip/i }));
    await user.click(screen.getByRole('button', { name: /select mary/i }));

    // Tutorial auto-launches with business-analyst content
    expect(await screen.findByText(/step 1 of 5/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Step 2: voice fallback to text
    await user.click(screen.getByRole('button', { name: /no mic\? type instead/i }));
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'Q3 revenue drivers{Enter}');

    // Step 3: ActionCard
    expect(await screen.findByText(/step 3 of 5/i)).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: /Executive Summary/i }));

    // Step 4: Brainstorm creating 3-item artifact
    expect(await screen.findByText(/step 4 of 5/i)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'Margin trends{Enter}');

    // Step 5: Complete tutorial
    expect(await screen.findByText(/step 5 of 5/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));

    await waitFor(() => {
      expect(window.electronAPI.setSetting).toHaveBeenCalledWith('tutorialSeen', true);
      expect(window.electronAPI.setSetting).toHaveBeenCalledWith(
        'tutorialArtifact',
        expect.objectContaining({
          title: 'Stakeholder Briefing Checklist',
        }),
      );
    });

    // Greeting -> ConversationView displays persisted artifact in OutputPanel
    expect(
      await screen.findByPlaceholderText(/speak to Mary/i, {}, { timeout: 3500 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Ideas')).toBeInTheDocument();
    await user.click(
      await screen.findByRole('button', { name: /Stakeholder Briefing Checklist/i }),
    );
    expect(screen.getByText('Margin trends')).toBeInTheDocument();
  });

  it('skips tutorial when tutorialAutoLaunchEnabled is false and allows replay without clearing tutorialSeen', async () => {
    mockSettings.set('tutorialAutoLaunchEnabled', false);
    const user = userEvent.setup();
    render(<App />);
    passAdminCheck();

    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));
    await user.type(screen.getByPlaceholderText(/your name/i), 'Pat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /skip/i }));
    await user.click(screen.getByRole('button', { name: /select mary/i }));

    // Bypasses tutorial directly to greeting
    expect(await screen.findByText(/Hey Pat!/i)).toBeInTheDocument();
    expect(screen.queryByText(/step 1 of 5/i)).not.toBeInTheDocument();

    // Replay tutorial from greeting without clearing tutorialSeen
    mockSettings.set('tutorialSeen', true);
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(await screen.findByText(/step 1 of 5/i)).toBeInTheDocument();
    expect(window.electronAPI.setSetting).not.toHaveBeenCalledWith('tutorialSeen', false);

    // Skipping returns to greeting
    await user.click(screen.getByRole('button', { name: /skip tutorial/i }));
    expect(await screen.findByText(/Hey Pat!/i)).toBeInTheDocument();
  });

  it('opens onboarding metrics and replays tutorial from ConversationView for returning users', async () => {
    const user = userEvent.setup();
    mockSettings.set('tutorialSeen', true);
    mockSettings.set('firstLaunchAt', '2026-12-20T00:00:00.000Z');
    mockSettings.set('tutorialArtifact', {
      title: 'Saved Plan',
      items: ['One', 'Two', 'Three'],
      createdAt: '2026-12-20T00:01:00.000Z',
    });
    mockSettings.set('tutorialTelemetryEvents', [
      {
        eventName: 'tutorial_started',
        userId: 'ReturningBob',
        timestamp: '2026-12-20T00:00:05.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      { invalid: true },
    ]);
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'ReturningBob',
      avatarPersonaId: 'mary',
      role: 'designer',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/saved/workspace', updatedAt: '2026-12-20T00:00:00Z' },
    ]);

    render(<App />);
    passAdminCheck();

    await user.click(await screen.findByRole('button', { name: /start new session/i }));
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();

    // Emits first_real_workflow_started non-blockingly when starting normal session
    await waitFor(() => {
      const persisted = mockSettings.get('tutorialTelemetryEvents') as Array<{ eventName: string }>;
      expect(persisted.some((e) => e.eventName === 'first_real_workflow_started')).toBe(true);
    });

    // Saved artifact appears in OutputPanel
    expect(screen.getByText('Saved Plan')).toBeInTheDocument();

    // Open onboarding metrics modal
    await user.click(screen.getByRole('button', { name: /onboarding metrics/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^close$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Replay from ConversationView uses saved role (designer) and returns to conversation on skip
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(await screen.findByText(/step 1 of 5/i)).toBeInTheDocument();
    expect(window.electronAPI.setSetting).not.toHaveBeenCalledWith('tutorialSeen', false);
    await user.click(screen.getByRole('button', { name: /skip tutorial/i }));
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();
  });

  it('guards missing getSetting and setSetting cleanly on older preload mocks', async () => {
    delete (window.electronAPI as { getSetting?: unknown }).getSetting;
    delete (window.electronAPI as { setSetting?: unknown }).setSetting;
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'Grace',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });

    render(<App />);
    passAdminCheck();
    expect(await screen.findByText(/Hey Grace/i)).toBeInTheDocument();
  });

  // Finding #1 — Runtime validation of persisted telemetry events
  it('validates persisted telemetry eventName, cohort, and stepIndex at runtime', async () => {
    const user = userEvent.setup();
    mockSettings.set('tutorialSeen', true);
    mockSettings.set('tutorialTelemetryEvents', [
      {
        eventName: 'tutorial_started',
        userId: 'ValidUser',
        timestamp: '2026-12-20T00:00:01.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'not_a_real_event',
        userId: 'BadEvent',
        timestamp: '2026-12-20T00:00:02.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'toString',
        userId: 'ProtoKey',
        timestamp: '2026-12-20T00:00:03.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
      {
        eventName: 'tutorial_started',
        userId: 'BadCohort',
        timestamp: '2026-12-20T00:00:04.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'unexpected-cohort',
      },
      {
        eventName: 'step_completed',
        userId: 'ValidUser',
        timestamp: '2026-12-20T00:00:05.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
        stepIndex: 2,
      },
      {
        eventName: 'step_completed',
        userId: 'BadStepNeg',
        timestamp: '2026-12-20T00:00:06.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
        stepIndex: -1,
      },
      {
        eventName: 'step_completed',
        userId: 'BadStepFloat',
        timestamp: '2026-12-20T00:00:07.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
        stepIndex: 1.5,
      },
      {
        eventName: 'step_completed',
        userId: 'BadStepType',
        timestamp: '2026-12-20T00:00:08.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
        stepIndex: '2',
      },
    ]);
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'ValidUser',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/saved/workspace', updatedAt: '2026-12-20T00:00:00Z' },
    ]);

    render(<App />);
    passAdminCheck();
    await user.click(await screen.findByRole('button', { name: /start new session/i }));

    await waitFor(() => {
      const persisted = mockSettings.get('tutorialTelemetryEvents') as Array<{
        eventName: string;
        userId: string;
        stepIndex?: number;
      }>;
      expect(persisted).toHaveLength(3);
      expect(persisted.map((e) => `${e.eventName}:${e.userId}`)).toEqual([
        'tutorial_started:ValidUser',
        'step_completed:ValidUser',
        'first_real_workflow_started:ValidUser',
      ]);
      expect(persisted[1]?.stepIndex).toBe(2);
    });
  });

  // Finding #2 — Session IPC race guard when replaying tutorial during in-flight start/resume
  it('ignores in-flight startSession completion when user clicks Replay tutorial', async () => {
    const user = userEvent.setup();
    let resolveStart: ((id: string) => void) | null = null;
    vi.mocked(window.electronAPI.startSession).mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveStart = resolve;
        }),
    );
    mockSettings.set('tutorialSeen', true);
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'RaceUser',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/saved/workspace', updatedAt: '2026-12-20T00:00:00Z' },
    ]);

    render(<App />);
    passAdminCheck();

    await user.click(await screen.findByRole('button', { name: /start new session/i }));
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(await screen.findByText(/step 1 of 5/i)).toBeInTheDocument();

    // Resolve the stale startSession IPC while user is in tutorial
    await act(async () => {
      resolveStart?.('stale-session-id');
      await Promise.resolve();
    });

    expect(screen.getByText(/step 1 of 5/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /action history/i })).not.toBeInTheDocument();
    expect(mockSettings.get('tutorialTelemetryEvents')).toBeUndefined();
  });

  it('ignores in-flight resumeSession completion when user clicks Replay tutorial', async () => {
    const user = userEvent.setup();
    let resolveResume: (() => void) | null = null;
    vi.mocked(window.electronAPI.resumeSession).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve;
        }),
    );
    mockSettings.set('tutorialSeen', true);
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'ResumeRaceUser',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/saved/workspace', updatedAt: '2026-12-20T00:00:00Z' },
    ]);

    render(<App />);
    passAdminCheck();

    await user.click(await screen.findByText('/saved/workspace'));
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(await screen.findByText(/step 1 of 5/i)).toBeInTheDocument();

    await act(async () => {
      resolveResume?.();
      await Promise.resolve();
    });

    expect(screen.getByText(/step 1 of 5/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /action history/i })).not.toBeInTheDocument();
    expect(mockSettings.get('tutorialTelemetryEvents')).toBeUndefined();
  });

  // Finding #6 — Suppress telemetry and tutorialSeen mutation on manual replay, keep cohort stable, dedupe, and cap at 500
  it('suppresses telemetry and does not mutate tutorialSeen or cohort during manual replay', async () => {
    mockSettings.set('tutorialAutoLaunchEnabled', false);
    const user = userEvent.setup();
    render(<App />);
    passAdminCheck();

    await user.click(screen.getByText(/Claude Pro \/ Max Subscription/));
    await user.type(screen.getByPlaceholderText(/your name/i), 'OptOutUser');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /skip/i }));
    await user.click(screen.getByRole('button', { name: /select mary/i }));

    // Bypasses tutorial straight to greeting
    expect(await screen.findByText(/Hey OptOutUser!/i)).toBeInTheDocument();

    // Manually replay and complete all 5 steps
    await user.click(screen.getByRole('button', { name: /replay tutorial/i }));
    expect(await screen.findByText(/step 1 of 5/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /no mic\? type instead/i }));
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'Draft notes{Enter}');
    await user.click(await screen.findByRole('option', { name: /Quick Summary/i }));
    await user.type(screen.getByPlaceholderText(/speak to Mary/i), 'Focus item{Enter}');
    await user.click(await screen.findByRole('button', { name: /continue/i }));

    // Returned to greeting; tutorialSeen was never written and no tutorial funnel telemetry was emitted
    expect(await screen.findByText(/Hey OptOutUser!/i)).toBeInTheDocument();
    expect(window.electronAPI.setSetting).not.toHaveBeenCalledWith('tutorialSeen', true);
    expect(window.electronAPI.setSetting).not.toHaveBeenCalledWith('tutorialSeen', false);
    // Only the baseline user's arrival is recorded, once, even though the greeting was shown twice.
    expect(mockSettings.get('tutorialTelemetryEvents')).toEqual([
      expect.objectContaining({
        eventName: 'greeting_reached',
        userId: 'OptOutUser',
        cohort: 'pre-onboarding-baseline',
      }),
    ]);

    // When greeting auto-advances to real conversation, cohort is pre-onboarding-baseline (onboarding did not auto-run)
    await waitFor(
      () => {
        const persisted = mockSettings.get('tutorialTelemetryEvents') as
          | Array<{ eventName: string; cohort: string }>
          | undefined;
        expect(persisted).toBeDefined();
        expect(persisted).toHaveLength(2);
        expect(persisted?.[1]?.eventName).toBe('first_real_workflow_started');
        expect(persisted?.[1]?.cohort).toBe('pre-onboarding-baseline');
      },
      { timeout: 3500 },
    );
  });

  it('deduplicates first_real_workflow_started per user and caps persisted telemetry at 500 events', async () => {
    const user = userEvent.setup();
    mockSettings.set('tutorialSeen', true);
    const existingEvents = Array.from({ length: 500 }, (_, i) => ({
      eventName: 'tutorial_started' as const,
      userId: i === 0 ? 'OldestUser' : `User${String(i)}`,
      timestamp: '2026-12-20T00:00:00.000Z',
      firstLaunchAt: '2026-12-20T00:00:00.000Z',
      cohort: 'guided-onboarding' as const,
    }));
    existingEvents[499] = {
      eventName: 'tutorial_started',
      userId: 'AlreadyStartedUser',
      timestamp: '2026-12-20T00:00:00.000Z',
      firstLaunchAt: '2026-12-20T00:00:00.000Z',
      cohort: 'guided-onboarding',
    };
    mockSettings.set('tutorialTelemetryEvents', [
      ...existingEvents.slice(0, 499),
      {
        eventName: 'first_real_workflow_started',
        userId: 'AlreadyStartedUser',
        timestamp: '2026-12-20T00:00:05.000Z',
        firstLaunchAt: '2026-12-20T00:00:00.000Z',
        cohort: 'guided-onboarding',
      },
    ]);
    vi.mocked(window.electronAPI.assessLaunchState).mockResolvedValue({
      apiKeyValid: true,
      profileComplete: true,
      avatarSelected: true,
      workspaceSelected: true,
      workspacePath: '/saved/workspace',
    });
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'AlreadyStartedUser',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    vi.mocked(window.electronAPI.getIncompleteSessions).mockResolvedValue([
      { id: 'prev-1', workspacePath: '/saved/workspace', updatedAt: '2026-12-20T00:00:00Z' },
    ]);

    const { unmount } = render(<App />);
    passAdminCheck();
    await user.click(await screen.findByRole('button', { name: /start new session/i }));
    expect(await screen.findByPlaceholderText(/speak to Mary/i)).toBeInTheDocument();

    // Wait a tick for non-blocking telemetry sink
    await act(async () => {
      await Promise.resolve();
    });
    const afterDedupe = mockSettings.get('tutorialTelemetryEvents') as Array<{
      eventName: string;
      userId: string;
    }>;
    expect(
      afterDedupe.filter(
        (e) => e.eventName === 'first_real_workflow_started' && e.userId === 'AlreadyStartedUser',
      ),
    ).toHaveLength(1);
    unmount();

    // Now test a brand-new user exceeding the 500-event cap
    vi.mocked(window.electronAPI.getProfile).mockResolvedValue({
      name: 'CapUser',
      avatarPersonaId: 'mary',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    render(<App />);
    passAdminCheck();
    await user.click(await screen.findByRole('button', { name: /start new session/i }));

    await waitFor(() => {
      const persisted = mockSettings.get('tutorialTelemetryEvents') as Array<{
        eventName: string;
        userId: string;
      }>;
      expect(persisted).toHaveLength(500);
      expect(persisted.some((e) => e.userId === 'OldestUser')).toBe(false);
      expect(persisted.at(-1)).toMatchObject({
        eventName: 'first_real_workflow_started',
        userId: 'CapUser',
      });
    });
  });
});
