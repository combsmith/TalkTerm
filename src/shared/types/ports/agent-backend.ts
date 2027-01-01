import type { AgentEvent } from '../domain/agent-event';

export type AuthMode = 'api-key' | 'claude-subscription';

export interface AgentSessionConfig {
  sessionId?: string;
  workspacePath: string;
  apiKey: string;
  authMode?: AuthMode;
  maxTurns?: number;
  maxBudgetUsd?: number;
}

export interface AgentBackend {
  startSession(config: AgentSessionConfig): AsyncIterable<AgentEvent> | Iterable<AgentEvent>;
  sendMessage(
    sessionId: string,
    message: string,
    workspacePath?: string,
  ): AsyncIterable<AgentEvent> | Iterable<AgentEvent>;
  cancelCurrentAction(): void;
  /**
   * Resolve the pending tool-permission request matching `requestId` (surfaced as `confirm-request`).
   * No-op when no matching permission request is currently active.
   */
  respondToConfirmation(approved: boolean, requestId: string): void;
  /**
   * Resolve the pending native AskUserQuestion request matching `requestId`.
   * No-op when no matching question request is currently active.
   */
  respondToQuestions?(answers: Record<string, string>, requestId: string): void;
  resumeSession(sessionId: string): AsyncIterable<AgentEvent> | Iterable<AgentEvent>;
}
