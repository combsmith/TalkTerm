import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { getPersonaById } from '../../../shared/types/domain/avatar-persona';
import {
  buildTutorialSteps,
  createTutorialArtifact,
  type TutorialArtifact,
} from '../../../shared/types/domain/tutorial-steps';
import {
  emitTutorialEventNonBlocking,
  type OnboardingCohort,
  type TutorialTelemetryEvent,
  type TutorialTelemetryEventName,
} from '../../../shared/types/domain/tutorial-telemetry';
import { selectTutorialVariant } from '../../../shared/types/domain/tutorial-variants';
import type { AvatarAnimationState } from '../../hooks/useAvatarState';
import { useTutorialEngine } from '../../hooks/useTutorialEngine';
import { IpcSpeechStt } from '../../speech/ipc-speech-stt';
import { WebSpeechTts } from '../../speech/web-speech-tts';
import { AvatarCanvas } from '../avatar/AvatarCanvas';
import { CaptionBar } from '../avatar/CaptionBar';
import { TextInput } from '../avatar/TextInput';
import { OutputPanel } from '../display/OutputPanel';
import { AppLayout } from '../layout/AppLayout';
import type { ActionCardData } from '../overlay/ActionCard';
import { ActionPanel } from '../overlay/ActionPanel';

const DEFAULT_PERSONA = getPersonaById('mary');
const MIC_FALLBACK_CAPTION = 'No microphone needed — type your reply below to continue!';

export interface TutorialSessionViewProps {
  userName: string;
  userRole?: string | null;
  avatarName: string;
  riveAssetPath?: string;
  accentColor?: string;
  ttsVoiceName?: string;
  cohort?: OnboardingCohort;
  firstLaunchAt?: string;
  onComplete: (artifact: TutorialArtifact) => void;
  onSkip: () => void;
  onEmitTelemetry?: (event: TutorialTelemetryEvent) => void;
}

export function TutorialSessionView({
  userName,
  userRole,
  avatarName,
  riveAssetPath,
  accentColor = DEFAULT_PERSONA.accentColor,
  ttsVoiceName = DEFAULT_PERSONA.ttsVoiceName,
  cohort = 'guided-onboarding',
  firstLaunchAt,
  onComplete,
  onSkip,
  onEmitTelemetry,
}: TutorialSessionViewProps): ReactElement {
  const variant = useMemo(() => selectTutorialVariant(userRole), [userRole]);
  const steps = useMemo(() => buildTutorialSteps(variant), [variant]);
  const userId = userName.trim() !== '' ? userName.trim() : 'anonymous';
  const firstLaunchAtRef = useRef(firstLaunchAt ?? new Date().toISOString());
  const brainstormInputRef = useRef('');
  const currentStepIndexRef = useRef<number | null>(null);
  const latestArtifactRef = useRef<TutorialArtifact | null>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const previousStepIndexRef = useRef<number | null>(null);
  const sttRef = useRef<IpcSpeechStt | null>(null);
  const ttsRef = useRef<WebSpeechTts | null>(null);
  const voiceRef = useRef<string | undefined>(undefined);
  const onEmitTelemetryRef = useRef(onEmitTelemetry);
  onEmitTelemetryRef.current = onEmitTelemetry;

  const [avatarState, setAvatarState] = useState<AvatarAnimationState>('ready');
  const [caption, setCaption] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
  const [artifact, setArtifact] = useState<TutorialArtifact | null>(null);
  const [showArtifactPanel, setShowArtifactPanel] = useState(true);

  const emitLifecycleEvent = useCallback(
    (eventName: TutorialTelemetryEventName, stepIndex?: number): void => {
      const sink = onEmitTelemetryRef.current;
      if (sink === undefined) {
        return;
      }
      const event: TutorialTelemetryEvent = {
        eventName,
        userId,
        timestamp: new Date().toISOString(),
        firstLaunchAt: firstLaunchAtRef.current,
        cohort,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
      };
      emitTutorialEventNonBlocking(event, (evt) => {
        sink(evt);
      });
    },
    [cohort, userId],
  );

  // Initialize STT and TTS before useTutorialEngine so onSpeakPrompt can speak immediately on mount.
  useEffect(() => {
    const stt = new IpcSpeechStt();
    const tts = new WebSpeechTts();
    sttRef.current = stt;
    ttsRef.current = tts;

    return () => {
      stt.stop();
      tts.stop();
      setAvatarState('ready');
    };
  }, []);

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

  const handleSpeakPrompt = useCallback((prompt: string): void => {
    setCaption(prompt);
    const tts = ttsRef.current;
    if (tts === null) {
      return;
    }
    setAvatarState('speaking');
    tts.onEnd = (): void => {
      setAvatarState('ready');
    };
    tts.speak(prompt, voiceRef.current);
  }, []);

  const {
    state,
    currentStep,
    effectiveInteraction,
    submitInteraction,
    goBack,
    skip,
    setMicAvailable,
  } = useTutorialEngine({
    steps,
    autoStart: true,
    onStarted: () => {
      emitLifecycleEvent('tutorial_started');
    },
    onStepCompleted: (stepIndex) => {
      emitLifecycleEvent('step_completed', stepIndex);
      if (stepIndex === 2) {
        setShowArtifactPanel(true);
      }
      if (stepIndex === 3) {
        const created = createTutorialArtifact(variant, brainstormInputRef.current);
        latestArtifactRef.current = created;
        setArtifact(created);
        setShowArtifactPanel(true);
        emitLifecycleEvent('first_artifact_created');
      }
    },
    onSkipped: () => {
      sttRef.current?.stop();
      ttsRef.current?.stop();
      setIsListening(false);
      emitLifecycleEvent('tutorial_skipped');
      onSkip();
    },
    onCompleted: () => {
      sttRef.current?.stop();
      ttsRef.current?.stop();
      setIsListening(false);
      emitLifecycleEvent('tutorial_completed');
      const finalArtifact =
        latestArtifactRef.current ?? createTutorialArtifact(variant, brainstormInputRef.current);
      onComplete(finalArtifact);
    },
    onSpeakPrompt: handleSpeakPrompt,
  });

  currentStepIndexRef.current = currentStep?.index ?? null;

  useEffect(() => {
    sttRef.current?.stop();
    setIsListening(false);
    setAvatarState((prev) => (prev === 'listening' ? 'ready' : prev));
    setCaption((prev) => (prev === 'Listening...' ? null : prev));
  }, [state.currentStepIndex]);

  useEffect(() => {
    if (previousStepIndexRef.current === null) {
      previousStepIndexRef.current = state.currentStepIndex;
      return;
    }
    if (previousStepIndexRef.current !== state.currentStepIndex) {
      previousStepIndexRef.current = state.currentStepIndex;
      stepHeadingRef.current?.focus();
    }
  }, [state.currentStepIndex]);

  const handleMicUnavailable = useCallback((): void => {
    sttRef.current?.stop();
    setIsListening(false);
    setAvatarState('ready');
    setMicAvailable(false);
    setCaption(MIC_FALLBACK_CAPTION);
  }, [setMicAvailable]);

  const handleSend = useCallback(
    (text: string): void => {
      if (currentStep?.index === 3) {
        brainstormInputRef.current = text;
      }
      submitInteraction({ mode: 'text', value: text });
    },
    [currentStep?.index, submitInteraction],
  );

  const handleActionCardSelect = useCallback(
    (label: string): void => {
      submitInteraction({ mode: 'action-card', value: label });
    },
    [submitInteraction],
  );

  const handleContinueClick = useCallback((): void => {
    if (currentStep?.index === 0) {
      submitInteraction({ mode: 'text', value: 'ready' });
    } else if (currentStep?.index === 4) {
      submitInteraction({ mode: 'text', value: 'done' });
    }
  }, [currentStep?.index, submitInteraction]);

  const handleMicClick = useCallback((): void => {
    const stt = sttRef.current;
    if (stt === null) {
      handleMicUnavailable();
      return;
    }

    if (stt.isListening || isListening) {
      stt.stop();
      setIsListening(false);
      setAvatarState('ready');
      setCaption(null);
      return;
    }

    if (!state.micAvailable) {
      handleMicUnavailable();
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      typeof navigator.mediaDevices === 'undefined' ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      handleMicUnavailable();
      return;
    }

    ttsRef.current?.stop();

    stt.onResult = (result): void => {
      if (result.isFinal && result.transcript.trim() !== '') {
        const transcript = result.transcript.trim();
        stt.stop();
        setIsListening(false);
        setAvatarState('ready');
        setCaption(null);
        if (currentStepIndexRef.current === 3) {
          brainstormInputRef.current = transcript;
        }
        submitInteraction({ mode: 'voice', value: transcript });
      }
    };

    stt.onError = (): void => {
      handleMicUnavailable();
    };

    stt.onEnd = (): void => {
      setIsListening(false);
      setAvatarState('ready');
      setCaption((prev) => (prev === 'Listening...' ? null : prev));
    };

    stt.start();
    setIsListening(true);
    setAvatarState('listening');
    setCaption('Listening...');
  }, [handleMicUnavailable, isListening, state.micAvailable, submitInteraction]);

  const showActionCards =
    currentStep?.expectedInteraction === 'action-card' && currentStep.actionCards !== undefined;
  const showArtifactOutput = currentStep !== null && currentStep.index >= 3 && showArtifactPanel;
  const displayedArtifact = useMemo(
    () => artifact ?? createTutorialArtifact(variant),
    [artifact, variant],
  );
  const clusteredData = useMemo(
    () => ({
      clusters: [
        {
          category: displayedArtifact.title,
          ideas: displayedArtifact.items.map((title) => ({ title })),
        },
      ],
    }),
    [displayedArtifact],
  );

  const actionCards: ActionCardData[] = useMemo(
    () =>
      (currentStep?.actionCards ?? []).map((card) => ({
        label: card.label,
        title: card.title,
        description: card.description,
      })),
    [currentStep?.actionCards],
  );

  const stepNumber = currentStep !== null ? currentStep.index + 1 : steps.length;
  const totalSteps = steps.length;
  const showContinueButton = currentStep?.index === 0 || currentStep?.index === 4;
  const showVoiceFallbackButton =
    currentStep?.expectedInteraction === 'voice' && state.micAvailable;

  const rightPanel = showActionCards ? (
    <div className="h-full w-full overflow-y-auto border-l border-stage-bg bg-surface-muted">
      <ActionPanel
        title={currentStep.title}
        aria-label="Tutorial action cards"
        cards={actionCards}
        onSelect={handleActionCardSelect}
      />
    </div>
  ) : showArtifactOutput ? (
    <div className="h-full w-full overflow-y-auto border-l border-stage-bg bg-surface-muted">
      <OutputPanel
        mode="clustered-cards"
        data={clusteredData}
        onClose={() => {
          setShowArtifactPanel(false);
        }}
      />
    </div>
  ) : null;

  const layoutMode = rightPanel !== null ? 'output-only' : 'conversation';

  const centerStage = (
    <div className="flex flex-1 flex-col items-center justify-between">
      <div className="flex w-full items-center justify-between gap-3 px-4 pt-3">
        <div className="flex items-center gap-2">
          {state.currentStepIndex > 0 && (
            <button
              type="button"
              onClick={goBack}
              className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-surface-muted px-3 py-1.5 text-caption font-medium text-text-on-dark transition-colors hover:border-primary"
            >
              Back
            </button>
          )}
          <span
            role="status"
            aria-live="polite"
            className="text-caption font-medium text-text-muted-on-dark"
          >
            Step {String(stepNumber)} of {String(totalSteps)}
            {currentStep !== null ? ` · ${currentStep.title}` : ''}
          </span>
        </div>
        <button
          type="button"
          onClick={skip}
          className="min-h-8 rounded-lg border border-text-muted-on-dark/40 bg-surface-muted px-3 py-1.5 text-caption font-medium text-text-on-dark transition-colors hover:border-primary"
        >
          Skip tutorial
        </button>
      </div>

      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4">
        <h1
          ref={stepHeadingRef}
          tabIndex={-1}
          className="text-title font-semibold text-text-on-dark outline-none"
        >
          {currentStep !== null ? currentStep.title : 'Tutorial complete'}
        </h1>
        <AvatarCanvas
          state={avatarState}
          accentColor={accentColor}
          {...(riveAssetPath !== undefined ? { riveAssetPath } : {})}
        />
        <div aria-live="polite" aria-atomic="true">
          <CaptionBar text={caption ?? currentStep?.avatarPrompt ?? null} visible={true} />
        </div>

        {showContinueButton && (
          <button
            type="button"
            onClick={handleContinueClick}
            className="rounded-lg bg-primary px-6 py-2.5 text-body font-semibold text-white transition-colors hover:bg-primary-dark"
          >
            Continue
          </button>
        )}

        {showVoiceFallbackButton && (
          <button
            type="button"
            onClick={handleMicUnavailable}
            className="rounded-lg border border-text-muted-on-dark/40 px-4 py-1.5 text-caption text-text-muted-on-dark transition-colors hover:border-primary hover:text-text-on-dark"
          >
            No mic? Type instead
          </button>
        )}

        {effectiveInteraction === 'text' && currentStep?.expectedInteraction === 'voice' && (
          <p className="text-caption text-primary">Type your reply below instead of speaking.</p>
        )}
      </div>

      <div className="w-full max-w-2xl pb-6">
        <TextInput
          avatarName={avatarName}
          onSend={handleSend}
          onMicClick={handleMicClick}
          isListening={isListening}
        />
      </div>
    </div>
  );

  return (
    <AppLayout
      mode={layoutMode}
      leftPanel={null}
      centerStage={centerStage}
      rightPanel={rightPanel}
    />
  );
}
