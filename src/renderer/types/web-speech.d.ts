// Web Speech API type declarations for browsers that support it
interface Window {
  SpeechRecognition?: typeof SpeechRecognition;
  webkitSpeechRecognition?: typeof SpeechRecognition;
}

// Electron 32+ removed File.path; keep optional for legacy test mocks (use webUtils.getPathForFile)
interface File {
  readonly path?: string;
}
