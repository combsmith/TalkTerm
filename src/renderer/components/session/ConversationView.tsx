import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type { AgentEvent, RecoveryOption } from '../../../shared/types/domain/agent-event';
import type { AuditEntry } from '../../../shared/types/domain/audit-entry';
import { getPersonaById, getPersonaGreeting } from '../../../shared/types/domain/avatar-persona';
import {
  parseQuestions,
  stripMarkdown,
  type QuestionSet,
} from '../../../shared/types/domain/question-parser';
import {
  detectContentType,
  isDocumentContent,
  parseClusteredContent,
  parseMarkdownTable,
  parsePlanContent,
  splitLosslessPlan,
} from '../../../shared/types/domain/render-markdown';
import type { TutorialArtifact } from '../../../shared/types/domain/tutorial-steps';
import type { TutorialTelemetryEvent } from '../../../shared/types/domain/tutorial-telemetry';
import type { UpdateStatus } from '../../../shared/types/domain/updater';
import type {
  WorkspaceTrustAssessment,
  WorkspaceTrustDecision,
} from '../../../shared/types/domain/workspace-trust';
import type {
  SessionOrigin,
  WritebackResult,
  WritebackTarget,
} from '../../../shared/types/domain/writeback';
import type { AvatarAnimationState } from '../../hooks/useAvatarState';
import { useDisplayMode } from '../../hooks/useDisplayMode';
import { useLayoutState, type LayoutMode } from '../../hooks/useLayoutState';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';
import { IpcSpeechStt } from '../../speech/ipc-speech-stt';
import { WebSpeechTts } from '../../speech/web-speech-tts';
import { AvatarCanvas } from '../avatar/AvatarCanvas';
import { CaptionBar } from '../avatar/CaptionBar';
import { FileDropZone } from '../avatar/FileDropZone';
import { StatusIndicator } from '../avatar/StatusIndicator';
import { TextInput } from '../avatar/TextInput';
import type { FeedEntry } from '../display/ActivityFeed';
import { DocumentView } from '../display/DocumentView';
import {
  OutputPanel,
  normalizeClusteredData,
  normalizeComparisonData,
  normalizePlanData,
} from '../display/OutputPanel';
import type { TaskStep } from '../display/TaskProgress';
import { friendlyToolName } from '../display/TaskProgress';
import { AppLayout } from '../layout/AppLayout';
import type { ActionCardData } from '../overlay/ActionCard';
import { ActionPanel } from '../overlay/ActionPanel';
import { ConfirmPlan } from '../overlay/ConfirmPlan';
import { ErrorRecovery } from '../overlay/ErrorRecovery';
import { WorkspaceTrustDialog } from '../overlay/WorkspaceTrustDialog';
import { WritebackModal } from '../overlay/WritebackModal';
import { AuditLog } from './AuditLog';
import { OnboardingFunnelReport } from './OnboardingFunnelReport';
import { QuestionCardStack } from './QuestionCardStack';
import { SuggestionChips } from './SuggestionChips';

const DEFAULT_PERSONA = getPersonaById('mary');
const MAX_ACTIVITY_ENTRIES = 100;
const PREFERENCES_RESET_MESSAGE = "Done — I've forgotten your saved preferences for this project.";
const PREFERENCES_RESET_ERROR_MESSAGE = "I couldn't reset your saved preferences right now.";
const RESET_PREFERENCE_PHRASES = new Set([
  'forget my preferences',
  'reset my preferences',
  'stop suggesting defaults',
]);

function formatFeedTimestamp(): string {
  return new Date().toISOString().slice(11, 19);
}

function extractNativeQuestionAnswers(
  aggregatedMessage: string,
  questionSet: QuestionSet | null,
): Record<string, string> {
  const answers: Record<string, string> = {};
  if (questionSet === null) {
    return answers;
  }
  const markers = questionSet.questions.map((q) => ({
    key: q.body !== '' ? q.body : q.title,
    marker: `${String(q.index)}. **${q.title}** — ${q.body}\n   **Answer:** `,
  }));
  for (let i = 0; i < markers.length; i++) {
    const current = markers[i];
    if (current === undefined) continue;
    const startIdx = aggregatedMessage.indexOf(current.marker);
    if (startIdx === -1) continue;
    const valueStart = startIdx + current.marker.length;
    const next = markers[i + 1];
    const nextMarkerIdx =
      next !== undefined ? aggregatedMessage.indexOf(next.marker, valueStart) : -1;
    const rawValue =
      nextMarkerIdx === -1
        ? aggregatedMessage.slice(valueStart)
        : aggregatedMessage.slice(valueStart, nextMarkerIdx);
    Object.defineProperty(answers, current.key, {
      value: rawValue.trim(),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return answers;
}

interface ConversationViewProps {
  userName: string;
  avatarName: string;
  sessionId: string;
  riveAssetPath?: string;
  accentColor?: string;
  ttsVoiceName?: string;
  greeting?: string;
  workspacePath?: string;
  initialArtifact?: TutorialArtifact | null;
  onReplayTutorial?: () => void;
  telemetryEvents?: readonly TutorialTelemetryEvent[];
  onSetupKey?: () => void;
}

export function ConversationView({
  userName,
  avatarName,
  sessionId,
  riveAssetPath = DEFAULT_PERSONA.riveAssetPath,
  accentColor = DEFAULT_PERSONA.accentColor,
  ttsVoiceName = DEFAULT_PERSONA.ttsVoiceName,
  greeting,
  workspacePath,
  initialArtifact,
  onReplayTutorial,
  telemetryEvents,
  onSetupKey,
}: ConversationViewProps): ReactElement {
  const [avatarState, setAvatarState] = useState<AvatarAnimationState>('ready');
  const [caption, setCaption] = useState<string | null>(
    greeting ?? getPersonaGreeting(DEFAULT_PERSONA, userName),
  );
  const [isCaptionVisible, setIsCaptionVisible] = useState(true);
  const [inputValue, setInputValue] = useState('');
  const [sttSupported, setSttSupported] = useState(true);
  const [liveMode, setLiveMode] = useState(false);
  const [activeQuestionSet, setActiveQuestionSet] = useState<QuestionSet | null>(null);
  const [spokenQuestionAnswer, setSpokenQuestionAnswer] = useState<{
    text: string;
    seq: number;
  } | null>(null);
  const activeQuestionSetRef = useRef<QuestionSet | null>(null);
  activeQuestionSetRef.current = activeQuestionSet;
  const [activeDocument, setActiveDocument] = useState<string | null>(null);
  const [activeError, setActiveError] = useState<{
    userMessage: string;
    recoveryOptions: RecoveryOption[];
  } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    requestId: string;
    action: string;
    description: string;
  } | null>(null);
  const pendingConfirmRef = useRef<{
    requestId: string;
    action: string;
    description: string;
  } | null>(null);
  pendingConfirmRef.current = pendingConfirm;
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const lastMessageRef = useRef<string | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showAuditLog, setShowAuditLog] = useState(false);
  const [showOnboardingMetrics, setShowOnboardingMetrics] = useState(false);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [trustAssessment, setTrustAssessment] = useState<WorkspaceTrustAssessment | null>(null);
  const [trustAssessFailed, setTrustAssessFailed] = useState(false);
  const [trustAssessRetrySeq, setTrustAssessRetrySeq] = useState(0);
  const [preferredTitles, setPreferredTitles] = useState<ReadonlySet<string>>(() => new Set());
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [writebackState, setWritebackState] = useState<{
    content: string;
    defaultOrigin: SessionOrigin;
    isSubmitting: boolean;
    errorMessage: string | null;
  } | null>(null);
  const [writebackConfirmation, setWritebackConfirmation] = useState<WritebackResult | null>(null);
  const agentType = avatarName.toLowerCase();
  const shownArtifactKeyRef = useRef<string | null>(null);
  const displayMode = useDisplayMode();
  const {
    mode: layoutMode,
    showBoth,
    showDecision,
    showOutput,
    reset: resetLayout,
  } = useLayoutState();
  const displayModeRef = useRef(displayMode.mode);
  displayModeRef.current = displayMode.mode;
  const pendingNativePlanRef = useRef(false);
  const { isOnline } = useNetworkStatus();
  const taskStepsRef = useRef<TaskStep[]>([]);
  const toolStartTimeRef = useRef(new Map<string, number>());
  const activityEntriesRef = useRef<FeedEntry[]>([]);
  const pendingQuestionRequestIdRef = useRef<string | null>(null);
  /** Debounce timer for progress caption — avoids flickering on transient events */
  const progressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sttRef = useRef<IpcSpeechStt | null>(null);
  const ttsRef = useRef<WebSpeechTts | null>(null);
  const avatarStateRef = useRef<AvatarAnimationState>(avatarState);
  avatarStateRef.current = avatarState;
  const turnActiveRef = useRef(false);
  const voiceRef = useRef<string | undefined>(undefined);
  const liveModeRef = useRef(false);
  const restartListeningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Accumulates text events within a single agent turn for question detection */
  const pendingTextRef = useRef('');
  /** Debounce timer for text flush — allows multi-chunk responses to accumulate before parsing */
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearRestartListeningTimer = useCallback((): void => {
    if (restartListeningTimerRef.current !== null) {
      clearTimeout(restartListeningTimerRef.current);
      restartListeningTimerRef.current = null;
    }
  }, []);

  const clearPendingTimers = useCallback((): void => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (progressTimerRef.current !== null) {
      clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
  }, []);

  const scheduleLiveModeRestart = useCallback((): void => {
    if (liveModeRef.current) {
      clearRestartListeningTimer();
      restartListeningTimerRef.current = setTimeout(() => {
        restartListeningTimerRef.current = null;
        if (liveModeRef.current) {
          startListeningRef.current?.();
        }
      }, 300);
    }
  }, [clearRestartListeningTimer]);

  // Keep ref in sync with state for use in callbacks
  useEffect(() => {
    liveModeRef.current = liveMode;
  }, [liveMode]);

  // Display persisted tutorial starter artifact inside OutputPanel
  useEffect(() => {
    if (initialArtifact == null) {
      return;
    }
    const artifactKey = `${initialArtifact.title}:${initialArtifact.createdAt}`;
    if (shownArtifactKeyRef.current === artifactKey) {
      return;
    }
    shownArtifactKeyRef.current = artifactKey;
    displayModeRef.current = 'clustered-cards';
    displayMode.setContent({
      type: 'clustered-cards',
      data: {
        clusters: [
          {
            category: initialArtifact.title,
            ideas: initialArtifact.items.map((title) => ({ title })),
          },
        ],
      },
    });
  }, [initialArtifact, displayMode.setContent]); // eslint-disable-line react-hooks/exhaustive-deps -- setContent is stable (useCallback)

  // Initialize STT and TTS instances
  useEffect(() => {
    const stt = new IpcSpeechStt();
    const tts = new WebSpeechTts();
    sttRef.current = stt;
    ttsRef.current = tts;

    return () => {
      clearRestartListeningTimer();
      stt.stop();
      tts.stop();
    };
  }, [clearRestartListeningTimer]);

  // Voice list may load async — resolve via WebSpeechTts abstraction and listen for updates
  useEffect(() => {
    const tts = ttsRef.current;
    if (tts === null) {
      return;
    }
    voiceRef.current = tts.resolveVoice(ttsVoiceName);
    return tts.onVoicesChanged(() => {
      voiceRef.current = tts.resolveVoice(ttsVoiceName);
    });
  }, [ttsVoiceName]);

  // Assess workspace trust before relying on folder-scoped AI config
  useEffect(() => {
    if (
      workspacePath === undefined ||
      workspacePath === '' ||
      typeof window.electronAPI.assessWorkspaceTrust !== 'function'
    ) {
      setTrustAssessment(null);
      setTrustAssessFailed(false);
      return;
    }
    let cancelled = false;
    setTrustAssessFailed(false);
    void window.electronAPI
      .assessWorkspaceTrust(workspacePath)
      .then((assessment) => {
        if (!cancelled) {
          setTrustAssessFailed(false);
          if (assessment.requiresPrompt) {
            setTrustAssessment(assessment);
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTrustAssessFailed(true);
          setCaption(
            "I couldn't check this folder's assistant settings. Folder instructions remain disabled.",
          );
          setIsCaptionVisible(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath, trustAssessRetrySeq]);

  // Load learned menu preferences for this avatar & workspace
  useEffect(() => {
    if (
      workspacePath === undefined ||
      workspacePath === '' ||
      typeof window.electronAPI.listPreferences !== 'function'
    ) {
      setPreferredTitles(new Set());
      return;
    }
    let cancelled = false;
    void window.electronAPI
      .listPreferences(agentType, workspacePath)
      .then((preferences) => {
        if (cancelled) {
          return;
        }
        const titles = new Set<string>();
        for (const pref of preferences) {
          if (pref.key === 'menu-choice') {
            titles.add(pref.value);
          }
        }
        setPreferredTitles(titles);
      })
      .catch(() => {
        // Preference loading failure must not block conversation view
      });
    return () => {
      cancelled = true;
    };
  }, [agentType, workspacePath]);

  // Subscribe to auto-updater status updates and fetch initial status when available
  useEffect(() => {
    let cancelled = false;
    if (typeof window.electronAPI.getUpdateStatus === 'function') {
      void window.electronAPI
        .getUpdateStatus()
        .then((status) => {
          if (!cancelled) {
            setUpdateStatus(status);
          }
        })
        .catch(() => {
          // Update status failure must not block conversation view
        });
    }
    const unsubscribe =
      typeof window.electronAPI.onUpdateStatusChange === 'function'
        ? window.electronAPI.onUpdateStatusChange((status) => {
            setUpdateStatus(status);
          })
        : undefined;
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const appendActivityEntry = useCallback(
    (actionType: string, description: string): void => {
      const nextEntries = [
        ...activityEntriesRef.current,
        { timestamp: formatFeedTimestamp(), actionType, description },
      ].slice(-MAX_ACTIVITY_ENTRIES);
      activityEntriesRef.current = nextEntries;
      if (displayModeRef.current === 'activity-feed') {
        displayMode.setContent({
          type: 'activity-feed',
          data: { entries: nextEntries },
        });
      }
    },
    [displayMode.setContent], // eslint-disable-line react-hooks/exhaustive-deps -- setContent is stable (useCallback)
  );

  /** Ref to startListening so flushPendingText can access it without circular deps */
  const startListeningRef = useRef<(() => void) | null>(null);
  /** Ref to latest handleSendInternal so long-lived STT callbacks never capture stale props */
  const handleSendInternalRef = useRef<((text: string) => void) | null>(null);

  // Barge-in: in live mode, start STT during TTS so voice can interrupt
  useEffect(() => {
    if (liveMode && avatarState === 'speaking') {
      const stt = sttRef.current;
      if (stt !== null && !stt.isListening) {
        stt.onResult = (result): void => {
          if (result.isFinal && result.transcript.trim() !== '') {
            const text = result.transcript.trim();
            // Voice barge-in: stop TTS and process the new input
            ttsRef.current?.stop();
            pendingTextRef.current = '';
            if (
              activeQuestionSetRef.current !== null &&
              activeQuestionSetRef.current.kind !== 'menu'
            ) {
              setSpokenQuestionAnswer((prev) => ({
                text,
                seq: (prev?.seq ?? 0) + 1,
              }));
              return;
            }
            handleSendInternalRef.current?.(text);
          }
        };
        stt.start();
      }
    }
  }, [liveMode, avatarState]);

  // Speak the active question aloud during live-mode guided answering (FR59)
  const speakActiveQuestion = useCallback(
    (questionBody: string): void => {
      if (!liveModeRef.current) {
        return;
      }
      clearRestartListeningTimer();
      sttRef.current?.stop();
      const plainQuestion = stripMarkdown(questionBody);
      setAvatarState('speaking');
      setCaption(plainQuestion);
      setIsCaptionVisible(true);
      if (ttsRef.current !== null) {
        ttsRef.current.onEnd = (): void => {
          setAvatarState('ready');
          scheduleLiveModeRestart();
        };
        ttsRef.current.speak(plainQuestion, voiceRef.current);
      } else {
        setAvatarState('ready');
        scheduleLiveModeRestart();
      }
    },
    [clearRestartListeningTimer, scheduleLiveModeRestart],
  );

  const finishPlaybackOrStayBusy = useCallback((): void => {
    if (turnActiveRef.current) {
      if (liveModeRef.current) {
        sttRef.current?.stop();
      }
      avatarStateRef.current = 'thinking';
      setAvatarState('thinking');
      return;
    }
    avatarStateRef.current = 'ready';
    setAvatarState('ready');
    scheduleLiveModeRestart();
  }, [scheduleLiveModeRestart]);

  // Flush accumulated text — parse as cards or display as plain text
  const flushPendingText = useCallback((): void => {
    const text = pendingTextRef.current;
    if (text === '') return;

    if (pendingQuestionRequestIdRef.current !== null) {
      pendingTextRef.current = '';
      return;
    }

    const parsed = parseQuestions(text);
    console.debug(
      '[ConversationView] flushing text, length=',
      text.length,
      'parsed=',
      parsed !== null ? `${String(parsed.questions.length)} items` : 'null',
    );

    if (parsed !== null) {
      pendingTextRef.current = '';
      setSpokenQuestionAnswer(null);
      setActiveQuestionSet(parsed);
      const firstQuestion = parsed.kind !== 'menu' ? parsed.questions[0] : undefined;

      // If preamble is long enough for a document, show it in DocumentView
      if (isDocumentContent(parsed.preamble)) {
        if (!pendingNativePlanRef.current) {
          displayModeRef.current = 'none';
          displayMode.clear();
          setActiveDocument(parsed.preamble);
        }
        if (liveModeRef.current && firstQuestion !== undefined) {
          speakActiveQuestion(firstQuestion.body);
        } else {
          setCaption(null);
          setIsCaptionVisible(false);
          finishPlaybackOrStayBusy();
        }
      } else {
        setAvatarState(
          parsed.preamble !== '' ? 'speaking' : turnActiveRef.current ? 'thinking' : 'ready',
        );
        setCaption(parsed.preamble !== '' ? parsed.preamble : null);
        setIsCaptionVisible(parsed.preamble !== '');
        if (ttsRef.current !== null && parsed.preamble !== '') {
          ttsRef.current.onEnd = (): void => {
            if (liveModeRef.current && firstQuestion !== undefined) {
              speakActiveQuestion(firstQuestion.body);
              return;
            }
            finishPlaybackOrStayBusy();
          };
          ttsRef.current.speak(parsed.preamble, voiceRef.current);
        } else if (liveModeRef.current && firstQuestion !== undefined) {
          speakActiveQuestion(firstQuestion.body);
        } else if (!turnActiveRef.current) {
          scheduleLiveModeRestart();
        }
      }
    } else {
      const contentType = detectContentType(text);
      if (contentType === 'document') {
        pendingTextRef.current = '';
        if (pendingNativePlanRef.current) return;
        displayModeRef.current = 'none';
        displayMode.clear();
        setActiveDocument(text);
        setCaption(null);
        setIsCaptionVisible(false);
        finishPlaybackOrStayBusy();
      } else if (contentType === 'comparison-table') {
        pendingTextRef.current = '';
        if (pendingNativePlanRef.current) return;
        displayModeRef.current = 'comparison-table';
        displayMode.setContent({
          type: 'comparison-table',
          data: normalizeComparisonData(parseMarkdownTable(text)),
        });
        setCaption("Here's a comparison for you.");
        setIsCaptionVisible(true);
        finishPlaybackOrStayBusy();
      } else if (contentType === 'plan') {
        pendingTextRef.current = '';
        if (pendingNativePlanRef.current) return;
        displayModeRef.current = 'plan-preview';
        // detectContentType only returns 'plan' when the conversion is lossless; the optional
        // intro line becomes the plan heading so it isn't dropped either.
        const intro = splitLosslessPlan(text)?.intro ?? '';
        displayMode.setContent({
          type: 'plan-preview',
          data: {
            ...normalizePlanData(parsePlanContent(text)),
            ...(intro !== '' ? { approach: intro } : {}),
          },
        });
        setCaption("Here's my proposed plan.");
        setIsCaptionVisible(true);
        finishPlaybackOrStayBusy();
      } else if (contentType === 'clustered-cards') {
        pendingTextRef.current = '';
        if (pendingNativePlanRef.current) return;
        displayModeRef.current = 'clustered-cards';
        displayMode.setContent({
          type: 'clustered-cards',
          data: normalizeClusteredData(parseClusteredContent(text)),
        });
        setCaption("I've organized this into categories.");
        setIsCaptionVisible(true);
        finishPlaybackOrStayBusy();
      } else {
        const content = pendingTextRef.current;
        pendingTextRef.current = '';
        avatarStateRef.current = 'speaking';
        setAvatarState('speaking');
        setCaption(stripMarkdown(content));
        setIsCaptionVisible(true);
        if (ttsRef.current !== null) {
          ttsRef.current.onEnd = (): void => {
            finishPlaybackOrStayBusy();
          };
          ttsRef.current.speak(content, voiceRef.current);
        }
      }
    }
  }, [displayMode.setContent, finishPlaybackOrStayBusy, scheduleLiveModeRestart]); // eslint-disable-line react-hooks/exhaustive-deps -- setContent is stable (useCallback)

  // Subscribe to agent events from main process
  useEffect(() => {
    const unsubscribe = window.electronAPI.onAgentEvent((event: AgentEvent) => {
      switch (event.type) {
        case 'text': {
          // Accumulate text — debounce to allow multi-chunk responses to arrive
          pendingTextRef.current =
            pendingTextRef.current !== ''
              ? `${pendingTextRef.current}\n${event.content}`
              : event.content;

          // Clear any pending flush timer
          if (flushTimerRef.current !== null) {
            clearTimeout(flushTimerRef.current);
          }

          // Show thinking state while buffering
          setAvatarState('thinking');
          setCaption(null);

          // Debounce: wait 600ms for more text to arrive before parsing/displaying
          flushTimerRef.current = setTimeout(() => {
            flushTimerRef.current = null;
            flushPendingText();
          }, 600);
          break;
        }
        case 'tool-call': {
          turnActiveRef.current = true;
          setAvatarState('thinking');
          setCaption(`${friendlyToolName(event.toolName)}...`);
          setIsCaptionVisible(true);
          appendActivityEntry('tool-call', `${friendlyToolName(event.toolName)} started`);
          // Track as TaskProgress step
          toolStartTimeRef.current.set(event.toolName, Date.now());
          const updatedSteps = [
            ...taskStepsRef.current.filter((s) => s.name !== event.toolName),
            { name: event.toolName, status: 'in-progress' as const },
          ];
          taskStepsRef.current = updatedSteps;
          if (displayModeRef.current !== 'activity-feed') {
            displayModeRef.current = 'task-progress';
            displayMode.setContent({
              type: 'task-progress',
              data: { steps: updatedSteps },
            });
          }
          break;
        }
        case 'tool-result': {
          turnActiveRef.current = true;
          const resultCaption = event.success
            ? `${friendlyToolName(event.toolName)} done`
            : `${friendlyToolName(event.toolName)} failed`;
          setCaption(resultCaption);
          appendActivityEntry('tool-result', resultCaption);
          const startTime = toolStartTimeRef.current.get(event.toolName);
          const elapsed = startTime !== undefined ? Date.now() - startTime : undefined;
          const resultSteps = taskStepsRef.current.map((s): TaskStep => {
            if (s.name === event.toolName) {
              const updated: TaskStep = {
                name: s.name,
                status: event.success ? 'completed' : 'failed',
              };
              if (elapsed !== undefined) {
                updated.elapsedMs = elapsed;
              }
              return updated;
            }
            return s;
          });
          taskStepsRef.current = resultSteps;
          if (displayModeRef.current !== 'activity-feed') {
            displayModeRef.current = 'task-progress';
            displayMode.setContent({
              type: 'task-progress',
              data: { steps: resultSteps },
            });
          }
          break;
        }
        case 'error':
          turnActiveRef.current = false;
          pendingNativePlanRef.current = false;
          clearPendingTimers();
          pendingTextRef.current = '';
          setAvatarState('ready');
          setCaption(event.userMessage);
          setIsCaptionVisible(true);
          if (event.recoveryOptions.length > 0) {
            setActiveError({
              userMessage: event.userMessage,
              recoveryOptions: event.recoveryOptions,
            });
          }
          // Speak error message via avatar TTS
          if (ttsRef.current !== null && event.recoveryOptions.length > 0) {
            ttsRef.current.speak(event.userMessage, voiceRef.current);
          }
          break;
        case 'complete': {
          const hadPendingText = pendingTextRef.current !== '';
          const wasTurnActive = turnActiveRef.current;
          turnActiveRef.current = false;
          appendActivityEntry('complete', event.summary !== '' ? event.summary : 'Turn complete');
          // Flush any buffered text immediately on completion
          clearPendingTimers();
          if (taskStepsRef.current.length > 0 && displayModeRef.current === 'task-progress') {
            const now = Date.now();
            const isCancelled = event.summary.toLowerCase().includes('cancelled') || !wasTurnActive;
            const finalizedStatus: TaskStep['status'] = isCancelled ? 'failed' : 'completed';
            const finalizedSteps = taskStepsRef.current.map((s): TaskStep => {
              if (s.status !== 'in-progress') return s;
              const startTime = toolStartTimeRef.current.get(s.name);
              const elapsed = startTime !== undefined ? now - startTime : undefined;
              return {
                name: s.name,
                status: finalizedStatus,
                ...(elapsed !== undefined ? { elapsedMs: elapsed } : {}),
              };
            });
            displayMode.setContent({
              type: 'task-progress',
              data: { steps: finalizedSteps },
            });
          }
          flushPendingText();
          setAvatarState((prev) => (prev === 'speaking' ? prev : 'ready'));
          if (!hadPendingText && wasTurnActive && avatarStateRef.current !== 'speaking') {
            scheduleLiveModeRestart();
          }
          // Clear task progress tracking for next turn
          taskStepsRef.current = [];
          toolStartTimeRef.current.clear();
          break;
        }
        case 'progress':
          turnActiveRef.current = true;
          appendActivityEntry('progress', event.step);
          if (
            (event.status === 'completed' || event.status === 'failed') &&
            taskStepsRef.current.some((s) => s.status === 'in-progress')
          ) {
            const now = Date.now();
            const updatedSteps = taskStepsRef.current.map((s): TaskStep => {
              if (s.status !== 'in-progress') return s;
              const startTime = toolStartTimeRef.current.get(s.name);
              const elapsed = startTime !== undefined ? now - startTime : undefined;
              return {
                name: s.name,
                status: event.status,
                ...(elapsed !== undefined ? { elapsedMs: elapsed } : {}),
              };
            });
            taskStepsRef.current = updatedSteps;
            if (displayModeRef.current !== 'activity-feed') {
              displayMode.setContent({
                type: 'task-progress',
                data: { steps: updatedSteps },
              });
            }
          }
          // Debounce progress captions — avoids flicker when rate_limit_event is immediately
          // followed by result:success (which happens on nearly every SDK turn per logs)
          if (progressTimerRef.current !== null) {
            clearTimeout(progressTimerRef.current);
          }
          progressTimerRef.current = setTimeout(() => {
            progressTimerRef.current = null;
            setAvatarState((prev) => (prev === 'speaking' ? prev : 'thinking'));
            setCaption(event.step);
            setIsCaptionVisible(true);
          }, 300);
          break;
        case 'confirm-request': {
          clearPendingTimers();
          pendingTextRef.current = '';
          turnActiveRef.current = false;
          const confirmRequest = {
            requestId: event.requestId,
            action: event.action,
            description: event.description,
          };
          pendingConfirmRef.current = confirmRequest;
          avatarStateRef.current = 'ready';
          setAvatarState('ready');
          setCaption(`${event.description} — confirm?`);
          setIsCaptionVisible(true);
          setPendingConfirm(confirmRequest);
          break;
        }
        case 'questions-requested': {
          clearPendingTimers();
          pendingTextRef.current = '';
          turnActiveRef.current = false;
          pendingQuestionRequestIdRef.current = event.requestId;
          activeQuestionSetRef.current = event.questionSet;
          setSpokenQuestionAnswer(null);
          setShowAuditLog(false);
          setActiveQuestionSet(event.questionSet);
          const preamble = event.questionSet.preamble;
          const firstQuestion =
            event.questionSet.kind !== 'menu' ? event.questionSet.questions[0] : undefined;
          setCaption(preamble !== '' ? preamble : 'Please answer a few quick questions.');
          setIsCaptionVisible(true);
          if (ttsRef.current !== null && preamble !== '') {
            avatarStateRef.current = 'speaking';
            setAvatarState('speaking');
            ttsRef.current.onEnd = (): void => {
              if (liveModeRef.current && firstQuestion !== undefined) {
                speakActiveQuestion(firstQuestion.body);
                return;
              }
              finishPlaybackOrStayBusy();
            };
            ttsRef.current.speak(preamble, voiceRef.current);
          } else if (liveModeRef.current && firstQuestion !== undefined) {
            speakActiveQuestion(firstQuestion.body);
          } else {
            avatarStateRef.current = 'ready';
            setAvatarState('ready');
          }
          break;
        }
        case 'plan-proposed': {
          clearPendingTimers();
          pendingTextRef.current = '';
          pendingNativePlanRef.current = true;
          setShowAuditLog(false);
          const losslessPlan = splitLosslessPlan(event.planMarkdown);
          if (losslessPlan !== null) {
            setActiveDocument(null);
            displayModeRef.current = 'plan-preview';
            displayMode.setContent({
              type: 'plan-preview',
              data: {
                ...normalizePlanData(parsePlanContent(event.planMarkdown)),
                ...(losslessPlan.intro !== '' ? { approach: losslessPlan.intro } : {}),
              },
            });
          } else {
            displayModeRef.current = 'none';
            displayMode.clear();
            setActiveDocument(event.planMarkdown);
          }
          setCaption("Here's my proposed plan — take a look before I begin.");
          setIsCaptionVisible(true);
          break;
        }
        case 'thinking':
          turnActiveRef.current = true;
          setAvatarState('deep-thinking');
          break;
        case 'suggestion':
          setSuggestions((prev) => [...new Set([...prev, ...event.suggestions])]);
          break;
        case 'auth-status':
          appendActivityEntry('auth-status', event.message);
          setAuthNotice(event.message);
          break;
        /* c8 ignore next 3 */
        default:
          const _exhaustive: never = event;
          break;
      }
    });

    return () => {
      unsubscribe();
      clearPendingTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setContent/clear are stable (useCallback)
  }, [
    appendActivityEntry,
    clearPendingTimers,
    finishPlaybackOrStayBusy,
    flushPendingText,
    scheduleLiveModeRestart,
    speakActiveQuestion,
    displayMode.setContent,
    displayMode.clear,
  ]);

  const startListening = useCallback((): void => {
    const stt = sttRef.current;
    if (stt === null) return;
    if (stt.isListening) return;

    stt.onResult = (result): void => {
      if (result.isFinal) {
        const text = result.transcript.trim();
        if (text !== '') {
          setInputValue('');
          setCaption(null);
          setIsCaptionVisible(false);
          if (
            activeQuestionSetRef.current !== null &&
            activeQuestionSetRef.current.kind !== 'menu'
          ) {
            setSpokenQuestionAnswer((prev) => ({
              text,
              seq: (prev?.seq ?? 0) + 1,
            }));
            return;
          }
          handleSendInternalRef.current?.(text);
        }
      } else {
        setCaption(result.transcript);
        setIsCaptionVisible(true);
      }
    };

    stt.onError = (error): void => {
      if (
        error.message.includes('not supported') ||
        error.message.includes('Failed to initialize')
      ) {
        setSttSupported(false);
        setCaption('Speech recognition is not available. Please check the logs for details.');
      } else if (error.message.includes('Microphone')) {
        setCaption('Microphone access failed. Please check your system permissions.');
      } else {
        setCaption('Could not hear you clearly. Please try again.');
      }
      clearRestartListeningTimer();
      liveModeRef.current = false;
      setLiveMode(false);
      setIsCaptionVisible(true);
      setAvatarState('ready');
    };

    stt.onEnd = (): void => {
      setAvatarState((prev) => {
        if (prev === 'listening') {
          return 'ready';
        }
        return prev;
      });
    };

    stt.start();
    setAvatarState('listening');
    setCaption('Listening...');
    setIsCaptionVisible(true);
  }, [clearRestartListeningTimer]);

  // Keep ref in sync so flushPendingText can call startListening without circular deps
  startListeningRef.current = startListening;

  /** FR37 — Stop avatar talking (barge-in). Stops TTS/STT and cancels agent. */
  function handleStopTalking(): void {
    clearRestartListeningTimer();
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (progressTimerRef.current !== null) {
      clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    turnActiveRef.current = false;
    pendingNativePlanRef.current = false;
    pendingQuestionRequestIdRef.current = null;
    activeQuestionSetRef.current = null;
    pendingConfirmRef.current = null;
    ttsRef.current?.stop();
    sttRef.current?.stop();
    pendingTextRef.current = '';
    liveModeRef.current = false;
    setLiveMode(false);
    setActiveQuestionSet(null);
    setSpokenQuestionAnswer(null);
    setPendingConfirm(null);
    setAvatarState('ready');
    setCaption(null);
    setIsCaptionVisible(false);
    window.electronAPI.cancelAgent();
  }

  function handleReplayTutorialClick(): void {
    if (
      turnActiveRef.current ||
      pendingConfirm !== null ||
      pendingQuestionRequestIdRef.current !== null ||
      liveMode ||
      avatarState === 'speaking'
    ) {
      handleStopTalking();
    }
    onReplayTutorial?.();
  }

  function announceResetOutcome(message: string, clearPreferences: boolean): void {
    if (clearPreferences) {
      setPreferredTitles(new Set());
    }
    setCaption(message);
    setIsCaptionVisible(true);
    setAvatarState('speaking');
    if (ttsRef.current !== null) {
      ttsRef.current.onEnd = (): void => {
        setAvatarState('ready');
        scheduleLiveModeRestart();
      };
      ttsRef.current.speak(message, voiceRef.current);
    } else {
      setAvatarState('ready');
      scheduleLiveModeRestart();
    }
  }

  function handleSendInternal(text: string): void {
    const normalized = text
      .trim()
      .toLowerCase()
      .replace(/[.!?]+$/, '')
      .replace(/\s+/g, ' ');
    if (RESET_PREFERENCE_PHRASES.has(normalized)) {
      clearRestartListeningTimer();
      sttRef.current?.stop();
      ttsRef.current?.stop();
      setInputValue('');
      setSuggestions([]);
      if (typeof window.electronAPI.resetPreferences !== 'function') {
        announceResetOutcome(PREFERENCES_RESET_ERROR_MESSAGE, false);
        return;
      }
      const targetWorkspace =
        workspacePath !== undefined && workspacePath !== '' ? workspacePath : undefined;
      const resetPromise =
        targetWorkspace !== undefined
          ? window.electronAPI.resetPreferences(targetWorkspace, agentType)
          : window.electronAPI.resetPreferences(undefined, agentType);
      void resetPromise
        .then(() => {
          announceResetOutcome(PREFERENCES_RESET_MESSAGE, true);
        })
        .catch(() => {
          announceResetOutcome(PREFERENCES_RESET_ERROR_MESSAGE, false);
        });
      return;
    }

    const hadPendingPrompt =
      pendingQuestionRequestIdRef.current !== null || pendingConfirmRef.current !== null;
    clearRestartListeningTimer();
    turnActiveRef.current = true;
    pendingNativePlanRef.current = false;
    pendingQuestionRequestIdRef.current = null;
    pendingConfirmRef.current = null;
    sttRef.current?.stop();
    ttsRef.current?.stop();
    pendingTextRef.current = '';
    taskStepsRef.current = [];
    toolStartTimeRef.current.clear();
    lastMessageRef.current = text;
    setSuggestions([]);

    setCaption(null);
    setIsCaptionVisible(false);
    setAvatarState('thinking');
    setInputValue('');
    setActiveError(null);
    setPendingConfirm(null);
    setShowAuditLog(false);
    // A new turn supersedes any open question stack — otherwise later voice input
    // would be routed into the obsolete questionnaire instead of the agent.
    activeQuestionSetRef.current = null;
    setActiveQuestionSet(null);
    setSpokenQuestionAnswer(null);
    displayModeRef.current = 'none';
    displayMode.clear();

    if (hadPendingPrompt) {
      window.electronAPI.cancelAgent();
    }

    window.electronAPI.sendAgentMessage(sessionId, text).catch(() => {
      turnActiveRef.current = false;
      setAvatarState('ready');
      setCaption('Something went wrong. Please try again.');
      setIsCaptionVisible(true);
    });
  }

  handleSendInternalRef.current = handleSendInternal;

  function handleSend(text: string): void {
    handleSendInternal(text);
  }

  /** FR59 — Submit aggregated answers from question card stack */
  function handleQuestionSubmit(aggregatedMessage: string): void {
    const pendingRequestId = pendingQuestionRequestIdRef.current;
    const currentQuestionSet = activeQuestionSetRef.current;
    setSpokenQuestionAnswer(null);
    activeQuestionSetRef.current = null;
    setActiveQuestionSet(null);

    if (pendingRequestId !== null) {
      pendingQuestionRequestIdRef.current = null;
      const answers = extractNativeQuestionAnswers(aggregatedMessage, currentQuestionSet);
      turnActiveRef.current = true;
      setAvatarState('thinking');
      setCaption(null);
      setIsCaptionVisible(false);
      window.electronAPI.answerAgentQuestions(answers, pendingRequestId);
      return;
    }

    handleSendInternal(aggregatedMessage);
  }

  /** Dismiss question card stack without submitting */
  function handleQuestionDismiss(): void {
    const pendingRequestId = pendingQuestionRequestIdRef.current;
    pendingQuestionRequestIdRef.current = null;
    setSpokenQuestionAnswer(null);
    activeQuestionSetRef.current = null;
    setActiveQuestionSet(null);
    if (pendingRequestId !== null) {
      turnActiveRef.current = false;
      setAvatarState('ready');
      window.electronAPI.cancelAgent();
    }
  }

  const refreshAuditHistory = useCallback((): void => {
    if (typeof window.electronAPI.getSessionAuditHistory !== 'function') {
      return;
    }
    void window.electronAPI
      .getSessionAuditHistory(sessionId)
      .then((entries) => {
        setAuditEntries(entries);
      })
      .catch(() => {
        setCaption("I couldn't load action history right now. Please try again.");
        setIsCaptionVisible(true);
      });
  }, [sessionId]);

  const handleToggleAuditLog = useCallback((): void => {
    if (showAuditLog) {
      setShowAuditLog(false);
      return;
    }
    setShowAuditLog(true);
    refreshAuditHistory();
  }, [refreshAuditHistory, showAuditLog]);

  const handleToggleActivityFeed = useCallback((): void => {
    if (displayMode.mode === 'activity-feed' && !showAuditLog) {
      displayModeRef.current = 'none';
      displayMode.clear();
      return;
    }
    setShowAuditLog(false);
    displayModeRef.current = 'activity-feed';
    displayMode.setContent({
      type: 'activity-feed',
      data: { entries: activityEntriesRef.current },
    });
  }, [displayMode.clear, displayMode.mode, displayMode.setContent, showAuditLog]); // eslint-disable-line react-hooks/exhaustive-deps -- setContent/clear are stable (useCallback)

  const handleFilesAttached = useCallback((paths: string[]): void => {
    const cleaned = paths.filter((p) => p.trim() !== '');
    if (cleaned.length === 0) {
      return;
    }
    const attachmentLine = `Attached files: ${cleaned.join(', ')}`;
    setInputValue((prev) => (prev.trim() === '' ? attachmentLine : `${prev}\n${attachmentLine}`));
    setCaption(
      cleaned.length === 1
        ? 'Attached 1 file. Ready to send when you are.'
        : `Attached ${String(cleaned.length)} files. Ready to send when you are.`,
    );
    setIsCaptionVisible(true);
  }, []);

  const handleUnsupportedFiles = useCallback((fileNames: string[]): void => {
    setCaption(
      `Some files aren't supported yet (${fileNames.join(', ')}). Try PDF, TXT, MD, DOCX, CSV, or JSON.`,
    );
    setIsCaptionVisible(true);
  }, []);

  async function handleAttachFile(): Promise<void> {
    if (typeof window.electronAPI.openFileUploadDialog !== 'function') {
      return;
    }
    try {
      const paths = await window.electronAPI.openFileUploadDialog();
      if (paths.length > 0) {
        handleFilesAttached(paths);
      }
    } catch {
      setCaption("I couldn't open the file picker. Please try again.");
      setIsCaptionVisible(true);
    }
  }

  function handleTrustDecision(decision: WorkspaceTrustDecision): void {
    const previousAssessment = trustAssessment;
    const currentWorkspace = workspacePath ?? trustAssessment?.workspacePath ?? '';
    if (currentWorkspace === '' || typeof window.electronAPI.setWorkspaceTrust !== 'function') {
      setTrustAssessment(null);
      return;
    }
    void window.electronAPI
      .setWorkspaceTrust(currentWorkspace, decision, sessionId, previousAssessment?.snapshotSha256)
      .then((updated) => {
        if (decision === 'trust' && updated.requiresPrompt) {
          setTrustAssessment(updated);
          setCaption(
            previousAssessment !== null &&
              updated.snapshotSha256 !== previousAssessment.snapshotSha256
              ? "This folder's AI instruction files changed before confirmation. Please review the updated list or choose Ignore."
              : "This folder couldn't be trusted because some files couldn't be inspected completely. Choose Ignore to continue safely.",
          );
          setIsCaptionVisible(true);
          return;
        }
        setTrustAssessment(null);
      })
      .catch(() => {
        setTrustAssessment(previousAssessment);
        setCaption("I couldn't save your folder preference right now.");
        setIsCaptionVisible(true);
      });
  }

  /** Handle confirmation for destructive actions (ConfirmPlan) — resolves the matching SDK permission */
  function handleConfirmApprove(requestId: string): void {
    window.electronAPI.respondToConfirmation(true, requestId);
    if (pendingConfirmRef.current?.requestId !== requestId) return;
    pendingNativePlanRef.current = false;
    pendingConfirmRef.current = null;
    setPendingConfirm(null);
    turnActiveRef.current = true;
    setAvatarState('thinking');
    setCaption(null);
    setIsCaptionVisible(false);
  }
  function handleConfirmModify(requestId: string): void {
    window.electronAPI.respondToConfirmation(false, requestId);
    if (pendingConfirmRef.current?.requestId !== requestId) return;
    pendingNativePlanRef.current = false;
    pendingConfirmRef.current = null;
    setPendingConfirm(null);
    setCaption('What would you like to change?');
    setIsCaptionVisible(true);
  }
  function handleConfirmCancel(requestId: string): void {
    window.electronAPI.respondToConfirmation(false, requestId);
    if (pendingConfirmRef.current?.requestId !== requestId) return;
    pendingNativePlanRef.current = false;
    pendingConfirmRef.current = null;
    setPendingConfirm(null);
    window.electronAPI.cancelAgent();
    setCaption('Action cancelled.');
    setIsCaptionVisible(true);
  }

  /** Handle recovery action from ErrorRecovery panel */
  function handleRecoveryAction(action: string): void {
    setActiveError(null);
    if (action === 'retry') {
      const lastMsg = lastMessageRef.current;
      if (lastMsg !== null) {
        handleSendInternal(lastMsg);
      } else {
        setCaption('Type your message to try again.');
        setIsCaptionVisible(true);
      }
    } else if (action === 'setup-key') {
      onSetupKey?.();
    }
  }

  /** Handle menu item selection — record preference choice and send the chosen label to the agent */
  function handleMenuSelect(label: string): void {
    setSpokenQuestionAnswer(null);
    setActiveQuestionSet(null);
    if (
      workspacePath !== undefined &&
      workspacePath !== '' &&
      typeof window.electronAPI.recordPreferenceChoice === 'function'
    ) {
      void window.electronAPI
        .recordPreferenceChoice({
          sessionId,
          agentType,
          workspacePath,
          key: 'menu-choice',
          value: label,
        })
        .then((result) => {
          if (result.established !== null) {
            const established = result.established;
            setPreferredTitles((prev) =>
              prev.size === 1 && prev.has(established) ? prev : new Set([established]),
            );
          }
        })
        .catch(() => {
          // Preference recording failure must not block menu selection
        });
    }
    handleSendInternal(label);
  }

  function handleRestartToUpdate(): void {
    const install = window.electronAPI.installUpdate;
    if (typeof install !== 'function') {
      return;
    }
    void install().catch(() => {
      setCaption("I couldn't restart to install the update right now.");
      setIsCaptionVisible(true);
    });
  }

  const handleOpenWriteback = useCallback(
    (markdown: string): void => {
      if (typeof window.electronAPI.detectWritebackOrigin !== 'function') {
        setWritebackState({
          content: markdown,
          defaultOrigin: 'local-files',
          isSubmitting: false,
          errorMessage: null,
        });
        return;
      }
      void window.electronAPI
        .detectWritebackOrigin(sessionId)
        .then((origin) => {
          setWritebackState({
            content: markdown,
            defaultOrigin: origin,
            isSubmitting: false,
            errorMessage: null,
          });
        })
        .catch(() => {
          setWritebackState({
            content: markdown,
            defaultOrigin: 'local-files',
            isSubmitting: false,
            errorMessage: null,
          });
        });
    },
    [sessionId],
  );

  const handleExecuteWriteback = useCallback(
    async (target: WritebackTarget): Promise<void> => {
      const current = writebackState;
      if (current === null || current.isSubmitting) {
        return;
      }
      if (typeof window.electronAPI.executeWriteback !== 'function') {
        setWritebackState((prev) =>
          prev === null
            ? null
            : {
                ...prev,
                isSubmitting: false,
                errorMessage: 'Saving output is unavailable right now.',
              },
        );
        return;
      }
      setWritebackState((prev) =>
        prev === null ? null : { ...prev, isSubmitting: true, errorMessage: null },
      );
      try {
        const result = await window.electronAPI.executeWriteback(
          target,
          current.content,
          sessionId,
        );
        if (result.success) {
          setWritebackState(null);
          setWritebackConfirmation(result);
          setCaption('Output sent — see confirmation in the panel.');
          setIsCaptionVisible(true);
        } else {
          setWritebackState((prev) =>
            prev === null ? null : { ...prev, isSubmitting: false, errorMessage: result.summary },
          );
        }
      } catch {
        setWritebackState((prev) =>
          prev === null
            ? null
            : {
                ...prev,
                isSubmitting: false,
                errorMessage: "I couldn't save or send that output right now. Please try again.",
              },
        );
      }
    },
    [sessionId, writebackState],
  );

  function handleMicClick(): void {
    if (!sttSupported) {
      setCaption('Speech recognition is not available. Check logs for details.');
      setIsCaptionVisible(true);
      return;
    }

    const stt = sttRef.current;
    if (stt === null) return;

    if (stt.isListening || liveMode) {
      clearRestartListeningTimer();
      stt.stop();
      liveModeRef.current = false;
      setLiveMode(false);
      setAvatarState('ready');
      setCaption(null);
      setIsCaptionVisible(false);
      return;
    }

    liveModeRef.current = true;
    setLiveMode(true);
    startListening();
  }

  const hasDecision = pendingConfirm !== null || activeError !== null;
  const hasOutput =
    activeQuestionSet !== null ||
    displayMode.mode !== 'none' ||
    activeDocument !== null ||
    showAuditLog ||
    writebackConfirmation !== null;
  const targetLayoutMode: LayoutMode =
    hasDecision && hasOutput
      ? 'output-review'
      : hasDecision
        ? 'decision-point'
        : hasOutput
          ? 'output-only'
          : 'conversation';

  useEffect(() => {
    if (layoutMode === targetLayoutMode) {
      return;
    }
    if (targetLayoutMode === 'output-review') {
      showBoth();
    } else if (targetLayoutMode === 'decision-point') {
      showDecision();
    } else if (targetLayoutMode === 'output-only') {
      showOutput();
    } else {
      resetLayout();
    }
  }, [layoutMode, resetLayout, showBoth, showDecision, showOutput, targetLayoutMode]);

  const isTalkingOrThinking =
    avatarState === 'speaking' || avatarState === 'thinking' || avatarState === 'deep-thinking';
  const isActivityOpen = displayMode.mode === 'activity-feed' && !showAuditLog;

  const leftPanel = hasDecision ? (
    <div className="flex h-full flex-col gap-4 overflow-y-auto border-r border-stage-bg bg-surface-muted p-4">
      {pendingConfirm !== null && (
        <ConfirmPlan
          key={pendingConfirm.requestId}
          actionDescription={pendingConfirm.description}
          onApprove={() => {
            handleConfirmApprove(pendingConfirm.requestId);
          }}
          onModify={() => {
            handleConfirmModify(pendingConfirm.requestId);
          }}
          onCancel={() => {
            handleConfirmCancel(pendingConfirm.requestId);
          }}
        />
      )}
      {activeError !== null && (
        <ErrorRecovery
          userMessage={activeError.userMessage}
          recoveryOptions={activeError.recoveryOptions}
          onSelect={handleRecoveryAction}
        />
      )}
    </div>
  ) : null;

  const centerStage = (
    <div className="flex flex-1 flex-col items-center justify-between">
      <div className="flex w-full items-center justify-end gap-2 px-4 pt-3">
        {onReplayTutorial !== undefined && (
          <button
            type="button"
            onClick={handleReplayTutorialClick}
            aria-label="Replay tutorial"
            className="min-h-8 min-w-8 rounded-lg border border-text-muted-on-dark/40 bg-surface-muted px-3 py-1.5 text-caption font-medium text-text-on-dark transition-colors hover:border-primary"
          >
            Replay tutorial
          </button>
        )}
        {telemetryEvents !== undefined && (
          <button
            type="button"
            onClick={() => {
              setShowOnboardingMetrics((prev) => !prev);
            }}
            aria-label="Onboarding metrics"
            aria-pressed={showOnboardingMetrics}
            className={`min-h-8 min-w-8 rounded-lg border px-3 py-1.5 text-caption font-medium transition-colors ${
              showOnboardingMetrics
                ? 'border-primary bg-primary text-white'
                : 'border-text-muted-on-dark/40 bg-surface-muted text-text-on-dark hover:border-primary'
            }`}
          >
            Onboarding metrics
          </button>
        )}
        <button
          type="button"
          onClick={handleToggleAuditLog}
          aria-label="Action History"
          aria-pressed={showAuditLog}
          className={`min-h-8 min-w-8 rounded-lg border px-3 py-1.5 text-caption font-medium transition-colors ${
            showAuditLog
              ? 'border-primary bg-primary text-white'
              : 'border-text-muted-on-dark/40 bg-surface-muted text-text-on-dark hover:border-primary'
          }`}
        >
          Action History
        </button>
        <button
          type="button"
          onClick={handleToggleActivityFeed}
          aria-label="Activity"
          aria-pressed={isActivityOpen}
          className={`min-h-8 min-w-8 rounded-lg border px-3 py-1.5 text-caption font-medium transition-colors ${
            isActivityOpen
              ? 'border-primary bg-primary text-white'
              : 'border-text-muted-on-dark/40 bg-surface-muted text-text-on-dark hover:border-primary'
          }`}
        >
          Activity
        </button>
      </div>

      {updateStatus?.state === 'downloaded' && (
        <div
          role="status"
          className="mx-4 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/60 bg-surface-muted px-3 py-2 text-small text-text-on-dark"
        >
          <span>
            {updateStatus.releaseVersion !== undefined && updateStatus.releaseVersion !== ''
              ? `Update ${updateStatus.releaseVersion} is ready to install.`
              : 'An update is ready to install.'}
          </span>
          <button
            type="button"
            onClick={handleRestartToUpdate}
            className="min-h-8 min-w-8 rounded-lg bg-primary px-3 py-1 text-caption font-semibold text-white transition-colors hover:bg-primary-dark"
          >
            Restart to update
          </button>
        </div>
      )}

      <div className="flex flex-1 flex-col items-center justify-center gap-4">
        <AvatarCanvas state={avatarState} riveAssetPath={riveAssetPath} accentColor={accentColor} />
        <StatusIndicator state={avatarState} />
        <CaptionBar text={caption} visible={isCaptionVisible} />

        {/* FR37 — Stop talking button (visible when avatar is speaking or thinking) */}
        {isTalkingOrThinking && (
          <button
            type="button"
            onClick={handleStopTalking}
            aria-label="Stop talking"
            className="rounded-lg border border-danger bg-danger/20 px-4 py-2 text-small font-medium text-danger transition-colors hover:bg-danger/40"
          >
            ⏹ Stop
          </button>
        )}

        {!sttSupported && (
          <p className="text-small text-danger">
            Speech recognition unavailable — check DevTools console for details
          </p>
        )}

        {/* Network status warning */}
        {!isOnline && (
          <p className="text-small text-danger" role="alert">
            Connection lost — waiting for network...
          </p>
        )}

        {authNotice !== null && (
          <p
            className="rounded-lg border border-semantic-warning/40 bg-semantic-warning/10 px-3 py-1.5 text-small text-semantic-warning"
            role="status"
            aria-label="Authentication notice"
          >
            {authNotice}
          </p>
        )}

        {trustAssessFailed && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg border border-semantic-warning/40 bg-semantic-warning/10 px-3 py-1.5 text-small text-semantic-warning"
          >
            <span>Folder settings could not be checked — folder instructions stay disabled.</span>
            <button
              type="button"
              onClick={() => {
                setTrustAssessRetrySeq((prev) => prev + 1);
              }}
              className="rounded border border-semantic-warning/60 px-2 py-0.5 text-caption font-medium hover:bg-semantic-warning/20"
            >
              Retry folder check
            </button>
          </div>
        )}

        {liveMode && avatarState !== 'speaking' && avatarState !== 'thinking' && (
          <p className="animate-pulse text-caption text-primary">
            Live mode — speak naturally, click mic to stop
          </p>
        )}
      </div>

      {/* Bottom: suggestion chips + attach button + text input + mic */}
      <div className="w-full max-w-2xl pb-6">
        {/* A quick reply sends immediately and would discard answers typed into an open form */}
        {suggestions.length > 0 &&
          (activeQuestionSet === null || activeQuestionSet.kind === 'menu') && (
            <div className="px-4 pb-2">
              <SuggestionChips
                suggestions={suggestions}
                selected={[]}
                onToggle={(chip) => {
                  handleSendInternal(chip);
                }}
              />
            </div>
          )}
        <div className="flex items-end gap-1">
          <button
            type="button"
            onClick={() => {
              void handleAttachFile();
            }}
            aria-label="Attach file"
            title="Attach file"
            className="mb-4 ml-4 flex h-10 min-h-8 w-10 min-w-8 shrink-0 items-center justify-center rounded-lg border border-text-muted-on-dark bg-surface-muted text-text-on-dark transition-colors hover:border-primary hover:text-primary"
          >
            📎
          </button>
          <div className="min-w-0 flex-1">
            <TextInput
              avatarName={avatarName}
              onSend={handleSend}
              onMicClick={handleMicClick}
              isListening={avatarState === 'listening' || liveMode}
              value={inputValue}
              onValueChange={setInputValue}
            />
          </div>
        </div>
      </div>
    </div>
  );

  const hasContentOutput =
    activeQuestionSet !== null || displayMode.mode !== 'none' || activeDocument !== null;

  const rightPanel = hasOutput ? (
    <div className="flex h-full w-full flex-col overflow-hidden border-l border-stage-bg bg-surface-muted">
      {showAuditLog && (
        <div className="h-full w-full overflow-y-auto">
          <AuditLog
            entries={auditEntries}
            onClose={() => {
              setShowAuditLog(false);
            }}
            onRefresh={refreshAuditHistory}
          />
        </div>
      )}
      {hasContentOutput && (
        <div className={showAuditLog ? 'hidden' : 'flex h-full w-full flex-col overflow-hidden'}>
          {writebackConfirmation !== null && (
            <section
              role="status"
              aria-label="Writeback confirmation"
              className="m-3 flex flex-col gap-2 rounded-xl border border-primary/60 bg-stage-bg p-3 text-small text-text-on-dark"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="font-medium text-text-on-dark">{writebackConfirmation.summary}</p>
                <button
                  type="button"
                  aria-label="Dismiss confirmation"
                  onClick={() => {
                    setWritebackConfirmation(null);
                  }}
                  className="min-h-8 min-w-8 shrink-0 rounded-md px-2 text-text-muted-on-dark hover:text-text-on-dark"
                >
                  ✕
                </button>
              </div>
              {writebackConfirmation.location !== '' &&
                (writebackConfirmation.location.startsWith('https://') ? (
                  <a
                    href={writebackConfirmation.location}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="break-all text-caption text-primary underline hover:text-primary-dark"
                  >
                    {writebackConfirmation.location}
                  </a>
                ) : (
                  <p className="break-all text-caption text-text-muted-on-dark">
                    {writebackConfirmation.location}
                  </p>
                ))}
            </section>
          )}
          {/* FR57-59 — Question Card Stack or Menu Panel */}
          {activeQuestionSet !== null && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              {activeQuestionSet.kind === 'menu' ? (
                <ActionPanel
                  title={`${avatarName}'s Menu`}
                  aria-label="Agent menu options"
                  preferredTitles={preferredTitles}
                  cards={activeQuestionSet.questions.map((q): ActionCardData => {
                    // Extract description after em-dash to avoid repeating title
                    const dashIdx = q.body.indexOf('—');
                    const desc = dashIdx !== -1 ? q.body.slice(dashIdx + 1).trim() : '';
                    return {
                      label: String(q.index),
                      title: q.title,
                      description: desc,
                    };
                  })}
                  onSelect={(label) => {
                    const idx = Number(label) - 1;
                    const item = activeQuestionSet.questions[idx];
                    if (item !== undefined) {
                      handleMenuSelect(item.title);
                    }
                  }}
                />
              ) : (
                <QuestionCardStack
                  key={activeQuestionSet.questions.map((q) => q.title).join('|')}
                  questionSet={activeQuestionSet}
                  avatarName={avatarName}
                  onSubmit={handleQuestionSubmit}
                  onDismiss={handleQuestionDismiss}
                  spokenAnswer={spokenQuestionAnswer}
                  onActiveQuestionChange={(question) => {
                    speakActiveQuestion(question.body);
                  }}
                />
              )}
            </div>
          )}

          {/* OutputPanel for display modes (documents, task progress, plan preview, activity feed) */}
          {displayMode.mode !== 'none' && (
            <div className="min-h-0 flex-1 overflow-y-auto border-t border-stage-bg first:border-t-0">
              <OutputPanel
                mode={displayMode.mode}
                data={displayMode.data}
                onClose={() => {
                  pendingNativePlanRef.current = false;
                  displayModeRef.current = 'none';
                  displayMode.clear();
                }}
                onSendTo={handleOpenWriteback}
              />
            </div>
          )}

          {/* Document panel for long markdown content (legacy — before OutputPanel routing) */}
          {activeDocument !== null && displayMode.mode === 'none' && (
            <div className="min-h-0 flex-1 overflow-y-auto border-t border-stage-bg first:border-t-0">
              <DocumentView
                markdown={activeDocument}
                onDismiss={() => {
                  pendingNativePlanRef.current = false;
                  setActiveDocument(null);
                }}
                onSendTo={handleOpenWriteback}
              />
            </div>
          )}
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      <FileDropZone
        onFilesDropped={handleFilesAttached}
        onUnsupportedFiles={handleUnsupportedFiles}
      >
        <AppLayout
          mode={layoutMode}
          leftPanel={leftPanel}
          centerStage={centerStage}
          rightPanel={rightPanel}
        />
      </FileDropZone>
      {trustAssessment !== null && (
        <WorkspaceTrustDialog assessment={trustAssessment} onDecision={handleTrustDecision} />
      )}
      {writebackState !== null && (
        <WritebackModal
          content={writebackState.content}
          defaultOrigin={writebackState.defaultOrigin}
          workspacePath={workspacePath ?? ''}
          isSubmitting={writebackState.isSubmitting}
          errorMessage={writebackState.errorMessage}
          onConfirm={handleExecuteWriteback}
          onCancel={() => {
            setWritebackState((prev) => (prev?.isSubmitting === true ? prev : null));
          }}
        />
      )}
      {showOnboardingMetrics && telemetryEvents !== undefined && (
        <OnboardingFunnelReport
          events={telemetryEvents}
          onClose={() => {
            setShowOnboardingMetrics(false);
          }}
        />
      )}
    </>
  );
}
