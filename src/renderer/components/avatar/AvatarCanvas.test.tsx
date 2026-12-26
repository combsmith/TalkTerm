// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import type { ComponentProps, ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarAnimationState } from '../../hooks/useAvatarState';
import { AvatarCanvas } from './AvatarCanvas';

interface MockInput {
  value: boolean | number;
}

interface MockUseRiveParams {
  src?: string;
  stateMachine?: string;
  autoplay?: boolean;
  onLoadError?: (event: unknown) => void;
}

const mockState = vi.hoisted(() => {
  const inputs: Record<string, MockInput | null> = {};
  let lastParams: MockUseRiveParams | undefined;
  let shouldThrowOnUseRive = false;
  let mockRiveInstance: object | null = { id: 'mock-rive' };
  const setWasmUrlMock = vi.fn<(url: string) => void>();
  const useRiveMock = vi.fn((params?: MockUseRiveParams) => {
    lastParams = params;
    if (shouldThrowOnUseRive) {
      throw new Error('Rive runtime init failed');
    }
    const RiveComponent = (props: ComponentProps<'canvas'>): ReactElement => <canvas {...props} />;
    return {
      rive: mockRiveInstance,
      RiveComponent,
    };
  });
  const useStateMachineInputMock = vi.fn(
    (_rive: unknown, _stateMachineName?: string, inputName?: string) => {
      if (inputName === undefined) {
        return null;
      }
      return inputs[inputName] ?? null;
    },
  );
  return {
    inputs,
    getLastParams: (): MockUseRiveParams | undefined => lastParams,
    setShouldThrowOnUseRive: (value: boolean): void => {
      shouldThrowOnUseRive = value;
    },
    setMockRiveInstance: (value: object | null): void => {
      mockRiveInstance = value;
    },
    setWasmUrlMock,
    useRiveMock,
    useStateMachineInputMock,
  };
});

vi.mock('@rive-app/react-canvas', () => ({
  RuntimeLoader: {
    setWasmUrl: mockState.setWasmUrlMock,
  },
  useRive: mockState.useRiveMock,
  useStateMachineInput: mockState.useStateMachineInputMock,
}));

const ALL_STATES: readonly AvatarAnimationState[] = [
  'ready',
  'listening',
  'thinking',
  'deep-thinking',
  'speaking',
  'error',
];

function resetInputs(): void {
  mockState.inputs['isListening'] = { value: false };
  mockState.inputs['isThinking'] = { value: false };
  mockState.inputs['isDeepThinking'] = { value: false };
  mockState.inputs['isSpeaking'] = { value: false };
  mockState.inputs['hasError'] = { value: false };
}

describe('AvatarCanvas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetInputs();
    mockState.setShouldThrowOnUseRive(false);
    mockState.setMockRiveInstance({ id: 'mock-rive' });
  });

  it('renders animated 2D SVG placeholder when no riveAssetPath is provided', () => {
    render(<AvatarCanvas state="ready" />);
    const placeholder = screen.getByTestId('avatar-placeholder');
    expect(placeholder).toBeInTheDocument();
    expect(placeholder.querySelector('svg')).toBeInTheDocument();
    expect(screen.getByLabelText('Avatar is ready')).toBeInTheDocument();
  });

  it('shows correct aria-label and distinct SVG visual state for every animation state', () => {
    const { rerender } = render(<AvatarCanvas state="ready" />);

    for (const animationState of ALL_STATES) {
      rerender(<AvatarCanvas state={animationState} />);
      expect(screen.getByLabelText(`Avatar is ${animationState}`)).toBeInTheDocument();
      expect(screen.getByTestId(`avatar-state-${animationState}`)).toBeInTheDocument();
    }
  });

  it('does not render speaking indicators or legacy emojis in the error state', () => {
    render(<AvatarCanvas state="error" />);
    expect(screen.getByTestId('avatar-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('avatar-state-speaking')).not.toBeInTheDocument();
    expect(screen.queryByText('🗣️')).not.toBeInTheDocument();
    expect(screen.queryByText('😊')).not.toBeInTheDocument();
    expect(screen.queryByText('🤔')).not.toBeInTheDocument();
    expect(screen.queryByText('🧠')).not.toBeInTheDocument();
  });

  it('renders animated speech waveform only while speaking', () => {
    const { rerender } = render(<AvatarCanvas state="speaking" />);
    expect(screen.getByTestId('avatar-speech-waveform')).toBeInTheDocument();

    rerender(<AvatarCanvas state="ready" />);
    expect(screen.queryByTestId('avatar-speech-waveform')).not.toBeInTheDocument();
  });

  it('applies custom accentColor and defaults to Mary amber (#EB8C00)', () => {
    const { rerender } = render(<AvatarCanvas state="ready" />);
    const defaultSvg = screen.getByTestId('avatar-placeholder').querySelector('svg');
    expect(defaultSvg).toHaveAttribute('data-accent-color', '#EB8C00');

    rerender(<AvatarCanvas state="ready" accentColor="#1565C0" />);
    const customSvg = screen.getByTestId('avatar-placeholder').querySelector('svg');
    expect(customSvg).toHaveAttribute('data-accent-color', '#1565C0');
  });

  it('renders Rive canvas when riveAssetPath is provided', () => {
    render(
      <AvatarCanvas
        state="ready"
        riveAssetPath="assets/avatars/mary.riv"
        stateMachineName="AvatarSM"
      />,
    );

    const canvas = screen.getByTestId('avatar-canvas');
    expect(canvas).toBeInTheDocument();
    expect(canvas).toHaveAttribute('aria-label', 'Avatar is ready');
    expect(mockState.useRiveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src: 'assets/avatars/mary.riv',
        stateMachine: 'AvatarSM',
        autoplay: true,
      }),
    );
  });

  it('uses the default state machine name when stateMachineName is omitted', () => {
    render(<AvatarCanvas state="ready" riveAssetPath="assets/avatars/john.riv" />);

    expect(mockState.useStateMachineInputMock).toHaveBeenCalledWith(
      expect.anything(),
      'State Machine 1',
      'isListening',
    );
  });

  it('updates camelCase Rive state machine inputs when avatar state changes', () => {
    const { rerender } = render(
      <AvatarCanvas state="ready" riveAssetPath="assets/avatars/mary.riv" />,
    );

    const expectedByState: Record<AvatarAnimationState, Record<string, boolean>> = {
      ready: {
        isListening: false,
        isThinking: false,
        isDeepThinking: false,
        isSpeaking: false,
        hasError: false,
      },
      listening: {
        isListening: true,
        isThinking: false,
        isDeepThinking: false,
        isSpeaking: false,
        hasError: false,
      },
      thinking: {
        isListening: false,
        isThinking: true,
        isDeepThinking: false,
        isSpeaking: false,
        hasError: false,
      },
      'deep-thinking': {
        isListening: false,
        isThinking: false,
        isDeepThinking: true,
        isSpeaking: false,
        hasError: false,
      },
      speaking: {
        isListening: false,
        isThinking: false,
        isDeepThinking: false,
        isSpeaking: true,
        hasError: false,
      },
      error: {
        isListening: false,
        isThinking: false,
        isDeepThinking: false,
        isSpeaking: false,
        hasError: true,
      },
    };

    for (const animationState of ALL_STATES) {
      rerender(<AvatarCanvas state={animationState} riveAssetPath="assets/avatars/mary.riv" />);
      const expected = expectedByState[animationState];
      expect(mockState.inputs['isListening']?.value).toBe(expected['isListening']);
      expect(mockState.inputs['isThinking']?.value).toBe(expected['isThinking']);
      expect(mockState.inputs['isDeepThinking']?.value).toBe(expected['isDeepThinking']);
      expect(mockState.inputs['isSpeaking']?.value).toBe(expected['isSpeaking']);
      expect(mockState.inputs['hasError']?.value).toBe(expected['hasError']);
    }
  });

  it('safely ignores missing state machine inputs', () => {
    mockState.inputs['isListening'] = null;
    mockState.inputs['isThinking'] = null;
    mockState.inputs['isDeepThinking'] = null;
    mockState.inputs['isSpeaking'] = null;
    mockState.inputs['hasError'] = null;

    render(<AvatarCanvas state="speaking" riveAssetPath="assets/avatars/mary.riv" />);
    expect(screen.getByTestId('avatar-canvas')).toBeInTheDocument();
  });

  it('falls back to animated SVG character and warns when Rive reports onLoadError', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    render(
      <AvatarCanvas
        state="thinking"
        riveAssetPath="assets/avatars/missing.riv"
        accentColor="#2E7D32"
      />,
    );

    expect(screen.getByTestId('avatar-canvas')).toBeInTheDocument();

    act(() => {
      mockState.getLastParams()?.onLoadError?.({ type: 'loaderror' });
    });

    expect(screen.queryByTestId('avatar-canvas')).not.toBeInTheDocument();
    expect(screen.getByTestId('avatar-placeholder')).toBeInTheDocument();
    expect(screen.getByTestId('avatar-state-thinking')).toBeInTheDocument();
    expect(screen.getByLabelText('Avatar is thinking')).toBeInTheDocument();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('assets/avatars/missing.riv'),
      expect.anything(),
    );

    warnSpy.mockRestore();
  });

  it('retries Rive loading when riveAssetPath changes after a previous load error', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const { rerender } = render(
      <AvatarCanvas state="ready" riveAssetPath="assets/avatars/missing.riv" />,
    );

    act(() => {
      mockState.getLastParams()?.onLoadError?.({ type: 'loaderror' });
    });
    expect(screen.getByTestId('avatar-placeholder')).toBeInTheDocument();

    rerender(<AvatarCanvas state="ready" riveAssetPath="assets/avatars/winston.riv" />);
    expect(screen.getByTestId('avatar-canvas')).toBeInTheDocument();

    warnSpy.mockRestore();
  });

  it('catches synchronous Rive errors via error boundary and falls back to SVG character', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockState.setShouldThrowOnUseRive(true);

    render(
      <AvatarCanvas
        state="listening"
        riveAssetPath="assets/avatars/broken.riv"
        accentColor="#1565C0"
      />,
    );

    expect(screen.getByTestId('avatar-placeholder')).toBeInTheDocument();
    expect(screen.getByTestId('avatar-state-listening')).toBeInTheDocument();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('assets/avatars/broken.riv'),
      expect.any(Error),
    );

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('configures RuntimeLoader.setWasmUrl once with the local bundled rive.wasm asset', async () => {
    vi.resetModules();
    const { AvatarCanvas: FreshAvatarCanvas } = await import('./AvatarCanvas');

    const { rerender } = render(
      <FreshAvatarCanvas state="ready" riveAssetPath="assets/avatars/mary.riv" />,
    );
    rerender(<FreshAvatarCanvas state="listening" riveAssetPath="assets/avatars/john.riv" />);

    expect(mockState.setWasmUrlMock).toHaveBeenCalledTimes(1);
    const configuredUrl = mockState.setWasmUrlMock.mock.calls[0]?.[0];
    expect(typeof configuredUrl).toBe('string');
    expect(configuredUrl).not.toBe('');
    expect(configuredUrl).not.toContain('unpkg.com');
    expect(configuredUrl).not.toContain('jsdelivr');
    expect(configuredUrl).toContain('rive.wasm');
  });
});
