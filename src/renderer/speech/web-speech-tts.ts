/* eslint-disable @typescript-eslint/no-unnecessary-condition -- typeof window checks needed for SSR/test safety */
import type { TextToSpeech } from '../../shared/types/ports/text-to-speech';

export const DEFAULT_PREFERRED_VOICES = [
  'Google UK English Female',
  'Samantha',
  'Microsoft Zira',
  'Karen',
  'Google US English',
] as const;

function findMatchingVoice(
  voices: readonly SpeechSynthesisVoice[],
  target: string,
): SpeechSynthesisVoice | undefined {
  const exact = voices.find((v) => v.name === target);
  if (exact !== undefined) {
    return exact;
  }
  const spaceIndex = target.indexOf(' ');
  const firstWord = spaceIndex === -1 ? target : target.slice(0, spaceIndex);
  return voices.find((v) => v.name.includes(firstWord));
}

export function selectBestVoiceFromList(
  voices: readonly SpeechSynthesisVoice[],
  preferredVoiceName?: string,
): string | undefined {
  const trimmedPreferred = preferredVoiceName?.trim();
  if (trimmedPreferred !== undefined && trimmedPreferred !== '') {
    const preferredMatch = findMatchingVoice(voices, trimmedPreferred);
    if (preferredMatch !== undefined) {
      return preferredMatch.name;
    }
  }

  for (const preferred of DEFAULT_PREFERRED_VOICES) {
    const match = findMatchingVoice(voices, preferred);
    if (match !== undefined) {
      return match.name;
    }
  }

  const englishFemale = voices.find((v) => v.lang.startsWith('en') && v.name.includes('Female'));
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
