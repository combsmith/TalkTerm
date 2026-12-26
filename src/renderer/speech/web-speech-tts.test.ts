/* eslint-disable @typescript-eslint/unbound-method -- vi.fn() mocks are not class methods */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DEFAULT_PREFERRED_VOICES, WebSpeechTts, selectBestVoiceFromList } from './web-speech-tts';

function createMockVoice(name: string, lang = 'en-US'): SpeechSynthesisVoice {
  return {
    name,
    lang,
    default: false,
    localService: true,
    voiceURI: name,
  };
}

describe('DEFAULT_PREFERRED_VOICES', () => {
  it('lists preferred voices in priority order', () => {
    expect(DEFAULT_PREFERRED_VOICES).toEqual([
      'Google UK English Female',
      'Samantha',
      'Microsoft Zira',
      'Karen',
      'Google US English',
    ]);
  });
});

describe('selectBestVoiceFromList', () => {
  it('returns undefined when voice list is empty', () => {
    expect(selectBestVoiceFromList([])).toBeUndefined();
  });

  it('prioritizes exact match for preferredVoiceName over partial match', () => {
    const voices = [
      createMockVoice('Samantha Enhanced', 'en-US'),
      createMockVoice('Samantha', 'en-US'),
      createMockVoice('Google UK English Female', 'en-GB'),
    ];
    expect(selectBestVoiceFromList(voices, 'Samantha')).toBe('Samantha');
  });

  it('falls back to first-word match for preferredVoiceName when no exact match exists', () => {
    const voices = [
      createMockVoice('Alex', 'en-US'),
      createMockVoice('Daniel (Enhanced)', 'en-GB'),
    ];
    expect(selectBestVoiceFromList(voices, 'Daniel Compact')).toBe('Daniel (Enhanced)');
  });

  it('ignores empty or whitespace-only preferredVoiceName and falls through to defaults', () => {
    const voices = [createMockVoice('Karen', 'en-AU')];
    expect(selectBestVoiceFromList(voices, '   ')).toBe('Karen');
    expect(selectBestVoiceFromList(voices, '')).toBe('Karen');
  });

  it('falls through to DEFAULT_PREFERRED_VOICES when preferredVoiceName does not match', () => {
    const voices = [createMockVoice('Karen', 'en-AU'), createMockVoice('Microsoft Zira', 'en-US')];
    expect(selectBestVoiceFromList(voices, 'Nonexistent Voice')).toBe('Microsoft Zira');
  });

  it('selects DEFAULT_PREFERRED_VOICES in priority order with exact and first-word matching', () => {
    const voices = [
      createMockVoice('Google US English', 'en-US'),
      createMockVoice('Google UK English Female', 'en-GB'),
      createMockVoice('Samantha', 'en-US'),
    ];
    expect(selectBestVoiceFromList(voices)).toBe('Google UK English Female');

    const partialOnly = [
      createMockVoice('Samantha', 'en-US'),
      createMockVoice('Google US English', 'en-US'),
    ];
    expect(selectBestVoiceFromList(partialOnly)).toBe('Google US English');
  });

  it('falls back to first English voice whose name includes Female', () => {
    const voices = [
      createMockVoice('French Female', 'fr-FR'),
      createMockVoice('Custom Voice', 'en-US'),
      createMockVoice('Victoria Female', 'en-GB'),
      createMockVoice('Other Female', 'en-US'),
    ];
    expect(selectBestVoiceFromList(voices)).toBe('Victoria Female');
  });

  it('returns undefined when no preferred or English Female voice matches', () => {
    const voices = [createMockVoice('Alex', 'en-US'), createMockVoice('Amelie Female', 'fr-FR')];
    expect(selectBestVoiceFromList(voices)).toBeUndefined();
  });
});

describe('WebSpeechTts', () => {
  beforeEach(() => {
    const mockSpeechSynthesis = {
      speak: vi.fn(),
      cancel: vi.fn(),
      getVoices: vi.fn(() => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(window, 'speechSynthesis', {
      value: mockSpeechSynthesis,
      writable: true,
      configurable: true,
    });
    vi.stubGlobal(
      'SpeechSynthesisUtterance',
      vi.fn().mockImplementation(function (text: string) {
        return {
          text,
          voice: null,
          onend: null,
          onerror: null,
        };
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('implements TextToSpeech interface', () => {
    const tts = new WebSpeechTts();
    expect(tts.isSpeaking).toBe(false);
    expect(tts.onEnd).toBeNull();
  });

  it('speaks text', () => {
    const tts = new WebSpeechTts();
    tts.speak('Hello');
    expect(tts.isSpeaking).toBe(true);
    expect(window.speechSynthesis.speak).toHaveBeenCalled();
  });

  it('stops speaking', () => {
    const tts = new WebSpeechTts();
    tts.speak('Hello');
    tts.stop();
    expect(tts.isSpeaking).toBe(false);
    expect(window.speechSynthesis.cancel).toHaveBeenCalled();
  });

  it('sets voice when voiceName matches an available voice', () => {
    const mockVoice = { name: 'Samantha', lang: 'en-US' };
    (window.speechSynthesis.getVoices as ReturnType<typeof vi.fn>).mockReturnValue([mockVoice]);

    const tts = new WebSpeechTts();
    tts.speak('Hello', 'Samantha');

    expect(tts.isSpeaking).toBe(true);
    expect(window.speechSynthesis.speak).toHaveBeenCalled();
  });

  it('does nothing when speechSynthesis is not available', () => {
    Object.defineProperty(window, 'speechSynthesis', {
      value: undefined,
      writable: true,
      configurable: true,
    });
    const tts = new WebSpeechTts();
    expect(() => {
      tts.speak('Hello');
    }).not.toThrow();
    expect(tts.isSpeaking).toBe(false);
  });

  it('fires onEnd callback when utterance ends', () => {
    const tts = new WebSpeechTts();
    const onEnd = vi.fn();
    tts.onEnd = onEnd;

    // Capture the utterance to trigger its onend
    const captured: {
      utterance: { text: string; voice: unknown; onend: (() => void) | null } | null;
    } = { utterance: null };
    (window.speechSynthesis.speak as ReturnType<typeof vi.fn>).mockImplementation(
      (u: { text: string; voice: unknown; onend: (() => void) | null }) => {
        captured.utterance = u;
      },
    );

    tts.speak('Hello');
    expect(tts.isSpeaking).toBe(true);

    // Simulate utterance ending
    captured.utterance?.onend?.();

    expect(tts.isSpeaking).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('finalizes playback and fires onEnd when speech synthesis fails with onerror', () => {
    const tts = new WebSpeechTts();
    const onEnd = vi.fn();
    tts.onEnd = onEnd;

    const captured: {
      utterance: {
        text: string;
        voice: unknown;
        onend: (() => void) | null;
        onerror: (() => void) | null;
      } | null;
    } = { utterance: null };
    (window.speechSynthesis.speak as ReturnType<typeof vi.fn>).mockImplementation(
      (u: {
        text: string;
        voice: unknown;
        onend: (() => void) | null;
        onerror: (() => void) | null;
      }) => {
        captured.utterance = u;
      },
    );

    tts.speak('Hello');
    expect(tts.isSpeaking).toBe(true);

    // Simulate synthesis error followed by duplicate onend — should finalize once
    captured.utterance?.onerror?.();
    captured.utterance?.onend?.();

    expect(tts.isSpeaking).toBe(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('resolves voices using speechSynthesis.getVoices and honors preferredVoiceName', () => {
    const voices = [createMockVoice('Karen', 'en-AU'), createMockVoice('Custom Voice', 'en-US')];
    (window.speechSynthesis.getVoices as ReturnType<typeof vi.fn>).mockReturnValue(voices);

    const tts = new WebSpeechTts();
    expect(tts.resolveVoice()).toBe('Karen');
    expect(tts.resolveVoice('Custom Voice')).toBe('Custom Voice');
  });

  it('returns undefined from resolveVoice when speechSynthesis is unavailable', () => {
    Object.defineProperty(window, 'speechSynthesis', {
      value: undefined,
      writable: true,
      configurable: true,
    });
    const tts = new WebSpeechTts();
    expect(tts.resolveVoice('Samantha')).toBeUndefined();
  });

  it('subscribes to voiceschanged and unsubscribes on cleanup', () => {
    const callback = vi.fn();
    const tts = new WebSpeechTts();

    const unsubscribe = tts.onVoicesChanged(callback);
    expect(window.speechSynthesis.addEventListener).toHaveBeenCalledWith('voiceschanged', callback);

    unsubscribe();
    expect(window.speechSynthesis.removeEventListener).toHaveBeenCalledWith(
      'voiceschanged',
      callback,
    );
  });

  it('returns a safe no-op unsubscribe when speechSynthesis is unavailable', () => {
    Object.defineProperty(window, 'speechSynthesis', {
      value: undefined,
      writable: true,
      configurable: true,
    });
    const tts = new WebSpeechTts();
    const unsubscribe = tts.onVoicesChanged(vi.fn());
    expect(() => {
      unsubscribe();
    }).not.toThrow();
  });

  it('handles missing window gracefully in resolveVoice and onVoicesChanged', () => {
    vi.stubGlobal('window', undefined);
    const tts = new WebSpeechTts();
    expect(tts.resolveVoice()).toBeUndefined();
    const unsubscribe = tts.onVoicesChanged(vi.fn());
    expect(() => {
      unsubscribe();
    }).not.toThrow();
  });
});
