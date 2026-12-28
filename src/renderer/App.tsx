import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { getPersonaById, getPersonaGreeting } from '../shared/types/domain/avatar-persona';
import { determineFirstIncompleteStep } from '../shared/types/domain/launch-state';
import {
  TUTORIAL_CONFIG_KEYS,
  createDefaultTutorialPersistenceState,
  evaluateTutorialGate,
  markTutorialSeen,
  resolveAutoLaunchFlag,
  startTutorialReplay,
  type TutorialPersistenceState,
} from '../shared/types/domain/tutorial-gating';
import type { TutorialArtifact } from '../shared/types/domain/tutorial-steps';
import {
  emitTutorialEventNonBlocking,
  type OnboardingCohort,
  type TutorialTelemetryEvent,
  type TutorialTelemetryEventName,
} from '../shared/types/domain/tutorial-telemetry';
import { extractUserRole } from '../shared/types/domain/tutorial-variants';
import { ConversationView } from './components/session/ConversationView';
import { SessionGreeting } from './components/session/SessionGreeting';
import { TutorialSessionView } from './components/session/TutorialSessionView';
import { AdminBlockScreen } from './components/setup/AdminBlockScreen';
import { ApiKeySetup } from './components/setup/ApiKeySetup';
import { AvatarSelection } from './components/setup/AvatarSelection';
import { ProfileSetup } from './components/setup/ProfileSetup';
import { WorkspaceSelection } from './components/setup/WorkspaceSelection';
import { useSetupRouter } from './hooks/useSetupRouter';

type AppPhase = 'admin-check' | 'setup' | 'tutorial' | 'greeting' | 'conversation';

const TUTORIAL_ARTIFACT_KEY = 'tutorialArtifact';
const TUTORIAL_TELEMETRY_KEY = 'tutorialTelemetryEvents';
const FIRST_LAUNCH_AT_KEY = 'firstLaunchAt';
const MAX_TELEMETRY_EVENTS = 500;

const TELEMETRY_EVENT_NAME_MAP: Readonly<Record<TutorialTelemetryEventName, true>> = {
  tutorial_started: true,
  step_completed: true,
  tutorial_skipped: true,
  tutorial_completed: true,
  first_artifact_created: true,
  greeting_reached: true,
  first_real_workflow_started: true,
};

const VALID_TELEMETRY_EVENT_NAMES = new Set<string>(Object.keys(TELEMETRY_EVENT_NAME_MAP));

function isTutorialTelemetryEventName(value: unknown): value is TutorialTelemetryEventName {
  return typeof value === 'string' && VALID_TELEMETRY_EVENT_NAMES.has(value);
}

function isOnboardingCohort(value: unknown): value is OnboardingCohort {
  return value === 'pre-onboarding-baseline' || value === 'guided-onboarding';
}

function isValidStepIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

interface AdminCheckResult {
  isAdmin: boolean;
  platform: string;
  instructions?: string;
}

function readSetting(key: string): Promise<unknown> {
  if (typeof window.electronAPI.getSetting !== 'function') {
    return Promise.resolve(undefined);
  }
  return window.electronAPI.getSetting(key).catch(() => undefined);
}

function writeSetting(key: string, value: unknown): void {
  if (typeof window.electronAPI.setSetting !== 'function') {
    return;
  }
  void window.electronAPI.setSetting(key, value).catch(() => {
    // Best-effort persistence must not block UI flows
  });
}

function parseTutorialArtifact(raw: unknown): TutorialArtifact | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const candidate = raw as { title?: unknown; items?: unknown; createdAt?: unknown };
  if (
    typeof candidate.title !== 'string' ||
    typeof candidate.createdAt !== 'string' ||
    !Array.isArray(candidate.items) ||
    candidate.items.length !== 3
  ) {
    return null;
  }
  const [first, second, third] = candidate.items as unknown[];
  if (typeof first !== 'string' || typeof second !== 'string' || typeof third !== 'string') {
    return null;
  }
  return {
    title: candidate.title,
    items: [first, second, third],
    createdAt: candidate.createdAt,
  };
}

function parseTelemetryEvents(raw: unknown): TutorialTelemetryEvent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const parsed: TutorialTelemetryEvent[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const candidate = item as {
      eventName?: unknown;
      userId?: unknown;
      timestamp?: unknown;
      firstLaunchAt?: unknown;
      cohort?: unknown;
      stepIndex?: unknown;
    };
    if (
      !isTutorialTelemetryEventName(candidate.eventName) ||
      typeof candidate.userId !== 'string' ||
      typeof candidate.timestamp !== 'string' ||
      typeof candidate.firstLaunchAt !== 'string' ||
      !isOnboardingCohort(candidate.cohort) ||
      (candidate.stepIndex !== undefined && !isValidStepIndex(candidate.stepIndex))
    ) {
      continue;
    }
    parsed.push({
      eventName: candidate.eventName,
      userId: candidate.userId,
      timestamp: candidate.timestamp,
      firstLaunchAt: candidate.firstLaunchAt,
      cohort: candidate.cohort,
      ...(candidate.stepIndex !== undefined ? { stepIndex: candidate.stepIndex } : {}),
    });
  }
  return parsed;
}

export function App(): ReactElement | null {
  const { currentStep, goToStep, completeCurrentStep } = useSetupRouter('needs-key');
  const [userName, setUserName] = useState('');
  const [userRole, setUserRole] = useState<string | null>(null);
  const [avatarPersonaId, setAvatarPersonaId] = useState('mary');
  const [phase, setPhase] = useState<AppPhase>('admin-check');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [recoveringKey, setRecoveringKey] = useState(false);
  const [workspacePath, setWorkspacePath] = useState('');
  const [envKeyDetected, setEnvKeyDetected] = useState(false);
  const [adminResult, setAdminResult] = useState<AdminCheckResult | null>(null);
  const [incompleteSessions, setIncompleteSessions] = useState<
    Array<{ id: string; workspacePath: string; updatedAt: string }>
  >([]);
  const [isFirstLaunchProfileAbsent, setIsFirstLaunchProfileAbsent] = useState(false);
  const [tutorialPersistence, setTutorialPersistence] = useState<TutorialPersistenceState>(() =>
    createDefaultTutorialPersistenceState(),
  );
  const [tutorialReturnPhase, setTutorialReturnPhase] = useState<'greeting' | 'conversation'>(
    'greeting',
  );
  const [isTutorialReplay, setIsTutorialReplay] = useState(false);
  const [tutorialArtifact, setTutorialArtifact] = useState<TutorialArtifact | null>(null);
  const [telemetryEvents, setTelemetryEvents] = useState<TutorialTelemetryEvent[]>([]);
  const [firstLaunchAt, setFirstLaunchAt] = useState<string>(() => new Date().toISOString());

  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const sessionRequestIdRef = useRef(0);
  const isTutorialReplayRef = useRef(false);
  const tutorialPersistenceRef = useRef(tutorialPersistence);
  tutorialPersistenceRef.current = tutorialPersistence;
  const telemetryEventsRef = useRef(telemetryEvents);
  const emittedActivationEventsRef = useRef(new Set<string>());
  const firstLaunchAtRef = useRef(firstLaunchAt);
  firstLaunchAtRef.current = firstLaunchAt;

  const updatePhase = useCallback((next: AppPhase): void => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const recordTelemetryEvent = useCallback((event: TutorialTelemetryEvent): void => {
    const next = [...telemetryEventsRef.current, event].slice(-MAX_TELEMETRY_EVENTS);
    telemetryEventsRef.current = next;
    setTelemetryEvents(next);
    writeSetting(TUTORIAL_TELEMETRY_KEY, next);
  }, []);

  /** Records an activation event at most once per user, tagged with that user's cohort. */
  const emitActivationEventOnce = useCallback(
    (eventName: 'greeting_reached' | 'first_real_workflow_started'): void => {
      const resolvedUserId = userName.trim() !== '' ? userName.trim() : 'anonymous';
      const emittedKey = `${eventName}:${resolvedUserId}`;
      if (
        emittedActivationEventsRef.current.has(emittedKey) ||
        telemetryEventsRef.current.some(
          (evt) => evt.eventName === eventName && evt.userId === resolvedUserId,
        )
      ) {
        return;
      }
      emittedActivationEventsRef.current.add(emittedKey);
      const cohort: OnboardingCohort = tutorialPersistenceRef.current.tutorialSeen
        ? 'guided-onboarding'
        : 'pre-onboarding-baseline';
      const event: TutorialTelemetryEvent = {
        eventName,
        userId: resolvedUserId,
        timestamp: new Date().toISOString(),
        firstLaunchAt: firstLaunchAtRef.current,
        cohort,
      };
      emitTutorialEventNonBlocking(event, (evt) => {
        recordTelemetryEvent(evt);
      });
    },
    [recordTelemetryEvent, userName],
  );

  // Users who never saw the tutorial emit no tutorial events, so reaching the greeting is what
  // counts them in the baseline whether or not they go on to start a workflow.
  useEffect(() => {
    if (phase === 'greeting' && !tutorialPersistenceRef.current.tutorialSeen) {
      emitActivationEventOnce('greeting_reached');
    }
  }, [phase, emitActivationEventOnce]);

  const persistTutorialSeen = useCallback((): void => {
    const next = markTutorialSeen(tutorialPersistenceRef.current);
    tutorialPersistenceRef.current = next;
    setTutorialPersistence(next);
    writeSetting(TUTORIAL_CONFIG_KEYS.SEEN, next.tutorialSeen);
  }, []);

  const handleReplayTutorial = useCallback(
    (fromPhase: 'greeting' | 'conversation'): void => {
      sessionRequestIdRef.current += 1;
      const replay = startTutorialReplay(tutorialPersistenceRef.current);
      tutorialPersistenceRef.current = replay.state;
      setTutorialPersistence(replay.state);
      isTutorialReplayRef.current = true;
      setIsTutorialReplay(true);
      setTutorialReturnPhase(fromPhase);
      updatePhase(replay.sessionKind);
    },
    [updatePhase],
  );

  // Listen for admin check result from main process
  useEffect(() => {
    const unsubscribe = window.electronAPI.onAdminCheckResult((result: AdminCheckResult) => {
      setAdminResult(result);
    });
    return () => {
      unsubscribe();
    };
  }, []);

  async function startNewSession(): Promise<void> {
    const requestId = ++sessionRequestIdRef.current;
    setSessionError(null);
    try {
      const id = await window.electronAPI.startSession(workspacePath);
      if (requestId !== sessionRequestIdRef.current || phaseRef.current !== 'greeting') {
        return;
      }
      setSessionId(id);
      emitActivationEventOnce('first_real_workflow_started');
      updatePhase('conversation');
    } catch (err: unknown) {
      if (requestId !== sessionRequestIdRef.current || phaseRef.current !== 'greeting') {
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to start session';
      setSessionError(message);
    }
  }

  // Handle admin check completion and assess launch state for returning users
  useEffect(() => {
    if (phase === 'admin-check' && adminResult?.isAdmin === true) {
      updatePhase('setup');
      const getWorkspacePromise =
        typeof window.electronAPI.getWorkspace === 'function'
          ? window.electronAPI.getWorkspace()
          : Promise.resolve(null);
      void Promise.all([
        window.electronAPI.assessLaunchState(),
        window.electronAPI.getProfile(),
        getWorkspacePromise,
        readSetting(TUTORIAL_CONFIG_KEYS.SEEN),
        readSetting(TUTORIAL_CONFIG_KEYS.AUTO_LAUNCH),
        readSetting(TUTORIAL_ARTIFACT_KEY),
        readSetting(TUTORIAL_TELEMETRY_KEY),
        readSetting(FIRST_LAUNCH_AT_KEY),
      ])
        .then(
          ([
            launchState,
            profile,
            savedWorkspace,
            rawSeen,
            rawAutoLaunch,
            rawArtifact,
            rawTelemetry,
            rawFirstLaunch,
          ]) => {
            if (profile != null && profile.name !== '') {
              setUserName(profile.name);
            }
            const extractedRole = extractUserRole(profile);
            if (extractedRole !== null) {
              setUserRole(extractedRole);
            }
            if (
              profile != null &&
              profile.avatarPersonaId !== null &&
              profile.avatarPersonaId !== ''
            ) {
              setAvatarPersonaId(profile.avatarPersonaId);
            }
            if (launchState.envKeyDetected === true) {
              setEnvKeyDetected(true);
            }
            const resolvedWorkspace =
              savedWorkspace ??
              (typeof launchState.workspacePath === 'string' ? launchState.workspacePath : '');
            if (resolvedWorkspace !== '') {
              setWorkspacePath(resolvedWorkspace);
            }
            const nextPersistence: TutorialPersistenceState = {
              tutorialSeen: rawSeen === true,
              autoLaunchEnabled: resolveAutoLaunchFlag(rawAutoLaunch),
            };
            tutorialPersistenceRef.current = nextPersistence;
            setTutorialPersistence(nextPersistence);
            setIsFirstLaunchProfileAbsent(!launchState.profileComplete);

            const savedArtifact = parseTutorialArtifact(rawArtifact);
            if (savedArtifact !== null) {
              setTutorialArtifact(savedArtifact);
            }
            const savedEvents = parseTelemetryEvents(rawTelemetry);
            for (const evt of savedEvents) {
              emittedActivationEventsRef.current.add(`${evt.eventName}:${evt.userId}`);
            }
            const cappedSavedEvents = savedEvents.slice(-MAX_TELEMETRY_EVENTS);
            telemetryEventsRef.current = cappedSavedEvents;
            setTelemetryEvents(cappedSavedEvents);
            if (typeof rawFirstLaunch === 'string' && rawFirstLaunch !== '') {
              firstLaunchAtRef.current = rawFirstLaunch;
              setFirstLaunchAt(rawFirstLaunch);
            } else {
              writeSetting(FIRST_LAUNCH_AT_KEY, firstLaunchAtRef.current);
            }

            const firstStep = determineFirstIncompleteStep(launchState);
            goToStep(firstStep);
          },
        )
        .catch(() => {
          // Default to needs-key if launch state assessment fails
        });
    }
  }, [phase, adminResult?.isAdmin, goToStep, updatePhase]);

  // Handle setup step completion
  useEffect(() => {
    if (phase === 'setup' && currentStep === 'ready') {
      const gate = evaluateTutorialGate({
        profileExists: !isFirstLaunchProfileAbsent,
        tutorialSeen: tutorialPersistenceRef.current.tutorialSeen,
        autoLaunchEnabled: tutorialPersistenceRef.current.autoLaunchEnabled,
      });
      if (gate.shouldAutoLaunch) {
        isTutorialReplayRef.current = false;
        setIsTutorialReplay(false);
        setTutorialReturnPhase('greeting');
        updatePhase('tutorial');
      } else {
        updatePhase('greeting');
      }
    }
  }, [phase, currentStep, isFirstLaunchProfileAbsent, updatePhase]);

  // Fetch incomplete sessions when entering greeting phase (including default workspace when skipped)
  useEffect(() => {
    if (phase === 'greeting' && incompleteSessions.length === 0) {
      void window.electronAPI
        .getIncompleteSessions(workspacePath)
        .then((sessions) => {
          if (sessions.length > 0) {
            setIncompleteSessions(
              sessions.map((s) => ({
                id: s.id,
                workspacePath: s.workspacePath,
                updatedAt: s.updatedAt,
              })),
            );
          }
        })
        .catch(() => {
          // Failed to fetch — proceed without resume options
        });
    }
    // incompleteSessions intentionally excluded: it's checked in condition only to prevent re-fetching
    // if already populated. Including it would cause re-fetch every time setIncompleteSessions is called.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, workspacePath]);

  // Admin check phase — block until admin privileges confirmed
  if (phase === 'admin-check') {
    if (adminResult === null) {
      // Waiting for admin check result from main process
      return (
        <div className="flex h-screen w-screen items-center justify-center bg-stage-bg">
          <p className="text-body text-text-muted-on-dark">Checking permissions...</p>
        </div>
      );
    }
    if (!adminResult.isAdmin) {
      return (
        <AdminBlockScreen
          platform={adminResult.platform}
          instructions={adminResult.instructions ?? ''}
          onRetry={() => {
            void window.electronAPI
              .retryAdminCheck()
              .then((result: AdminCheckResult) => {
                setAdminResult(result);
              })
              .catch(() => {
                // Admin check retry failed — keep current state
              });
          }}
          onQuit={() => {
            window.electronAPI.quitApp();
          }}
        />
      );
    }
    // Admin check passed — proceed to setup
    return null;
  }

  // Setup phase — walk through setup steps
  if (phase === 'setup') {
    if (currentStep === 'needs-key') {
      const finishKeyStep = (): void => {
        if (recoveringKey || sessionId !== null) {
          setRecoveringKey(false);
          updatePhase('conversation');
          return;
        }
        completeCurrentStep();
      };
      return (
        <ApiKeySetup
          initialState={recoveringKey ? 'expired' : 'empty'}
          detectedEnvKey={envKeyDetected}
          onValidated={(key: string) =>
            // Propagate storage failures (e.g. OS encryption unavailable) back to ApiKeySetup
            // so it can show an actionable error instead of waiting indefinitely.
            Promise.all([
              window.electronAPI.storeApiKey(key),
              window.electronAPI.setAuthMode('api-key'),
            ]).then(() => {
              finishKeyStep();
            })
          }
          onSubscriptionSelected={() => {
            void window.electronAPI
              .setAuthMode('claude-subscription')
              .then(() => {
                finishKeyStep();
              })
              .catch(() => {
                // Auth mode IPC failure — proceed; mode is best-effort
                finishKeyStep();
              });
          }}
        />
      );
    }

    if (currentStep === 'needs-profile') {
      return (
        <ProfileSetup
          onComplete={(name: string, role?: string) => {
            setUserName(name);
            const trimmedRole = role?.trim() ?? '';
            if (trimmedRole !== '') {
              setUserRole(trimmedRole);
            }
            const saveProfile =
              trimmedRole !== ''
                ? window.electronAPI.setProfile(name, trimmedRole)
                : window.electronAPI.setProfile(name);
            void saveProfile
              .then(() => {
                completeCurrentStep();
              })
              .catch(() => {
                // Profile IPC failure — proceed; name is set in local state
              });
          }}
        />
      );
    }

    if (currentStep === 'needs-workspace') {
      return (
        <WorkspaceSelection
          onSelectFolder={(path: string) => {
            setWorkspacePath(path);
            completeCurrentStep();
          }}
          onSkip={() => {
            void window.electronAPI
              .setWorkspace('')
              .then((resolved: unknown) => {
                if (typeof resolved === 'string' && resolved !== '') {
                  setWorkspacePath(resolved);
                }
                completeCurrentStep();
              })
              .catch(() => {
                completeCurrentStep();
              });
          }}
        />
      );
    }

    if (currentStep === 'needs-avatar') {
      return (
        <AvatarSelection
          onSelect={(personaId: string) => {
            setAvatarPersonaId(personaId);
            void window.electronAPI
              .selectAvatar(personaId)
              .then(() => {
                completeCurrentStep();
              })
              .catch(() => {
                completeCurrentStep();
              });
          }}
        />
      );
    }

    // ready step — return loading state while useEffect transitions phase
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-stage-bg">
        <p className="text-body text-text-muted-on-dark">Loading...</p>
      </div>
    );
  }

  const persona = getPersonaById(avatarPersonaId);
  const resolvedUserName = userName || 'there';

  // Guided tutorial phase — first launch or user-requested replay
  if (phase === 'tutorial') {
    return (
      <TutorialSessionView
        key={userRole ?? 'default'}
        userName={resolvedUserName}
        userRole={userRole}
        avatarName={persona.name}
        riveAssetPath={persona.riveAssetPath}
        accentColor={persona.accentColor}
        ttsVoiceName={persona.ttsVoiceName}
        cohort="guided-onboarding"
        firstLaunchAt={firstLaunchAt}
        onComplete={(artifact) => {
          if (!isTutorialReplayRef.current) {
            persistTutorialSeen();
          }
          isTutorialReplayRef.current = false;
          setIsTutorialReplay(false);
          setTutorialArtifact(artifact);
          writeSetting(TUTORIAL_ARTIFACT_KEY, artifact);
          updatePhase(tutorialReturnPhase);
        }}
        onSkip={() => {
          if (!isTutorialReplayRef.current) {
            persistTutorialSeen();
          }
          isTutorialReplayRef.current = false;
          setIsTutorialReplay(false);
          updatePhase(tutorialReturnPhase);
        }}
        {...(!isTutorialReplay ? { onEmitTelemetry: recordTelemetryEvent } : {})}
      />
    );
  }

  // Greeting phase — show greeting with incomplete sessions or session start error
  if (phase === 'greeting') {
    if (sessionError !== null) {
      return (
        <div className="flex h-screen w-screen flex-col items-center justify-center gap-4 bg-stage-bg">
          <p className="text-body text-semantic-error" role="alert">
            Failed to start session: {sessionError}
          </p>
          <button
            type="button"
            onClick={() => {
              void startNewSession();
            }}
            className="rounded-lg bg-primary px-6 py-3 text-body font-semibold text-white"
          >
            Retry session
          </button>
        </div>
      );
    }

    return (
      <SessionGreeting
        userName={resolvedUserName}
        incompleteSessions={incompleteSessions}
        onResume={(sessionIdToResume: string) => {
          const requestId = ++sessionRequestIdRef.current;
          void window.electronAPI
            .resumeSession(sessionIdToResume)
            .then(() => {
              if (requestId !== sessionRequestIdRef.current || phaseRef.current !== 'greeting') {
                return;
              }
              setSessionId(sessionIdToResume);
              emitActivationEventOnce('first_real_workflow_started');
              updatePhase('conversation');
            })
            .catch(() => {
              // Resume failed — fall through to start new session
            });
        }}
        onStartNew={() => {
          void startNewSession();
        }}
        onReplayTutorial={() => {
          handleReplayTutorial('greeting');
        }}
      />
    );
  }

  // Conversation phase — main interaction
  return (
    <ConversationView
      userName={resolvedUserName}
      avatarName={persona.name}
      riveAssetPath={persona.riveAssetPath}
      accentColor={persona.accentColor}
      ttsVoiceName={persona.ttsVoiceName}
      greeting={getPersonaGreeting(persona, resolvedUserName)}
      workspacePath={workspacePath}
      sessionId={sessionId ?? ''}
      initialArtifact={tutorialArtifact}
      telemetryEvents={telemetryEvents}
      onReplayTutorial={() => {
        handleReplayTutorial('conversation');
      }}
      onSetupKey={() => {
        setRecoveringKey(true);
        goToStep('needs-key');
        updatePhase('setup');
      }}
    />
  );
}
