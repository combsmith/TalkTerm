import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  classifyError,
  createUserFriendlyMessage,
  recoveryOptionsForCategory,
} from '../../shared/types/domain/agent-error';
import type { AgentEvent } from '../../shared/types/domain/agent-event';
import { createAuditEntry } from '../../shared/types/domain/audit-entry';
import { getPersonaById } from '../../shared/types/domain/avatar-persona';
import type { Question, QuestionSet } from '../../shared/types/domain/question-parser';
import type { SettingSource } from '../../shared/types/domain/workspace-trust';
import type {
  AgentBackend,
  AgentSessionConfig,
  AuthMode,
} from '../../shared/types/ports/agent-backend';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import { isReadWithinWorkspace, READ_ONLY_TOOLS, readContextFile } from './workspace-files';

/**
 * Subset of the SDK module we actually use.
 * Keeps the rest of the codebase decoupled from the SDK's full surface.
 */
interface SdkModule {
  query(params: { prompt: string; options?: SdkQueryOptions }): SdkQuery;
}

export interface ClaudeCodeSpawnedProcess {
  stdin: Writable;
  stdout: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: 'error', listener: (error: Error) => void): void;
}

export type ClaudeCodeProcessSpawner = (options: {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}) => ClaudeCodeSpawnedProcess;

interface SdkQueryOptions {
  abortController?: AbortController | undefined;
  cwd?: string | undefined;
  maxTurns?: number | undefined;
  maxBudgetUsd?: number | undefined;
  allowedTools?: string[] | undefined;
  disallowedTools?: string[] | undefined;
  tools?: string[] | undefined;
  systemPrompt?:
    | string
    | { type: 'preset'; preset: 'claude_code'; append?: string | undefined }
    | undefined;
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | undefined;
  persistSession?: boolean | undefined;
  /** Continue the most recent conversation in the current directory. */
  continue?: boolean | undefined;
  /** Resume a specific SDK conversation by session ID. */
  resume?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  forceLoginMethod?: 'claudeai' | 'console' | undefined;
  promptSuggestions?: boolean | undefined;
  settingSources?: SettingSource[] | undefined;
  spawnClaudeCodeProcess?: ClaudeCodeProcessSpawner | undefined;
  hooks?:
    | Partial<Record<'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure', SdkHookCallbackMatcher[]>>
    | undefined;
  /** Permission callback invoked by the SDK before running a tool that is not pre-approved. */
  canUseTool?: SdkCanUseTool | undefined;
}

interface SdkHookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  session_id?: string;
}

type SdkHookCallback = (
  input: SdkHookInput,
  toolUseID: string | undefined,
  options: { signal: AbortSignal },
) => Promise<{ continue: boolean }>;

interface SdkHookCallbackMatcher {
  hooks: SdkHookCallback[];
  onFailure?: 'continue' | 'block';
}

type SdkPermissionResult =
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

type SdkCanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: { signal: AbortSignal },
) => Promise<SdkPermissionResult>;

interface PendingPermission {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  resolve: (result: SdkPermissionResult) => void;
}

interface PendingQuestion {
  requestId: string;
  sessionId: string;
  input: Record<string, unknown>;
  questionSet: QuestionSet;
  resolve: (result: SdkPermissionResult) => void;
}

const AUDIT_BLOCKED_MESSAGE = 'Audit logging failed; action blocked for safety.';
const CREDENTIAL_EXPIRY_WARNING_MS = 72 * 60 * 60 * 1000;

function tryRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isSameOrWithin(parentDir: string, candidateDir: string): boolean {
  const rel = path.relative(tryRealpath(parentDir), tryRealpath(candidateDir));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function computeTrustBmadFingerprint(
  isWorkspaceTrusted: boolean,
  settingSources: readonly SettingSource[],
  bmadContext: string | null,
): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({ isWorkspaceTrusted, settingSources: [...settingSources], bmadContext }),
    )
    .digest('hex');
}

function extractTargetFromKeys(input: unknown, keys: readonly string[]): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/** Extract non-command target metadata for persisted audit records (never persists raw shell commands). */
function extractAuditToolTarget(input: unknown): string | undefined {
  return extractTargetFromKeys(input, ['file_path', 'notebook_path', 'path', 'pattern']);
}

/** Extract the primary path/command target for ephemeral interactive confirmation prompts only. */
function extractPromptToolTarget(input: unknown): string | undefined {
  return extractTargetFromKeys(input, ['file_path', 'command', 'path', 'pattern']);
}

function buildToolAuditDetails(
  toolName: string,
  input: unknown,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const target = extractAuditToolTarget(input);
  return {
    toolName,
    ...(target !== undefined ? { target } : {}),
    ...extra,
  };
}

/** Build a human-readable description of a tool request for the confirm prompt. */
function describeToolRequest(toolName: string, input: Record<string, unknown>): string {
  const target = extractPromptToolTarget(input);
  return `${toolName}: ${target ?? toolName}`;
}

/** Convert a native AskUserQuestion tool input into TalkTerm's QuestionSet structure. */
function buildQuestionSetFromToolInput(input: Record<string, unknown>): QuestionSet {
  const rawQuestions = input['questions'];
  const questions: Question[] = [];
  if (Array.isArray(rawQuestions)) {
    for (const item of rawQuestions) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      const questionText = typeof record['question'] === 'string' ? record['question'] : '';
      if (questionText === '') {
        continue;
      }
      const rawHeader = record['header'];
      const title =
        typeof rawHeader === 'string' && rawHeader.trim() !== '' ? rawHeader.trim() : questionText;
      const suggestions: string[] = [];
      const rawOptions = record['options'];
      if (Array.isArray(rawOptions)) {
        for (const option of rawOptions) {
          if (typeof option !== 'object' || option === null || Array.isArray(option)) {
            continue;
          }
          const label = (option as Record<string, unknown>)['label'];
          if (typeof label === 'string' && label.trim() !== '') {
            suggestions.push(label);
          }
        }
      }
      questions.push({
        index: questions.length + 1,
        title,
        body: questionText,
        suggestions,
      });
    }
  }
  return {
    kind: 'questions',
    preamble: 'Please answer a few quick questions:',
    questions,
  };
}

/** Emit a plain-language renewal notice if a credential expires within 72 hours or already expired. */
function buildCredentialExpiryEvents(credentialExpiresAt: string | undefined): AgentEvent[] {
  if (typeof credentialExpiresAt !== 'string' || credentialExpiresAt.trim() === '') {
    return [];
  }
  const expiresMs = Date.parse(credentialExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    return [];
  }
  const remainingMs = expiresMs - Date.now();
  if (remainingMs > CREDENTIAL_EXPIRY_WARNING_MS) {
    return [];
  }
  return [
    {
      type: 'auth-status',
      message:
        remainingMs <= 0
          ? 'Your Claude sign-in has expired. Please sign in again to keep going.'
          : 'Your Claude sign-in expires soon. Please sign in again within the next few days.',
    },
  ];
}

/**
 * SDK query is an AsyncGenerator that yields SDK messages.
 */
interface SdkQuery extends AsyncGenerator<SdkMessage, void> {
  interrupt(): Promise<void>;
}

/**
 * Minimal SDK message types we map from — avoids coupling to SDK internals.
 */
type SdkMessage =
  | SdkAssistantMessage
  | SdkResultSuccess
  | SdkResultError
  | SdkToolUseSummaryMessage
  | SdkToolProgressMessage
  | SdkStatusMessage
  | SdkSystemMessage
  | SdkAuthStatusMessage
  | SdkPromptSuggestionMessage
  | SdkOtherMessage;

interface SdkAssistantMessage {
  type: 'assistant';
  message: {
    content: SdkContentBlock[];
    stop_reason?: string | null;
  };
  error?: string;
  session_id: string;
}

type SdkContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
  | { type: 'thinking'; thinking: string }
  | { type: string };

interface SdkResultSuccess {
  type: 'result';
  subtype: 'success';
  result: string;
  total_cost_usd: number;
  num_turns: number;
  credential_expires_at?: string;
  session_id: string;
}

interface SdkResultError {
  type: 'result';
  subtype: string;
  errors?: string[];
  credential_expires_at?: string;
  session_id: string;
}

interface SdkToolUseSummaryMessage {
  type: 'tool_use_summary';
  summary: string;
  session_id: string;
}

interface SdkToolProgressMessage {
  type: 'tool_progress';
  tool_name: string;
  elapsed_time_seconds?: number;
  session_id: string;
}

interface SdkAuthStatusMessage {
  type: 'auth_status';
  isAuthenticating: boolean;
  output: string[];
  error?: string;
  session_id: string;
}

interface SdkPromptSuggestionMessage {
  type: 'prompt_suggestion';
  suggestion: string;
  session_id: string;
}

interface SdkStatusMessage {
  type: 'system';
  subtype: 'status';
  session_id: string;
}

interface SdkSystemMessage {
  type: 'system';
  subtype: 'init';
  session_id: string;
}

interface SdkOtherMessage {
  type: string;
  session_id?: string;
}

interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * ClaudeSdkBackend — the ONLY file that imports @anthropic-ai/claude-agent-sdk.
 * Anti-corruption layer: maps SDK messages → domain AgentEvent types.
 * Maintains per-session conversation history so the agent has full context.
 */
export class ClaudeSdkBackend implements AgentBackend {
  private abortController: AbortController | null = null;
  private activeQuery: SdkQuery | null = null;
  private activeSessionId: string | null = null;
  private lastTurnError = '';
  private readonly sessionHistory = new Map<string, ConversationTurn[]>();
  private readonly sdkSessionIds = new Map<string, string>();
  private readonly sdkSessionFingerprints = new Map<string, string>();
  private readonly sessionWorkspaces = new Map<string, string>();
  /** Tool-permission requests awaiting a user decision; the head is the one shown in the UI. */
  private readonly permissionQueue: PendingPermission[] = [];
  /** Native AskUserQuestion requests awaiting user answers; the head is the one shown in the UI. */
  private readonly questionQueue: PendingQuestion[] = [];
  /** Events raised outside the SDK message stream (e.g. permission prompts) awaiting delivery. */
  private readonly injectedEvents: AgentEvent[] = [];
  /** Wakes consumeSdkStream when an injected event arrives while it awaits the SDK. */
  private wakeConsumer: (() => void) | null = null;

  constructor(
    private readonly auditRepo: AuditRepository,
    private readonly getApiKey: () => string | null,
    private readonly getAuthMode: () => AuthMode = () => 'api-key',
    private readonly getUserName: () => string = () => 'User',
    private readonly getMemoryContext: () => string | null = () => null,
    private readonly onSdkSessionId?: (sessionId: string, sdkSessionId: string) => void,
    private readonly getSdkSessionId?: (sessionId: string) => string | null,
    /** Directories containing bundled `_bmad` assets (e.g. Electron resources path). */
    private readonly getBundledAssetRoots: () => readonly string[] = () => [],
    /** Trusted SDK setting sources for the active workspace (defaults to empty for safety). */
    private readonly getSettingSources: (
      workspacePath?: string,
    ) => readonly SettingSource[] = () => [],
    /** Selected avatar persona ID used to resolve BMAD agent instructions. */
    private readonly getPersonaId: () => string = () => 'mary',
    /** Optional custom process spawner (primarily used for real-SDK integration testing). */
    private readonly spawnClaudeCodeProcess?: ClaudeCodeProcessSpawner,
    /** Persist or clear the trust/BMAD fingerprint bound to an SDK session ID. */
    private readonly onSdkSessionContext?: (sessionId: string, fingerprint: string | null) => void,
    /** Load the persisted trust/BMAD fingerprint bound to an SDK session ID. */
    private readonly getSdkSessionContext?: (sessionId: string) => string | null,
  ) {}

  async *startSession(config: AgentSessionConfig): AsyncIterable<AgentEvent> {
    const controller = new AbortController();
    this.abortController = controller;
    const useSubscription = this.getAuthMode() === 'claude-subscription';

    if (!useSubscription) {
      const apiKey = config.apiKey !== '' ? config.apiKey : this.getApiKey();
      if (apiKey === null) {
        yield {
          type: 'error',
          userMessage: 'No API key configured. Please set up your API key first.',
          recoveryOptions: [
            { label: 'Set up API key', action: 'setup-key', description: 'Go to API key setup' },
          ],
        };
        return;
      }
    }

    const sdk = await this.loadSdk();
    if (controller.signal.aborted) {
      yield { type: 'complete', summary: 'Cancelled by user' };
      return;
    }
    if (sdk === null) {
      yield {
        type: 'text',
        content:
          "The Claude Agent SDK is not yet installed. I'm running in demo mode — I can show you how things work, but I can't execute real agent actions yet.",
      };
      yield { type: 'complete', summary: 'Demo mode — SDK not available' };
      return;
    }

    const apiKey = useSubscription ? null : config.apiKey !== '' ? config.apiKey : this.getApiKey();
    yield* this.runSdkSession(sdk, config, apiKey);
  }

  async *sendMessage(
    sessionId: string,
    message: string,
    workspacePath?: string,
  ): AsyncIterable<AgentEvent> {
    const controller = new AbortController();
    this.abortController = controller;
    // Audit logging is best-effort — don't let it break the conversation
    try {
      this.auditRepo.append(
        createAuditEntry(sessionId, 'user:message', 'success', 'User sent a message', {
          charLength: message.length,
        }),
      );
    } catch {
      // Audit failure is non-fatal
    }

    const useSubscription = this.getAuthMode() === 'claude-subscription';

    if (!useSubscription) {
      const apiKey = this.getApiKey();
      if (apiKey === null) {
        yield {
          type: 'error',
          userMessage: 'No API key configured. Please set up your API key first.',
          recoveryOptions: [
            { label: 'Set up API key', action: 'setup-key', description: 'Go to API key setup' },
          ],
        };
        return;
      }
    }

    const sdk = await this.loadSdk();
    if (controller.signal.aborted) {
      yield { type: 'complete', summary: 'Cancelled by user' };
      return;
    }
    if (sdk === null) {
      yield {
        type: 'error',
        userMessage: 'The Claude Agent SDK is not available.',
        recoveryOptions: [],
      };
      return;
    }

    // Track user message in conversation history once pre-checks succeed
    const history = this.getOrCreateHistory(sessionId);
    history.push({ role: 'user', content: message });

    const apiKey = useSubscription ? null : this.getApiKey();
    yield* this.runSdkTurn(sdk, apiKey, sessionId, message, workspacePath);
  }

  cancelCurrentAction(): void {
    const sessionId = this.activeSessionId;
    this.denyAllPermissions('Request was cancelled.');
    this.denyPendingQuestions('Request was cancelled.');
    if (sessionId !== null) {
      try {
        this.auditRepo.append(
          createAuditEntry(sessionId, 'session:cancelled', 'cancelled', 'User cancelled action'),
        );
      } catch (err: unknown) {
        console.error('[ClaudeSdkBackend] Failed to record cancellation audit:', err);
      }
    }
    this.abortController?.abort();
    // Fire-and-forget interrupt on the active query — ignore if already completed
    this.activeQuery?.interrupt().catch((err: unknown) => {
      console.debug('[SDK] Query interrupt failed (likely already completed):', err);
    });
  }

  /** Clear cached/persisted SDK session state and abort pending/active work for a workspace. */
  invalidateWorkspaceTrust(workspacePath: string): void {
    const target = tryRealpath(workspacePath);
    const revokedSessions = new Set<string>();
    for (const [sessionId, boundWorkspace] of this.sessionWorkspaces.entries()) {
      if (boundWorkspace === target || isSameOrWithin(target, boundWorkspace)) {
        revokedSessions.add(sessionId);
        this.sdkSessionIds.delete(sessionId);
        this.sdkSessionFingerprints.delete(sessionId);
        this.sessionHistory.delete(sessionId);
      }
    }
    if (revokedSessions.size === 0) {
      return;
    }
    this.denyQueuedRequestsForSessions(
      this.permissionQueue,
      revokedSessions,
      'Workspace trust was revoked.',
      () => {
        this.presentNextPermission();
      },
    );
    this.denyQueuedRequestsForSessions(
      this.questionQueue,
      revokedSessions,
      'Workspace trust was revoked.',
      () => {
        this.presentNextQuestion();
      },
    );
    if (this.activeSessionId !== null && revokedSessions.has(this.activeSessionId)) {
      this.abortController?.abort();
      this.activeQuery?.interrupt().catch((err: unknown) => {
        console.debug('[SDK] Query interrupt after trust revocation failed:', err);
      });
    }
    for (const sessionId of revokedSessions) {
      this.onSdkSessionContext?.(sessionId, null);
    }
  }

  /** Resolve the permission request matching `requestId`, then present the next one. */
  respondToConfirmation(approved: boolean, requestId: string): void {
    const current = this.permissionQueue[0];
    if (
      current === undefined ||
      typeof requestId !== 'string' ||
      requestId === '' ||
      current.requestId !== requestId
    ) {
      return;
    }
    this.permissionQueue.shift();
    if (approved) {
      try {
        this.recordToolAudit(
          current.sessionId,
          'agent:tool-approved',
          'success',
          'User approved tool action',
          current.toolName,
          current.input,
          { decisionSource: 'user' },
        );
      } catch {
        this.pushAuditFailureError();
        current.resolve({ behavior: 'deny', message: AUDIT_BLOCKED_MESSAGE, interrupt: true });
        this.presentNextPermission();
        return;
      }
      current.resolve({ behavior: 'allow', updatedInput: current.input });
    } else {
      try {
        this.recordToolAudit(
          current.sessionId,
          'agent:tool-denied',
          'cancelled',
          'User declined tool action',
          current.toolName,
          current.input,
          { decisionSource: 'user' },
        );
      } catch (err: unknown) {
        console.error('[ClaudeSdkBackend] Failed to record tool denial audit:', err);
      }
      current.resolve({
        behavior: 'deny',
        message: 'The user declined this action.',
        interrupt: true,
      });
    }
    this.presentNextPermission();
  }

  /** Resolve the pending AskUserQuestion request matching `requestId` with user-supplied answers. */
  respondToQuestions(answers: Record<string, string>, requestId: string): void {
    const pending = this.questionQueue[0];
    if (
      pending === undefined ||
      typeof requestId !== 'string' ||
      requestId === '' ||
      pending.requestId !== requestId
    ) {
      return;
    }
    this.questionQueue.shift();
    try {
      this.recordToolAudit(
        pending.sessionId,
        'agent:tool-approved',
        'success',
        'User answered assistant questions',
        'AskUserQuestion',
        pending.input,
        { decisionSource: 'user', answerCount: Object.keys(answers).length },
      );
    } catch {
      this.pushAuditFailureError();
      pending.resolve({ behavior: 'deny', message: AUDIT_BLOCKED_MESSAGE, interrupt: true });
      this.presentNextQuestion();
      return;
    }
    pending.resolve({ behavior: 'allow', updatedInput: { ...pending.input, answers } });
    this.presentNextQuestion();
  }

  private recordToolAudit(
    sessionId: string,
    actionType: string,
    outcome: 'success' | 'failure' | 'cancelled',
    userIntent: string,
    toolName: string,
    input: unknown,
    extra?: Record<string, unknown>,
  ): void {
    this.auditRepo.append(
      createAuditEntry(
        sessionId,
        actionType,
        outcome,
        userIntent,
        buildToolAuditDetails(toolName, input, extra),
      ),
    );
  }

  private pushAuditFailureError(): void {
    this.lastTurnError = 'audit_log_failed';
    this.injectedEvents.push({
      type: 'error',
      userMessage:
        "I couldn't save a safety record for that action, so I stopped it to keep things safe.",
      recoveryOptions: [
        { label: 'Try again', action: 'retry', description: 'Retry after checking disk access' },
      ],
    });
    this.wakeConsumer?.();
  }

  private denyQueuedRequestsForSessions(
    queue: Array<{ sessionId: string; resolve: (result: SdkPermissionResult) => void }>,
    sessionIds: ReadonlySet<string>,
    message: string,
    onHeadRemoved: () => void,
  ): void {
    const headWasRemoved = queue[0] !== undefined && sessionIds.has(queue[0].sessionId);
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const request = queue[i];
      if (request !== undefined && sessionIds.has(request.sessionId)) {
        queue.splice(i, 1);
        request.resolve({ behavior: 'deny', message, interrupt: true });
      }
    }
    if (headWasRemoved) {
      onHeadRemoved();
    }
  }

  private denyAllPermissions(message: string): void {
    const pending = this.permissionQueue.splice(0);
    for (const request of pending) {
      request.resolve({ behavior: 'deny', message, interrupt: true });
    }
  }

  private denyPendingQuestions(message: string): void {
    const pending = this.questionQueue.splice(0);
    for (const request of pending) {
      request.resolve({ behavior: 'deny', message, interrupt: true });
    }
  }

  /** Surface the head of the permission queue to the UI as a confirm-request. */
  private presentNextPermission(): void {
    const next = this.permissionQueue[0];
    if (next === undefined) return;
    this.injectedEvents.push({
      type: 'confirm-request',
      requestId: next.requestId,
      action: next.toolName,
      description: describeToolRequest(next.toolName, next.input),
    });
    this.wakeConsumer?.();
  }

  /** Surface the head of the question queue to the UI as a questions-requested event. */
  private presentNextQuestion(): void {
    const next = this.questionQueue[0];
    if (next === undefined) return;
    this.injectedEvents.push({
      type: 'questions-requested',
      requestId: next.requestId,
      questionSet: next.questionSet,
    });
    this.wakeConsumer?.();
  }

  /**
   * SDK permission callback for a query running in `workspacePath`. Read-only tools are
   * allowed when every path they touch resolves inside the workspace (fail-closed on audit
   * error); AskUserQuestion and ExitPlanMode emit native interactive events; everything else
   * goes to the user.
   */
  private createCanUseTool(workspacePath: string | undefined, sessionId: string): SdkCanUseTool {
    return (toolName, input, options) => {
      if (toolName === 'AskUserQuestion') {
        const questionSet = buildQuestionSetFromToolInput(input);
        if (questionSet.questions.length > 0) {
          return this.askQuestions(input, questionSet, options, sessionId);
        }
        return this.askUser(toolName, input, options, sessionId);
      }
      if (toolName === 'ExitPlanMode') {
        if (!options.signal.aborted) {
          const planMarkdown = typeof input['plan'] === 'string' ? input['plan'] : '';
          this.injectedEvents.push({ type: 'plan-proposed', planMarkdown });
          this.wakeConsumer?.();
        }
        return this.askUser(toolName, input, options, sessionId);
      }
      // Other tools are queued synchronously so prompts keep the SDK's request order.
      if (!READ_ONLY_TOOLS.has(toolName)) {
        return this.askUser(toolName, input, options, sessionId);
      }
      return isReadWithinWorkspace(toolName, input, workspacePath).then((inside) => {
        if (!inside) {
          return this.askUser(toolName, input, options, sessionId);
        }
        try {
          this.recordToolAudit(
            sessionId,
            'agent:tool-approved',
            'success',
            'Auto-allowed workspace read',
            toolName,
            input,
            { decisionSource: 'workspace-read' },
          );
        } catch {
          this.pushAuditFailureError();
          return {
            behavior: 'deny',
            message: AUDIT_BLOCKED_MESSAGE,
            interrupt: true,
          };
        }
        return { behavior: 'allow', updatedInput: input };
      });
    };
  }

  private askQuestions(
    input: Record<string, unknown>,
    questionSet: QuestionSet,
    { signal }: { signal: AbortSignal },
    sessionId: string,
  ): Promise<SdkPermissionResult> {
    return new Promise<SdkPermissionResult>((resolve) => {
      if (signal.aborted) {
        resolve({ behavior: 'deny', message: 'Request was cancelled.', interrupt: true });
        return;
      }
      const request: PendingQuestion = {
        requestId: crypto.randomUUID(),
        sessionId,
        input,
        questionSet,
        resolve,
      };
      this.questionQueue.push(request);
      signal.addEventListener(
        'abort',
        () => {
          const index = this.questionQueue.indexOf(request);
          if (index === -1) return;
          this.questionQueue.splice(index, 1);
          resolve({ behavior: 'deny', message: 'Request was cancelled.', interrupt: true });
          if (index === 0) {
            this.presentNextQuestion();
          }
        },
        { once: true },
      );
      if (this.questionQueue.length === 1) {
        this.presentNextQuestion();
      }
    });
  }

  /**
   * Surfaces a confirm-request to the UI and waits for the user's decision (delivered
   * through respondToConfirmation) before the tool runs.
   * Concurrent requests (parallel tool calls) are queued and presented one at a time.
   */
  private askUser(
    toolName: string,
    input: Record<string, unknown>,
    { signal }: { signal: AbortSignal },
    sessionId: string,
  ): Promise<SdkPermissionResult> {
    return new Promise<SdkPermissionResult>((resolve) => {
      if (signal.aborted) {
        resolve({ behavior: 'deny', message: 'Request was cancelled.', interrupt: true });
        return;
      }
      const request: PendingPermission = {
        requestId: crypto.randomUUID(),
        sessionId,
        toolName,
        input,
        resolve,
      };
      this.permissionQueue.push(request);
      signal.addEventListener(
        'abort',
        () => {
          const index = this.permissionQueue.indexOf(request);
          if (index === -1) return;
          this.permissionQueue.splice(index, 1);
          resolve({ behavior: 'deny', message: 'Request was cancelled.', interrupt: true });
          if (index === 0) {
            this.presentNextPermission();
          }
        },
        { once: true },
      );
      if (this.permissionQueue.length === 1) {
        this.presentNextPermission();
      }
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- will be async when resume uses SDK
  async *resumeSession(sessionId: string): AsyncIterable<AgentEvent> {
    const persistedContext =
      this.sdkSessionFingerprints.get(sessionId) ??
      (this.getSdkSessionContext !== undefined ? this.getSdkSessionContext(sessionId) : undefined);
    const hasInvalidatedContext =
      this.getSdkSessionContext !== undefined && persistedContext === null;
    const persistedSdkId = hasInvalidatedContext
      ? null
      : (this.sdkSessionIds.get(sessionId) ?? this.getSdkSessionId?.(sessionId) ?? null);
    if (persistedSdkId !== null) {
      this.sdkSessionIds.set(sessionId, persistedSdkId);
      if (!this.sessionHistory.has(sessionId)) {
        this.sessionHistory.set(sessionId, [
          { role: 'assistant', content: 'Resumed previous session.' },
        ]);
      }
    }
    const history = this.sessionHistory.get(sessionId);
    const turnCount = history?.length ?? 0;
    yield {
      type: 'text',
      content:
        turnCount > 0
          ? `Resuming session with ${String(turnCount)} previous messages. Where were we?`
          : 'Resuming session...',
    };
  }

  private async loadSdk(): Promise<SdkModule | null> {
    try {
      return (await import('@anthropic-ai/claude-agent-sdk')) as SdkModule;
    } catch {
      return null;
    }
  }

  private getOrCreateHistory(sessionId: string): ConversationTurn[] {
    let history = this.sessionHistory.get(sessionId);
    if (history === undefined) {
      history = [];
      this.sessionHistory.set(sessionId, history);
    }
    return history;
  }

  /**
   * Try to read the BMAD agent definition from a candidate directory.
   * Returns [agentContent, configContent] or null if agent file not found.
   * Each file must resolve inside `dir`, be a regular file and stay under the size cap.
   */
  private async tryLoadBmadFromDir(
    dir: string,
    relativePaths: readonly string[],
  ): Promise<{ agent: string; config: string | null } | null> {
    const candidatePaths = relativePaths.map((relPath) => path.join(dir, ...relPath.split('/')));
    const firstCandidatePath = candidatePaths[0];
    if (firstCandidatePath === undefined) {
      return null;
    }
    const configPath = path.join(dir, '_bmad', 'bmm', 'config.yaml');

    const [firstResult, configResult] = await Promise.allSettled([
      readContextFile(firstCandidatePath, dir),
      readContextFile(configPath, dir),
    ]);

    let agentContent: string | null = firstResult.status === 'fulfilled' ? firstResult.value : null;
    let resolvedAgentPath = firstCandidatePath;

    if (agentContent === null) {
      for (const candidatePath of candidatePaths.slice(1)) {
        const [result] = await Promise.allSettled([readContextFile(candidatePath, dir)]);
        if (result.status === 'fulfilled') {
          agentContent = result.value;
          resolvedAgentPath = candidatePath;
          break;
        }
      }
    }

    if (agentContent === null) {
      this.debugLog(`[SDK Debug] No BMAD agent found in ${candidatePaths.join(' or ')}`);
      return null;
    }

    this.debugLog(`[SDK Debug] Found BMAD agent at ${resolvedAgentPath}`);
    return {
      agent: agentContent,
      config: configResult.status === 'fulfilled' ? configResult.value : null,
    };
  }

  /**
   * Load the BMAD agent definition and config.
   * Checks the workspace first, then the bundled app assets (injected — e.g. Electron's
   * resources path when packaged), then falls back to process.cwd().
   * Replaces {project-root} placeholders with the resolved project path.
   */
  async loadBmadContext(workspacePath?: string): Promise<string | null> {
    const candidates: string[] = [];
    const addCandidate = (dir: string): void => {
      if (dir !== '' && !candidates.includes(dir)) {
        candidates.push(dir);
      }
    };
    const isWorkspaceTrusted =
      workspacePath !== undefined && this.getSettingSources(workspacePath).includes('project');
    if (isWorkspaceTrusted) {
      addCandidate(workspacePath);
    }
    const hasUntrustedWorkspace =
      !isWorkspaceTrusted && workspacePath !== undefined && workspacePath !== '';
    // Bundled assets are independent of the launch directory (packaged apps start with cwd '/')
    const bundledRoots = this.getBundledAssetRoots();
    for (const root of bundledRoots) {
      if (root === '') {
        continue;
      }
      if (hasUntrustedWorkspace && isSameOrWithin(workspacePath, root)) {
        continue;
      }
      addCandidate(root);
    }
    // Last resort: launch directory (only when no bundled roots are configured and it is not inside an untrusted workspace)
    if (bundledRoots.every((root) => root === '')) {
      const appRoot = process.cwd();
      const aliasesUntrustedWorkspace =
        hasUntrustedWorkspace && isSameOrWithin(workspacePath, appRoot);
      if (!aliasesUntrustedWorkspace) {
        addCandidate(appRoot);
      }
    }

    const primaryRelativePaths = [...getPersonaById(this.getPersonaId()).bmadAgentRelativePaths];
    const fallbackRelativePaths = getPersonaById('mary').bmadAgentRelativePaths.filter(
      (relPath) => !primaryRelativePaths.includes(relPath),
    );
    const pathGroups: ReadonlyArray<readonly string[]> =
      fallbackRelativePaths.length > 0
        ? [primaryRelativePaths, fallbackRelativePaths]
        : [primaryRelativePaths];

    let bmad: { agent: string; config: string | null } | null = null;
    let resolvedRoot = '';

    for (const relativePaths of pathGroups) {
      for (const candidate of candidates) {
        try {
          bmad = await this.tryLoadBmadFromDir(candidate, relativePaths);
          if (bmad !== null) {
            resolvedRoot = candidate;
            break;
          }
        } catch (err) {
          this.debugLog(
            `[SDK Debug] Error checking BMAD in ${candidate}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      if (bmad !== null) {
        break;
      }
    }

    if (bmad === null) {
      this.debugLog('[SDK Debug] No BMAD files found in any candidate directory');
      return null;
    }

    // Replace placeholders with actual values
    const userName = this.getUserName();
    const resolvePlaceholders = (text: string): string =>
      text
        .replace(/\{project-root\}/g, resolvedRoot)
        .replace(/^user_name:[ \t]*\S[^\r\n]*$/m, `user_name: ${userName}`);

    let context = `<bmad-agent-definition>\n${resolvePlaceholders(bmad.agent)}\n</bmad-agent-definition>`;
    if (bmad.config !== null) {
      context += `\n<bmad-config>\n${resolvePlaceholders(bmad.config)}\n</bmad-config>`;
    }

    this.debugLog(
      `[SDK Debug] Loaded BMAD context (${String(context.length)} chars) from ${resolvedRoot}`,
    );
    return context;
  }

  private isDebugEnabled(): boolean {
    const flag = process.env['TALKTERM_DEBUG_SDK'];
    return flag === '1' || flag === 'true';
  }

  private debugLog(label: string, payload?: unknown): void {
    if (!this.isDebugEnabled()) {
      return;
    }
    if (payload !== undefined) {
      console.log(label, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
    } else {
      console.log(label);
    }
  }

  private buildSdkEnv(apiKey: string | null): Record<string, string | undefined> {
    const env = { ...process.env };
    if (apiKey !== null) {
      env.ANTHROPIC_API_KEY = apiKey;
    } else {
      delete env.ANTHROPIC_API_KEY;
    }
    return env;
  }

  private buildAuditHooks(
    sessionId: string,
  ): Partial<
    Record<'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure', SdkHookCallbackMatcher[]>
  > {
    const resolveToolName = (hookInput: SdkHookInput): string =>
      typeof hookInput.tool_name === 'string' && hookInput.tool_name !== ''
        ? hookInput.tool_name
        : 'unknown';

    return {
      PreToolUse: [
        {
          onFailure: 'block',
          hooks: [
            // eslint-disable-next-line @typescript-eslint/require-await -- SDK HookCallback returns Promise
            async (hookInput) => {
              const toolName = resolveToolName(hookInput);
              // Fail-closed: report safety error, interrupt query, and rethrow so SDK onFailure: 'block' blocks execution.
              try {
                this.recordToolAudit(
                  sessionId,
                  'agent:tool-requested',
                  'success',
                  `Assistant requested ${toolName}`,
                  toolName,
                  hookInput.tool_input,
                );
              } catch (err: unknown) {
                this.pushAuditFailureError();
                void this.activeQuery?.interrupt().catch(() => undefined);
                throw err;
              }
              return { continue: true };
            },
          ],
        },
      ],
      PostToolUse: [
        {
          hooks: [
            // eslint-disable-next-line @typescript-eslint/require-await -- SDK HookCallback returns Promise
            async (hookInput) => {
              const toolName = resolveToolName(hookInput);
              try {
                this.recordToolAudit(
                  sessionId,
                  'agent:tool-completed',
                  'success',
                  `Assistant finished ${toolName}`,
                  toolName,
                  hookInput.tool_input,
                );
              } catch (err: unknown) {
                console.error('[ClaudeSdkBackend] Failed to record tool completion audit:', err);
              }
              return { continue: true };
            },
          ],
        },
      ],
      PostToolUseFailure: [
        {
          hooks: [
            // eslint-disable-next-line @typescript-eslint/require-await -- SDK HookCallback returns Promise
            async (hookInput) => {
              const toolName = resolveToolName(hookInput);
              try {
                this.recordToolAudit(
                  sessionId,
                  'agent:tool-failed',
                  'failure',
                  `Assistant tool ${toolName} failed`,
                  toolName,
                  hookInput.tool_input,
                );
              } catch (err: unknown) {
                console.error('[ClaudeSdkBackend] Failed to record tool failure audit:', err);
              }
              return { continue: true };
            },
          ],
        },
      ],
    };
  }

  private buildSdkOptions(
    apiKey: string | null,
    overrides: Partial<SdkQueryOptions> = {},
    bmadContext?: string | null,
    sessionId = 'session-init',
  ): SdkQueryOptions {
    const basePrompt =
      'You are loading a predefined agent and following its workflow. ' +
      'IMPORTANT: Do NOT use tools, create files, run commands, or take any actions ' +
      'unless the user explicitly asks you to. Ask clarifying questions instead of ' +
      'assuming intent. Keep responses conversational and concise.';

    // Include cross-session memory for personalization
    const memoryContext = this.getMemoryContext();
    let appendPrompt = basePrompt;
    if (bmadContext != null) {
      appendPrompt = `${bmadContext}\n\n${basePrompt}`;
    }
    if (memoryContext !== null) {
      appendPrompt = `${appendPrompt}\n\n<cross-session-memory>\n${memoryContext}\n</cross-session-memory>`;
    }

    const opts: SdkQueryOptions = {
      abortController: this.abortController ?? undefined,
      persistSession: true,
      env: this.buildSdkEnv(apiKey),
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: appendPrompt,
      },
      permissionMode: 'default',
      promptSuggestions: true,
      settingSources: [...this.getSettingSources(overrides.cwd)],
      ...(this.spawnClaudeCodeProcess !== undefined
        ? { spawnClaudeCodeProcess: this.spawnClaudeCodeProcess }
        : {}),
      hooks: this.buildAuditHooks(sessionId),
      canUseTool: this.createCanUseTool(overrides.cwd, sessionId),
      ...overrides,
    };
    if (this.getAuthMode() === 'claude-subscription') {
      opts.forceLoginMethod = 'claudeai';
    }
    return opts;
  }

  private async *runSdkSession(
    sdk: SdkModule,
    config: AgentSessionConfig,
    apiKey: string | null,
  ): AsyncIterable<AgentEvent> {
    const controller = this.abortController ?? new AbortController();
    this.abortController = controller;

    const settingSources = [...this.getSettingSources(config.workspacePath)];
    const isWorkspaceTrusted = config.workspacePath !== '' && settingSources.includes('project');
    const bmadContext = await this.loadBmadContext(config.workspacePath);
    if (controller.signal.aborted) {
      yield { type: 'complete', summary: 'Cancelled by user' };
      return;
    }
    const initSessionId =
      config.sessionId !== undefined && config.sessionId !== '' ? config.sessionId : 'session-init';
    if (config.workspacePath !== '') {
      this.sessionWorkspaces.set(initSessionId, tryRealpath(config.workspacePath));
    }
    const contextFingerprint = computeTrustBmadFingerprint(
      isWorkspaceTrusted,
      settingSources,
      bmadContext,
    );
    this.sdkSessionFingerprints.set(initSessionId, contextFingerprint);
    if (initSessionId !== 'session-init') {
      this.onSdkSessionContext?.(initSessionId, contextFingerprint);
    }
    const prompt = 'Hello — I just opened a new session. Please introduce yourself briefly.';
    const options = this.buildSdkOptions(
      apiKey,
      {
        cwd: config.workspacePath,
        maxTurns: 1,
        maxBudgetUsd: config.maxBudgetUsd,
        allowedTools: [],
        settingSources,
      },
      bmadContext,
      initSessionId,
    );

    this.debugLog('[SDK Debug] startSession query()', {
      prompt: '[redacted]',
      options: { ...options, env: '[redacted]', abortController: '[AbortController]' },
    });

    const queryObj = sdk.query({ prompt, options });

    this.activeQuery = queryObj;
    this.activeSessionId = initSessionId;
    try {
      yield* this.consumeSdkStream(queryObj, initSessionId);
    } finally {
      this.activeQuery = null;
      if (this.activeSessionId === initSessionId) {
        this.activeSessionId = null;
      }
    }
  }

  private async *runSdkTurn(
    sdk: SdkModule,
    apiKey: string | null,
    sessionId: string,
    message: string,
    workspacePath?: string,
  ): AsyncIterable<AgentEvent> {
    const maxRetries = 3;
    const initialController = this.abortController ?? new AbortController();
    this.abortController = initialController;
    const settingSources = [...this.getSettingSources(workspacePath)];
    const isWorkspaceTrusted =
      workspacePath !== undefined && workspacePath !== '' && settingSources.includes('project');
    const bmadContext = await this.loadBmadContext(workspacePath);
    if (initialController.signal.aborted) {
      yield { type: 'complete', summary: 'Cancelled by user' };
      return;
    }
    if (workspacePath !== undefined && workspacePath !== '') {
      this.sessionWorkspaces.set(sessionId, tryRealpath(workspacePath));
    }
    const contextFingerprint = computeTrustBmadFingerprint(
      isWorkspaceTrusted,
      settingSources,
      bmadContext,
    );
    const prevFingerprint =
      this.sdkSessionFingerprints.get(sessionId) ??
      (this.getSdkSessionContext !== undefined ? this.getSdkSessionContext(sessionId) : undefined);
    let persistedSdkId =
      this.sdkSessionIds.get(sessionId) ?? this.getSdkSessionId?.(sessionId) ?? null;
    const contextChanged = prevFingerprint !== undefined && prevFingerprint !== contextFingerprint;
    if (persistedSdkId !== null && contextChanged) {
      persistedSdkId = null;
      this.sdkSessionIds.delete(sessionId);
      this.sdkSessionFingerprints.delete(sessionId);
      this.sessionHistory.delete(sessionId);
      this.onSdkSessionContext?.(sessionId, null);
    }
    if (persistedSdkId !== null) {
      this.sdkSessionIds.set(sessionId, persistedSdkId);
    }
    this.sdkSessionFingerprints.set(sessionId, contextFingerprint);
    if (sessionId !== 'session-init') {
      this.onSdkSessionContext?.(sessionId, contextFingerprint);
    }
    let resumeFailed = false;
    this.activeSessionId = sessionId;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
          this.abortController = new AbortController();
        }
        this.lastTurnError = '';

        const useContinue = persistedSdkId !== null && !resumeFailed;
        const options = this.buildSdkOptions(
          apiKey,
          {
            cwd: workspacePath,
            maxTurns: 25,
            maxBudgetUsd: 1.0,
            continue: useContinue,
            ...(persistedSdkId !== null && !resumeFailed ? { resume: persistedSdkId } : {}),
            settingSources,
          },
          bmadContext,
          sessionId,
        );

        this.debugLog(
          `[SDK Debug] sendMessage query() attempt=${String(attempt + 1)}/${String(maxRetries + 1)}`,
          {
            prompt: '[redacted]',
            sessionId,
            continue: useContinue,
            options: { ...options, env: '[redacted]', abortController: '[AbortController]' },
          },
        );

        const queryObj = sdk.query({ prompt: message, options });
        this.activeQuery = queryObj;

        let hadError = false;
        let hadToolActivity = false;
        for await (const event of this.consumeSdkStream(queryObj, sessionId)) {
          if (event.type === 'tool-call' || event.type === 'progress') {
            hadToolActivity = true;
          }
          const isNonRetryable =
            this.lastTurnError === 'error_max_budget_usd' ||
            this.lastTurnError === 'audit_log_failed' ||
            this.lastTurnError === 'session_writes_lost' ||
            this.lastTurnError.includes('onFailure') ||
            this.lastTurnError.includes('did not register your hooks');
          if (
            event.type === 'error' &&
            attempt < maxRetries &&
            !hadToolActivity &&
            !isNonRetryable &&
            !this.abortController.signal.aborted
          ) {
            // Swallow transient pre-tool error and retry; only drop resume context on confirmed resume failures
            hadError = true;
            if (this.isResumeFailure(this.lastTurnError)) {
              resumeFailed = true;
            }
            console.warn(
              `[SDK Debug] Error on attempt ${String(attempt + 1)}, retrying...`,
              event.userMessage,
            );
            yield {
              type: 'progress',
              step: `Retrying (${String(attempt + 1)}/${String(maxRetries)})...`,
              status: 'in-progress',
            };
            break;
          }
          yield event;
        }

        this.activeQuery = null;
        if (!hadError || this.abortController.signal.aborted) {
          return;
        }
      }
    } finally {
      this.activeQuery = null;
      if (this.activeSessionId === sessionId) {
        this.activeSessionId = null;
      }
    }
  }

  private isResumeFailure(rawError: string): boolean {
    return /\b(?:resume|session|conversation)\b.*\b(?:not found|invalid|missing|expired|no such)\b|\b(?:no conversation|not found|invalid|no such)\b.*\b(?:resume|session|conversation)\b/i.test(
      rawError,
    );
  }

  /**
   * Consume the SDK's async generator and map each message to domain AgentEvents.
   * This is the anti-corruption layer boundary.
   */
  private async *consumeSdkStream(
    queryStream: AsyncGenerator<SdkMessage, void>,
    sessionId: string,
  ): AsyncIterable<AgentEvent> {
    // Manual iteration (instead of for-await) so permission prompts raised by canUseTool
    // can be delivered while the SDK stream is blocked waiting on the user's decision.
    const iterator = queryStream[Symbol.asyncIterator]();
    let nextMessage: Promise<IteratorResult<SdkMessage, void>> | null = null;
    try {
      nextMessage = iterator.next();
      for (;;) {
        // Deliver events raised outside the SDK stream (permission prompts) first.
        let injected = this.injectedEvents.shift();
        while (injected !== undefined) {
          yield injected;
          injected = this.injectedEvents.shift();
        }

        const woken = new Promise<'woken'>((resolve) => {
          this.wakeConsumer = (): void => {
            resolve('woken');
          };
        });
        const result = await Promise.race([nextMessage, woken]);
        this.wakeConsumer = null;
        if (result === 'woken') continue;
        if (result.done === true) break;
        nextMessage = iterator.next();
        const msg = result.value;

        if (this.abortController?.signal.aborted === true) {
          yield { type: 'complete', summary: 'Cancelled by user' };
          return;
        }

        if (
          typeof msg.session_id === 'string' &&
          msg.session_id !== '' &&
          sessionId !== 'session-init' &&
          this.sdkSessionIds.get(sessionId) !== msg.session_id
        ) {
          this.sdkSessionIds.set(sessionId, msg.session_id);
          this.onSdkSessionId?.(sessionId, msg.session_id);
        }

        const subtype = (msg as { subtype?: string }).subtype;
        const msgType = subtype !== undefined ? `${msg.type}:${subtype}` : msg.type;
        this.debugLog(`[SDK Debug] ← ${msgType}`, { type: msg.type, session_id: msg.session_id });
        const events = this.mapSdkMessage(msg, sessionId);
        for (const event of events) {
          this.debugLog(`[SDK Debug] → UI event: ${event.type}`, { type: event.type });
          yield event;
        }
      }
    } catch (err: unknown) {
      if (this.abortController?.signal.aborted === true) {
        yield { type: 'complete', summary: 'Cancelled by user' };
        return;
      }
      const errMessage = err instanceof Error ? err.message : String(err);
      if (this.lastTurnError !== 'audit_log_failed') {
        this.lastTurnError = errMessage;
      }
      console.error('[ClaudeSdkBackend] SDK error:', errMessage);
      const category = classifyError(err);
      yield {
        type: 'error',
        userMessage: createUserFriendlyMessage(category),
        recoveryOptions: recoveryOptionsForCategory(category),
      };
    } finally {
      this.wakeConsumer = null;
      // Avoid unhandled rejections from a prefetched message and close the SDK stream
      // when the consumer stops early (cancel, retry).
      nextMessage?.catch(() => undefined);
      iterator.return(undefined).catch(() => undefined);
    }
  }

  /**
   * Map a single SDK message to zero or more domain AgentEvents.
   * SDK types stay on this side of the boundary — only AgentEvents cross out.
   */
  private mapSdkMessage(msg: SdkMessage, sessionId: string): AgentEvent[] {
    switch (msg.type) {
      case 'assistant':
        return this.mapAssistantMessage(msg as SdkAssistantMessage, sessionId);
      case 'result':
        return this.mapResultMessage(msg as SdkResultSuccess | SdkResultError, sessionId);
      case 'tool_use_summary': {
        const summary = msg as SdkToolUseSummaryMessage;
        return [{ type: 'progress', step: summary.summary, status: 'completed' }];
      }
      case 'tool_progress': {
        const progress = msg as SdkToolProgressMessage;
        return [
          { type: 'progress', step: `Running ${progress.tool_name}...`, status: 'in-progress' },
        ];
      }
      case 'auth_status': {
        const authMsg = msg as SdkAuthStatusMessage;
        const authText = authMsg.error ?? authMsg.output.join(' ');
        if (authText.trim() !== '') {
          return [{ type: 'auth-status', message: authText }];
        }
        return [];
      }
      case 'prompt_suggestion': {
        const sugMsg = msg as SdkPromptSuggestionMessage;
        return [{ type: 'suggestion', suggestions: [sugMsg.suggestion] }];
      }
      default:
        return this.mapDefaultMessage(msg);
    }
  }

  private mapAssistantMessage(msg: SdkAssistantMessage, sessionId: string): AgentEvent[] {
    if (msg.error !== undefined) {
      if (this.lastTurnError !== 'audit_log_failed') {
        this.lastTurnError = msg.error;
      }
      const rawCategory = classifyError(msg.error);
      const category = rawCategory === 'unknown' ? 'sdk-error' : rawCategory;
      return [
        {
          type: 'error',
          userMessage: createUserFriendlyMessage(category),
          recoveryOptions: recoveryOptionsForCategory(category),
        },
      ];
    }
    return msg.message.content.flatMap((block) => this.mapAssistantContentBlock(block, sessionId));
  }

  private mapAssistantContentBlock(block: SdkContentBlock, sessionId: string): AgentEvent[] {
    if (block.type === 'text') {
      const textBlock = block as { type: 'text'; text: string };
      if (textBlock.text.trim() === '') return [];
      const history = this.getOrCreateHistory(sessionId);
      history.push({ role: 'assistant', content: textBlock.text });
      try {
        this.auditRepo.append(
          createAuditEntry(sessionId, 'agent:response', 'success', 'Agent sent a response', {
            charLength: textBlock.text.length,
          }),
        );
      } catch {
        // Audit failure is non-fatal
      }
      return [{ type: 'text', content: textBlock.text }];
    }
    if (block.type === 'tool_use') {
      // Approval for write/execute tools is requested via the SDK canUseTool callback,
      // which blocks the tool until the user responds — no confirm prompt is emitted here.
      const toolBlock = block as { type: 'tool_use'; name: string; input: Record<string, unknown> };
      return [{ type: 'tool-call', toolName: toolBlock.name, toolInput: toolBlock.input }];
    }
    if (block.type === 'thinking') {
      const thinkBlock = block as { type: 'thinking'; thinking: string };
      const truncated =
        thinkBlock.thinking.length > 100
          ? `${thinkBlock.thinking.slice(0, 100)}...`
          : thinkBlock.thinking;
      return [{ type: 'thinking', summary: truncated }];
    }
    if (block.type === 'tool_result') {
      const resultBlock = block as {
        type: 'tool_result';
        tool_use_id: string;
        content: string;
        is_error?: boolean;
      };
      if (resultBlock.is_error === true) {
        return [{ type: 'progress', step: 'A tool step encountered an issue', status: 'failed' }];
      }
      const preview =
        resultBlock.content.length > 80
          ? `${resultBlock.content.slice(0, 80)}...`
          : resultBlock.content;
      if (preview.trim() === '') return [];
      return [{ type: 'progress', step: preview, status: 'completed' }];
    }
    return [];
  }

  private mapResultMessage(
    msg: SdkResultSuccess | SdkResultError,
    sessionId: string,
  ): AgentEvent[] {
    const expiryEvents = buildCredentialExpiryEvents(msg.credential_expires_at);
    if (msg.subtype === 'success') {
      const success = msg as SdkResultSuccess;
      return [
        ...expiryEvents,
        { type: 'complete', summary: success.result !== '' ? success.result : 'Task completed' },
      ];
    }
    if (msg.subtype === 'error_max_turns') {
      return [
        ...expiryEvents,
        {
          type: 'error',
          userMessage:
            "I've reached the maximum number of steps for this request. Try breaking it into smaller parts.",
          recoveryOptions: [
            { label: 'Try again', action: 'retry', description: 'Retry with a simpler request' },
          ],
        },
      ];
    }
    if (msg.subtype === 'error_max_budget_usd') {
      this.lastTurnError = 'error_max_budget_usd';
      try {
        this.auditRepo.append(
          createAuditEntry(
            sessionId,
            'agent:budget-stopped',
            'failure',
            'Stopped after reaching the session cost budget',
          ),
        );
      } catch (err: unknown) {
        console.error('[ClaudeSdkBackend] Failed to record budget-stop audit:', err);
      }
      return [
        ...expiryEvents,
        {
          type: 'error',
          userMessage: "This request exceeded the cost budget. Let's try a simpler approach.",
          recoveryOptions: [
            { label: 'Try again', action: 'retry', description: 'Retry with a simpler request' },
          ],
        },
      ];
    }
    const error = msg as SdkResultError;
    const rawDetail = error.errors?.join('; ') ?? '';
    if (this.lastTurnError !== 'audit_log_failed') {
      this.lastTurnError = rawDetail;
    }
    const category = classifyError(new Error(rawDetail));
    return [
      ...expiryEvents,
      {
        type: 'error',
        userMessage: createUserFriendlyMessage(category),
        recoveryOptions: recoveryOptionsForCategory(category),
      },
    ];
  }

  // Note: `user` type messages are SDK-internal (turn confirmations) — intentionally not mapped.
  private mapDefaultMessage(msg: SdkMessage): AgentEvent[] {
    if (msg.type === 'rate_limit_event') {
      console.warn('[ClaudeSdkBackend] Rate limited — SDK is waiting');
      return [{ type: 'progress', step: 'Waiting for API availability...', status: 'in-progress' }];
    }
    if (msg.type === 'system') {
      return this.mapSystemMessage(
        msg as {
          type: 'system';
          subtype?: string;
          description?: string;
          status?: string;
          summary?: string;
          last_tool_name?: string;
        },
      );
    }
    return [];
  }

  private mapSystemMessage(sysMsg: {
    type: 'system';
    subtype?: string;
    description?: string;
    status?: string;
    summary?: string;
    last_tool_name?: string;
  }): AgentEvent[] {
    if (sysMsg.subtype === 'task_started') {
      return [
        { type: 'progress', step: sysMsg.description ?? 'Processing...', status: 'in-progress' },
      ];
    }
    if (sysMsg.subtype === 'task_notification') {
      const taskStatus = sysMsg.status ?? 'completed';
      if (taskStatus === 'completed') {
        return [
          {
            type: 'progress',
            step: sysMsg.summary ?? 'Task completed',
            status: 'completed',
          },
        ];
      }
      return [
        {
          type: 'progress',
          step: sysMsg.summary ?? 'A background task did not complete successfully.',
          status: 'failed',
        },
      ];
    }
    if (sysMsg.subtype === 'task_progress' && sysMsg.last_tool_name !== undefined) {
      return [{ type: 'tool-call', toolName: sysMsg.last_tool_name, toolInput: {} }];
    }
    if (sysMsg.subtype === 'session_writes_lost') {
      this.lastTurnError = 'session_writes_lost';
      return [
        {
          type: 'error',
          userMessage:
            "Your disk appears to be full, so recent session progress couldn't be saved. Free up some disk space and try again.",
          recoveryOptions: [
            { label: 'Try again', action: 'retry', description: 'Retry after freeing disk space' },
          ],
        },
      ];
    }
    if (sysMsg.subtype === 'api_retry') {
      // Silent — SDK handles retries internally. Log only.
      console.log('[ClaudeSdkBackend] SDK API retry:', JSON.stringify(sysMsg));
    }
    // session_state_changed, compact_boundary, files_persisted, hooks — log only
    return [];
  }
}
