/* eslint-disable @typescript-eslint/no-unnecessary-condition -- typeof window checks needed for SSR/test safety */
import type { TextToSpeech } from '../../shared/types/ports/text-to-speech';

export const DEFAULT_PREFERRED_VOICES = [
  'Google UK English Female',
  'Samantha',
  'Microsoft Zira',
  'Karen',
  'Google US English',
] as const;

const VENDOR_VOICE_PREFIXES = new Set(['microsoft', 'google', 'apple']);

function isEnglishVoice(voice: SpeechSynthesisVoice): boolean {
  return /^en(?:-|_|$)/i.test(voice.lang);
}

function hasWordBoundaryPrefix(name: string, prefix: string): boolean {
  return (
    name.startsWith(prefix) &&
    (name.length === prefix.length || /[\s(-]/.test(name.charAt(prefix.length)))
  );
}

function getFallbackPrefix(target: string): string {
  const spaceIndex = target.indexOf(' ');
  if (spaceIndex === -1) {
    return target;
  }
  const firstWord = target.slice(0, spaceIndex);
  return VENDOR_VOICE_PREFIXES.has(firstWord.toLowerCase()) ? target : firstWord;
}

export function selectBestVoiceFromList(
  voices: readonly SpeechSynthesisVoice[],
  preferredVoiceName?: string,
): string | undefined {
  const trimmedPreferred = preferredVoiceName?.trim();
  if (trimmedPreferred !== undefined && trimmedPreferred !== '') {
    const exactPreferred = voices.find((v) => v.name === trimmedPreferred);
    if (exactPreferred !== undefined) {
      return exactPreferred.name;
    }
    const preferredPrefix = getFallbackPrefix(trimmedPreferred);
    const partialPreferred = voices.find((v) => hasWordBoundaryPrefix(v.name, preferredPrefix));
    if (partialPreferred !== undefined) {
      return partialPreferred.name;
    }
  }

  for (const preferred of DEFAULT_PREFERRED_VOICES) {
    const exactMatch = voices.find((v) => v.name === preferred);
    if (exactMatch !== undefined) {
      return exactMatch.name;
    }
  }

  for (const preferred of DEFAULT_PREFERRED_VOICES) {
    const prefix = getFallbackPrefix(preferred);
    const partialMatch = voices.find(
      (v) => isEnglishVoice(v) && hasWordBoundaryPrefix(v.name, prefix),
    );
    if (partialMatch !== undefined) {
      return partialMatch.name;
    }
  }

  const englishFemale = voices.find((v) => isEnglishVoice(v) && v.name.includes('Female'));
  return englishFemale?.name;
}

export class WebSpeechTts implements TextToSpeech {
  private _isSpeaking = false;
  private activeUtterance: SpeechSynthesisUtterance | null = null;

  onEnd: (() => void) | null = null;

  get isSpeaking(): boolean {
    return this._isSpeaking;
  }

  resolveVoice(preferredVoiceName?: string): string | undefined {
    if (typeof window === 'undefined' || window.speechSynthesis === undefined) {
      return undefined;
    }
    return selectBestVoiceFromList(window.speechSynthesis.getVoices(), preferredVoiceName);
  }

  onVoicesChanged(callback: () => void): () => void {
    if (typeof window === 'undefined' || window.speechSynthesis === undefined) {
      return (): void => undefined;
    }
    const synthesis = window.speechSynthesis;
    synthesis.addEventListener('voiceschanged', callback);
    return (): void => {
      synthesis.removeEventListener('voiceschanged', callback);
    };
  }

  speak(text: string, voiceName?: string): void {
    if (typeof window === 'undefined' || window.speechSynthesis === undefined) return;

    this.stop();
    const utterance = new SpeechSynthesisUtterance(text);

    if (voiceName !== undefined) {
      const voices = window.speechSynthesis.getVoices();
      const voice = voices.find((v) => v.name === voiceName);
      if (voice !== undefined) {
        utterance.voice = voice;
      }
    }

    const finalize = (): void => {
      if (this.activeUtterance !== utterance) {
        return;
      }
      this.activeUtterance = null;
      this._isSpeaking = false;
      this.onEnd?.();
    };

    utterance.onend = finalize;
    utterance.onerror = finalize;

    this.activeUtterance = utterance;
    this._isSpeaking = true;
    window.speechSynthesis.speak(utterance);
  }

  stop(): void {
    this.activeUtterance = null;
    if (typeof window !== 'undefined' && window.speechSynthesis !== undefined) {
      window.speechSynthesis.cancel();
    }
    this._isSpeaking = false;
  }
}
