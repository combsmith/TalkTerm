import riveWasmUrl from '@rive-app/canvas/rive.wasm?url';
import * as riveReactCanvas from '@rive-app/react-canvas';
import {
  Component,
  useCallback,
  useEffect,
  useId,
  useState,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { AvatarAnimationState } from '../../hooks/useAvatarState';

const DEFAULT_ACCENT_COLOR = '#EB8C00';
const DEFAULT_STATE_MACHINE_NAME = 'State Machine 1';
const DEEP_THINKING_COLOR = '#6366F1';
const DEEP_THINKING_HIGHLIGHT = '#818CF8';
const ERROR_COLOR = '#E0301E';
const ERROR_AMBER = '#F59E0B';

let isRiveWasmConfigured = false;

interface RuntimeLoaderLike {
  setWasmUrl?: (url: string) => void;
}

function getRuntimeLoader(mod: Readonly<Record<string, unknown>>): RuntimeLoaderLike | undefined {
  if (!('RuntimeLoader' in mod)) {
    return undefined;
  }
  return mod['RuntimeLoader'] as RuntimeLoaderLike | undefined;
}

function configureLocalRiveWasm(): void {
  if (isRiveWasmConfigured) {
    return;
  }
  isRiveWasmConfigured = true;
  getRuntimeLoader(riveReactCanvas)?.setWasmUrl?.(riveWasmUrl);
}

interface AvatarCanvasProps {
  state: AvatarAnimationState;
  riveAssetPath?: string;
  accentColor?: string;
  stateMachineName?: string;
}

interface RiveAvatarPlayerProps {
  state: AvatarAnimationState;
  riveAssetPath: string;
  stateMachineName: string;
  onLoadError: (assetPath: string) => void;
}

interface RiveErrorBoundaryProps {
  riveAssetPath: string;
  fallback: ReactNode;
  children: ReactNode;
}

interface RiveErrorBoundaryState {
  hasError: boolean;
}

class RiveErrorBoundary extends Component<RiveErrorBoundaryProps, RiveErrorBoundaryState> {
  override state: RiveErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RiveErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, _errorInfo: ErrorInfo): void {
    console.warn(`Failed to render Rive avatar asset "${this.props.riveAssetPath}"`, error);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

function RiveAvatarPlayer({
  state,
  riveAssetPath,
  stateMachineName,
  onLoadError,
}: RiveAvatarPlayerProps): ReactElement {
  const handleLoadError = useCallback(
    (event: unknown): void => {
      console.warn(`Failed to load Rive avatar asset "${riveAssetPath}"`, event);
      onLoadError(riveAssetPath);
    },
    [riveAssetPath, onLoadError],
  );

  configureLocalRiveWasm();

  const { rive, RiveComponent } = riveReactCanvas.useRive({
    src: riveAssetPath,
    stateMachine: stateMachineName,
    autoplay: true,
    onLoadError: handleLoadError,
  });

  /* eslint-disable @typescript-eslint/no-deprecated -- useStateMachineInput binds the camelCase Rive state machine inputs specified for MVP avatars */
  const isListeningInput = riveReactCanvas.useStateMachineInput(
    rive,
    stateMachineName,
    'isListening',
  );
  const isThinkingInput = riveReactCanvas.useStateMachineInput(
    rive,
    stateMachineName,
    'isThinking',
  );
  const isDeepThinkingInput = riveReactCanvas.useStateMachineInput(
    rive,
    stateMachineName,
    'isDeepThinking',
  );
  const isSpeakingInput = riveReactCanvas.useStateMachineInput(
    rive,
    stateMachineName,
    'isSpeaking',
  );
  const hasErrorInput = riveReactCanvas.useStateMachineInput(rive, stateMachineName, 'hasError');
  /* eslint-enable @typescript-eslint/no-deprecated */

  useEffect(() => {
    if (isListeningInput !== null) {
      isListeningInput.value = state === 'listening';
    }
    if (isThinkingInput !== null) {
      isThinkingInput.value = state === 'thinking';
    }
    if (isDeepThinkingInput !== null) {
      isDeepThinkingInput.value = state === 'deep-thinking';
    }
    if (isSpeakingInput !== null) {
      isSpeakingInput.value = state === 'speaking';
    }
    if (hasErrorInput !== null) {
      hasErrorInput.value = state === 'error';
    }
  }, [
    state,
    isListeningInput,
    isThinkingInput,
    isDeepThinkingInput,
    isSpeakingInput,
    hasErrorInput,
  ]);

  return (
    <RiveComponent
      data-testid="avatar-canvas"
      className="h-[300px] w-[300px]"
      aria-label={`Avatar is ${state}`}
    />
  );
}

function getRingColor(state: AvatarAnimationState, accentColor: string): string {
  if (state === 'deep-thinking') {
    return DEEP_THINKING_COLOR;
  }
  if (state === 'error') {
    return ERROR_COLOR;
  }
  return accentColor;
}

interface StateEffectsProps {
  state: AvatarAnimationState;
  ringColor: string;
}

function StateOuterEffects({ state, ringColor }: StateEffectsProps): ReactElement {
  switch (state) {
    case 'ready':
      return (
        <g data-testid="avatar-state-ready">
          <circle
            cx="120"
            cy="120"
            r="92"
            fill="none"
            stroke={ringColor}
            strokeWidth="2"
            strokeOpacity="0.4"
          >
            <animate attributeName="r" values="88;94;88" dur="4s" repeatCount="indefinite" />
            <animate
              attributeName="stroke-opacity"
              values="0.25;0.55;0.25"
              dur="4s"
              repeatCount="indefinite"
            />
          </circle>
        </g>
      );
    case 'listening':
      return (
        <g data-testid="avatar-state-listening">
          <circle cx="120" cy="120" r="88" fill="none" stroke={ringColor} strokeWidth="2.5">
            <animate attributeName="r" values="82;108" dur="1.8s" repeatCount="indefinite" />
            <animate
              attributeName="stroke-opacity"
              values="0.75;0"
              dur="1.8s"
              repeatCount="indefinite"
            />
          </circle>
          <circle cx="120" cy="120" r="88" fill="none" stroke={ringColor} strokeWidth="2">
            <animate
              attributeName="r"
              values="82;108"
              dur="1.8s"
              begin="0.9s"
              repeatCount="indefinite"
            />
            <animate
              attributeName="stroke-opacity"
              values="0.65;0"
              dur="1.8s"
              begin="0.9s"
              repeatCount="indefinite"
            />
          </circle>
          <path
            d="M 38 106 Q 28 120 38 134"
            fill="none"
            stroke={ringColor}
            strokeWidth="3"
            strokeLinecap="round"
            strokeOpacity="0.8"
          />
          <path
            d="M 202 106 Q 212 120 202 134"
            fill="none"
            stroke={ringColor}
            strokeWidth="3"
            strokeLinecap="round"
            strokeOpacity="0.8"
          />
        </g>
      );
    case 'thinking':
      return (
        <g data-testid="avatar-state-thinking">
          <circle
            cx="120"
            cy="120"
            r="90"
            fill="none"
            stroke={ringColor}
            strokeWidth="2"
            strokeDasharray="10 10"
            strokeOpacity="0.55"
          >
            <animateTransform
              attributeName="transform"
              type="rotate"
              from="0 120 120"
              to="360 120 120"
              dur="10s"
              repeatCount="indefinite"
            />
          </circle>
          <g>
            <animateTransform
              attributeName="transform"
              type="rotate"
              from="0 120 120"
              to="360 120 120"
              dur="4s"
              repeatCount="indefinite"
            />
            <circle cx="120" cy="24" r="6" fill={ringColor} opacity="0.95" />
            <circle cx="138" cy="29" r="4.5" fill={ringColor} opacity="0.7" />
            <circle cx="152" cy="39" r="3" fill={ringColor} opacity="0.45" />
          </g>
        </g>
      );
    case 'deep-thinking':
      return (
        <g data-testid="avatar-state-deep-thinking">
          <circle
            cx="120"
            cy="120"
            r="96"
            fill="none"
            stroke={DEEP_THINKING_COLOR}
            strokeWidth="3"
            strokeOpacity="0.65"
          >
            <animate
              attributeName="stroke-opacity"
              values="0.35;0.9;0.35"
              dur="2.4s"
              repeatCount="indefinite"
            />
            <animate attributeName="r" values="92;99;92" dur="2.4s" repeatCount="indefinite" />
          </circle>
          <line
            x1="84"
            y1="40"
            x2="120"
            y2="24"
            stroke={DEEP_THINKING_HIGHLIGHT}
            strokeWidth="1.5"
            strokeOpacity="0.75"
          />
          <line
            x1="120"
            y1="24"
            x2="156"
            y2="40"
            stroke={DEEP_THINKING_HIGHLIGHT}
            strokeWidth="1.5"
            strokeOpacity="0.75"
          />
          <circle cx="84" cy="40" r="4.5" fill={DEEP_THINKING_HIGHLIGHT}>
            <animate attributeName="r" values="3.5;5.5;3.5" dur="1.8s" repeatCount="indefinite" />
          </circle>
          <circle cx="120" cy="24" r="5.5" fill="#A5B4FC">
            <animate
              attributeName="r"
              values="4;6.5;4"
              dur="1.8s"
              begin="0.4s"
              repeatCount="indefinite"
            />
          </circle>
          <circle cx="156" cy="40" r="4.5" fill={DEEP_THINKING_HIGHLIGHT}>
            <animate
              attributeName="r"
              values="3.5;5.5;3.5"
              dur="1.8s"
              begin="0.8s"
              repeatCount="indefinite"
            />
          </circle>
        </g>
      );
    case 'speaking':
      return (
        <g data-testid="avatar-state-speaking">
          <circle
            cx="120"
            cy="120"
            r="92"
            fill="none"
            stroke={ringColor}
            strokeWidth="3"
            strokeOpacity="0.75"
          >
            <animate attributeName="r" values="88;97;88" dur="0.9s" repeatCount="indefinite" />
            <animate
              attributeName="stroke-opacity"
              values="0.85;0.35;0.85"
              dur="0.9s"
              repeatCount="indefinite"
            />
          </circle>
          <circle
            cx="120"
            cy="120"
            r="102"
            fill="none"
            stroke={ringColor}
            strokeWidth="1.5"
            strokeOpacity="0.35"
          >
            <animate attributeName="r" values="96;106;96" dur="1.2s" repeatCount="indefinite" />
          </circle>
        </g>
      );
    case 'error':
      return (
        <g data-testid="avatar-state-error">
          <circle
            cx="120"
            cy="120"
            r="92"
            fill="none"
            stroke={ERROR_AMBER}
            strokeWidth="2.5"
            strokeDasharray="6 6"
            strokeOpacity="0.75"
          />
          <circle cx="182" cy="58" r="17" fill={ERROR_COLOR} stroke="#1A1A1A" strokeWidth="3" />
          <line
            x1="182"
            y1="49"
            x2="182"
            y2="59"
            stroke="#FFFFFF"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <circle cx="182" cy="65.5" r="2" fill="#FFFFFF" />
        </g>
      );
  }
}

interface FacialFeatureProps {
  state: AvatarAnimationState;
  ringColor: string;
}

function AvatarEyes({ state, ringColor }: FacialFeatureProps): ReactElement {
  const pupilOffsetX = state === 'thinking' ? 3 : 0;
  const pupilOffsetY = state === 'thinking' ? -3 : 0;
  const eyeColor = state === 'deep-thinking' ? '#312E81' : '#1F2937';
  const pupilRadius = state === 'listening' ? 6.5 : 5.5;

  return (
    <g>
      {state === 'thinking' && (
        <>
          <path
            d="M 88 94 Q 98 88 107 93"
            fill="none"
            stroke="#374151"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <path
            d="M 133 95 Q 143 92 152 95"
            fill="none"
            stroke="#374151"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </>
      )}
      {state === 'error' && (
        <>
          <path
            d="M 88 97 Q 97 93 107 92"
            fill="none"
            stroke="#4B5563"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <path
            d="M 133 92 Q 143 93 152 97"
            fill="none"
            stroke="#4B5563"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </>
      )}
      {state === 'deep-thinking' && (
        <>
          <path
            d="M 88 95 Q 98 92 107 96"
            fill="none"
            stroke={DEEP_THINKING_COLOR}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <path
            d="M 133 96 Q 142 92 152 95"
            fill="none"
            stroke={DEEP_THINKING_COLOR}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </>
      )}
      <ellipse
        cx={98 + pupilOffsetX}
        cy={110 + pupilOffsetY}
        rx={pupilRadius}
        ry={pupilRadius}
        fill={eyeColor}
      >
        {state === 'ready' && (
          <animate
            attributeName="ry"
            values="5.5;5.5;0.8;5.5"
            keyTimes="0;0.92;0.96;1"
            dur="4.5s"
            repeatCount="indefinite"
          />
        )}
      </ellipse>
      <ellipse
        cx={142 + pupilOffsetX}
        cy={110 + pupilOffsetY}
        rx={pupilRadius}
        ry={pupilRadius}
        fill={eyeColor}
      >
        {state === 'ready' && (
          <animate
            attributeName="ry"
            values="5.5;5.5;0.8;5.5"
            keyTimes="0;0.92;0.96;1"
            dur="4.5s"
            repeatCount="indefinite"
          />
        )}
      </ellipse>
      <circle cx={100 + pupilOffsetX} cy={108 + pupilOffsetY} r="2" fill="#FFFFFF" />
      <circle cx={144 + pupilOffsetX} cy={108 + pupilOffsetY} r="2" fill="#FFFFFF" />
      {state === 'speaking' && (
        <>
          <circle cx="84" cy="126" r="6" fill={ringColor} fillOpacity="0.22" />
          <circle cx="156" cy="126" r="6" fill={ringColor} fillOpacity="0.22" />
        </>
      )}
    </g>
  );
}

function AvatarMouth({ state, ringColor }: FacialFeatureProps): ReactElement {
  switch (state) {
    case 'speaking':
      return (
        <g data-testid="avatar-speech-waveform">
          <rect
            x="96"
            y="132"
            width="48"
            height="22"
            rx="11"
            fill="#1F2937"
            fillOpacity="0.1"
            stroke={ringColor}
            strokeWidth="1.5"
          />
          <rect x="104" y="139" width="4" height="8" rx="2" fill={ringColor}>
            <animate attributeName="height" values="6;14;6" dur="0.65s" repeatCount="indefinite" />
            <animate attributeName="y" values="140;136;140" dur="0.65s" repeatCount="indefinite" />
          </rect>
          <rect x="111" y="136" width="4" height="14" rx="2" fill={ringColor}>
            <animate attributeName="height" values="14;6;14" dur="0.55s" repeatCount="indefinite" />
            <animate attributeName="y" values="136;140;136" dur="0.55s" repeatCount="indefinite" />
          </rect>
          <rect x="118" y="135" width="4" height="16" rx="2" fill={ringColor}>
            <animate attributeName="height" values="8;16;8" dur="0.5s" repeatCount="indefinite" />
            <animate attributeName="y" values="139;135;139" dur="0.5s" repeatCount="indefinite" />
          </rect>
          <rect x="125" y="136" width="4" height="14" rx="2" fill={ringColor}>
            <animate attributeName="height" values="13;5;13" dur="0.6s" repeatCount="indefinite" />
            <animate
              attributeName="y"
              values="136.5;140.5;136.5"
              dur="0.6s"
              repeatCount="indefinite"
            />
          </rect>
          <rect x="132" y="139" width="4" height="8" rx="2" fill={ringColor}>
            <animate attributeName="height" values="5;12;5" dur="0.7s" repeatCount="indefinite" />
            <animate
              attributeName="y"
              values="140.5;137;140.5"
              dur="0.7s"
              repeatCount="indefinite"
            />
          </rect>
        </g>
      );
    case 'listening':
      return (
        <ellipse cx="120" cy="141" rx="8" ry="5" fill="none" stroke="#374151" strokeWidth="3" />
      );
    case 'thinking':
      return (
        <path
          d="M 108 142 Q 120 140 132 138"
          fill="none"
          stroke="#374151"
          strokeWidth="3"
          strokeLinecap="round"
        />
      );
    case 'deep-thinking':
      return (
        <path
          d="M 108 141 Q 120 143 132 141"
          fill="none"
          stroke="#312E81"
          strokeWidth="2.8"
          strokeLinecap="round"
        />
      );
    case 'error':
      return (
        <path
          d="M 106 146 Q 120 138 134 146"
          fill="none"
          stroke="#4B5563"
          strokeWidth="3"
          strokeLinecap="round"
        />
      );
    case 'ready':
      return (
        <path
          d="M 104 136 Q 120 151 136 136"
          fill="none"
          stroke="#1F2937"
          strokeWidth="3.2"
          strokeLinecap="round"
        />
      );
  }
}

interface SvgAvatarFallbackProps {
  state: AvatarAnimationState;
  accentColor: string;
}

function SvgAvatarFallback({ state, accentColor }: SvgAvatarFallbackProps): ReactElement {
  const uniqueId = useId();
  const glowId = `avatar-glow-${uniqueId}`;
  const faceId = `avatar-face-${uniqueId}`;
  const ringColor = getRingColor(state, accentColor);

  return (
    <div
      data-testid="avatar-placeholder"
      role="img"
      aria-label={`Avatar is ${state}`}
      className="flex h-[250px] w-[250px] items-center justify-center rounded-full transition-all duration-300"
    >
      <svg
        viewBox="0 0 240 240"
        className="h-full w-full overflow-visible"
        data-accent-color={accentColor}
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={glowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={ringColor} stopOpacity="0.32" />
            <stop offset="70%" stopColor={ringColor} stopOpacity="0.08" />
            <stop offset="100%" stopColor={ringColor} stopOpacity="0" />
          </radialGradient>
          <linearGradient id={faceId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#F3F4F6" />
          </linearGradient>
        </defs>

        <circle cx="120" cy="120" r="112" fill={`url(#${glowId})`} />

        <StateOuterEffects state={state} ringColor={ringColor} />

        <g>
          {state === 'ready' && (
            <animateTransform
              attributeName="transform"
              type="translate"
              values="0 0; 0 -3; 0 0"
              dur="4s"
              repeatCount="indefinite"
            />
          )}
          <circle cx="120" cy="120" r="76" fill="#262626" stroke={ringColor} strokeWidth="3.5" />
          <path
            d="M 74 176 Q 120 144 166 176 A 76 76 0 0 1 74 176 Z"
            fill={ringColor}
            opacity="0.88"
          />
          <circle cx="120" cy="118" r="54" fill={`url(#${faceId})`} />
          <AvatarEyes state={state} ringColor={ringColor} />
          <AvatarMouth state={state} ringColor={ringColor} />
        </g>
      </svg>
    </div>
  );
}

/**
 * AvatarCanvas renders the animated avatar character.
 *
 * When a .riv asset path is provided, it attempts to play the Rive animation
 * using camelCase state machine inputs. If loading or rendering fails (or no
 * asset path is supplied), it falls back to a smooth animated 2D SVG character.
 */
export function AvatarCanvas({
  state,
  riveAssetPath,
  accentColor = DEFAULT_ACCENT_COLOR,
  stateMachineName = DEFAULT_STATE_MACHINE_NAME,
}: AvatarCanvasProps): ReactElement {
  const [failedAssetPath, setFailedAssetPath] = useState<string | null>(null);

  const handleLoadError = useCallback((assetPath: string): void => {
    setFailedAssetPath(assetPath);
  }, []);

  const fallback = <SvgAvatarFallback state={state} accentColor={accentColor} />;

  if (riveAssetPath === undefined || failedAssetPath === riveAssetPath) {
    return fallback;
  }

  const boundaryKey = `${riveAssetPath}:${stateMachineName}`;

  return (
    <RiveErrorBoundary key={boundaryKey} riveAssetPath={riveAssetPath} fallback={fallback}>
      <RiveAvatarPlayer
        state={state}
        riveAssetPath={riveAssetPath}
        stateMachineName={stateMachineName}
        onLoadError={handleLoadError}
      />
    </RiveErrorBoundary>
  );
}
