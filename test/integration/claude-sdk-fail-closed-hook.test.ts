import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  ClaudeSdkBackend,
  type ClaudeCodeProcessSpawner,
  type ClaudeCodeSpawnedProcess,
} from '../../src/main/agent/claude-sdk-backend';
import {
  initializeDatabase,
  type Database as DatabaseInterface,
} from '../../src/main/storage/database-initializer';
import { SqliteAuditRepository } from '../../src/main/storage/sqlite-audit-repository';
import { SqliteSessionRepository } from '../../src/main/storage/sqlite-session-repository';
import type { AgentEvent } from '../../src/shared/types/domain/agent-event';
import { createSession } from '../../src/shared/types/domain/session';

interface ControlMessage {
  type?: string;
  request_id?: string;
  request?: {
    subtype?: string;
    hooks?: {
      PreToolUse?: Array<{ hookCallbackIds?: string[]; onFailure?: string }>;
    };
  };
  response?: {
    subtype?: string;
    request_id?: string;
    error?: string;
    response?: {
      behavior?: string;
      message?: string;
      interrupt?: boolean;
    };
  };
}

function createFakeCliSpawner(options: {
  hookOnFailureSupported: boolean;
  onUserMessage: (ctx: {
    send: (msg: Record<string, unknown>) => void;
    preToolUseCallbackId: string | undefined;
    kill: () => void;
  }) => void;
  onControlResponse?: (
    msg: ControlMessage,
    ctx: { send: (payload: Record<string, unknown>) => void; kill: () => void },
  ) => void;
  onInterrupt?: () => void;
}): {
  spawner: ClaudeCodeProcessSpawner;
  seenInitializeHooks: Array<{ onFailure?: string; hookCallbackIds?: string[] }>;
  getUserPromptCount: () => number;
  getInterruptCount: () => number;
  getSpawnCount: () => number;
} {
  const seenInitializeHooks: Array<{ onFailure?: string; hookCallbackIds?: string[] }> = [];
  let userPromptCount = 0;
  let interruptCount = 0;
  let spawnCount = 0;

  const spawner: ClaudeCodeProcessSpawner = () => {
    spawnCount += 1;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let preToolUseCallbackId: string | undefined;
    const emitter = new EventEmitter();
    const proc: ClaudeCodeSpawnedProcess = {
      stdin,
      stdout,
      killed: false,
      exitCode: null,
      signalCode: null,
      kill(): boolean {
        if (proc.killed) {
          return true;
        }
        (proc as { killed: boolean }).killed = true;
        (proc as { exitCode: number | null }).exitCode = 0;
        stdout.end();
        emitter.emit('exit', 0, null);
        return true;
      },
      on: (event, listener) => {
        emitter.on(event, listener);
      },
      once: (event, listener) => {
        emitter.once(event, listener);
      },
      off: (event, listener) => {
        emitter.off(event, listener);
      },
    };

    const send = (payload: Record<string, unknown>): void => {
      if (!proc.killed) {
        stdout.write(`${JSON.stringify(payload)}\n`);
      }
    };

    let buffer = '';
    stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line !== '') {
          const msg = JSON.parse(line) as ControlMessage;
          if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
            const matchers = msg.request.hooks?.PreToolUse ?? [];
            seenInitializeHooks.push(...matchers);
            preToolUseCallbackId = matchers[0]?.hookCallbackIds?.[0];
            send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: msg.request_id,
                response: {
                  hooks_applied: true,
                  hook_on_failure_supported: options.hookOnFailureSupported,
                  commands: [],
                  output_style: 'default',
                  available_output_styles: ['default'],
                  models: [],
                  account: {},
                },
              },
            });
          } else if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
            interruptCount += 1;
            options.onInterrupt?.();
            send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: msg.request_id,
                response: {},
              },
            });
          } else if (msg.type === 'user') {
            userPromptCount += 1;
            options.onUserMessage({
              send,
              preToolUseCallbackId,
              kill: () => {
                proc.kill('SIGTERM');
              },
            });
          } else if (msg.type === 'control_response') {
            options.onControlResponse?.(msg, {
              send,
              kill: () => {
                proc.kill('SIGTERM');
              },
            });
          }
        }
        newlineIndex = buffer.indexOf('\n');
      }
    });

    return proc;
  };

  return {
    spawner,
    seenInitializeHooks,
    getUserPromptCount: () => userPromptCount,
    getInterruptCount: () => interruptCount,
    getSpawnCount: () => spawnCount,
  };
}

describe('ClaudeSdkBackend fail-closed hooks against real unmocked Claude Agent SDK', () => {
  it('blocks tool execution via real SDK hook_callback error response when PreToolUse audit fails', async () => {
    let toolExecuted = false;
    let hookResponse: ControlMessage['response'] | undefined;
    let finishTurn: (() => void) | undefined;
    let interruptSeen = false;

    const fakeCli = createFakeCliSpawner({
      hookOnFailureSupported: true,
      onUserMessage: ({ send, preToolUseCallbackId }) => {
        send({
          type: 'control_request',
          request_id: 'cli-pre-hook-1',
          request: {
            subtype: 'hook_callback',
            callback_id: preToolUseCallbackId,
            input: {
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              tool_input: { command: 'API_KEY=sk-secret rm -rf /tmp/x' },
              session_id: 'sdk-real-1',
            },
            tool_use_id: 'tu-1',
          },
        });
      },
      onInterrupt: () => {
        interruptSeen = true;
        if (hookResponse !== undefined) {
          finishTurn?.();
        }
      },
      onControlResponse: (msg, { send, kill }) => {
        if (msg.response?.request_id === 'cli-pre-hook-1') {
          hookResponse = msg.response;
          // Mirror real CLI onFailure: 'block': only execute tool on non-error response.
          if (msg.response.subtype !== 'error') {
            toolExecuted = true;
          }
          finishTurn = () => {
            send({
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              duration_ms: 1,
              duration_api_ms: 0,
              num_turns: 1,
              session_id: 'sdk-real-1',
              total_cost_usd: 0,
              usage: { input_tokens: 0, output_tokens: 0 },
              errors: ['Blocked by PreToolUse hook'],
            });
            kill();
          };
          if (interruptSeen) {
            finishTurn();
          }
        }
      },
    });

    const auditRepo = {
      append: vi.fn((entry: { actionType: string }) => {
        if (entry.actionType === 'agent:tool-requested') {
          throw new Error('disk full');
        }
      }),
      findBySession: vi.fn(() => []),
      findByDateRange: vi.fn(() => []),
    };

    const backend = new ClaudeSdkBackend(
      auditRepo,
      () => 'sk-ant-test',
      () => 'api-key',
      () => 'User',
      () => null,
      undefined,
      undefined,
      () => [],
      () => [],
      () => 'mary',
      fakeCli.spawner,
    );

    const events: AgentEvent[] = [];
    for await (const event of backend.sendMessage('s-real-hook', 'run bash')) {
      events.push(event);
    }

    expect(fakeCli.seenInitializeHooks[0]?.onFailure).toBe('block');
    expect(hookResponse?.subtype).toBe('error');
    expect(hookResponse?.error).toContain('disk full');
    expect(toolExecuted).toBe(false);
    expect(fakeCli.getSpawnCount()).toBe(1);
    expect(fakeCli.getInterruptCount()).toBeGreaterThanOrEqual(1);
    expect(
      events.some(
        (event) =>
          event.type === 'error' && event.userMessage.includes("couldn't save a safety record"),
      ),
    ).toBe(true);
  });

  it('refuses session startup before sending prompt when CLI lacks onFailure: block support', async () => {
    const fakeCli = createFakeCliSpawner({
      hookOnFailureSupported: false,
      onUserMessage: () => {
        // Must never be reached when initialize rejects unsupported onFailure: 'block'.
      },
    });

    const auditRepo = {
      append: vi.fn(),
      findBySession: vi.fn(() => []),
      findByDateRange: vi.fn(() => []),
    };

    const backend = new ClaudeSdkBackend(
      auditRepo,
      () => 'sk-ant-test',
      () => 'api-key',
      () => 'User',
      () => null,
      undefined,
      undefined,
      () => [],
      () => [],
      () => 'mary',
      fakeCli.spawner,
    );

    const events: AgentEvent[] = [];
    for await (const event of backend.sendMessage('s-old-cli', 'hello')) {
      events.push(event);
    }

    expect(fakeCli.getUserPromptCount()).toBe(0);
    expect(fakeCli.getSpawnCount()).toBe(1);
    expect(events.some((event) => event.type === 'error')).toBe(true);
    for (const event of events) {
      if (event.type === 'error') {
        expect(event.userMessage).not.toContain('hook_on_failure_supported');
        expect(event.userMessage).not.toContain('onFailure');
      }
    }
  });

  it('redacts raw Bash commands in real SQLite audit log and fails closed when approval audit fails', async () => {
    const db = new Database(':memory:') as unknown as DatabaseInterface;
    initializeDatabase(db);
    const auditRepo = new SqliteAuditRepository(db);
    const sessionRepo = new SqliteSessionRepository(db);
    const session = createSession('/tmp/real-sdk-ws', 'mary');
    sessionRepo.save(session);

    let firstDecision: ControlMessage['response'] | undefined;
    let secondDecision: ControlMessage['response'] | undefined;
    let entriesBeforeClose: ReturnType<SqliteAuditRepository['findBySession']> = [];

    const fakeCli = createFakeCliSpawner({
      hookOnFailureSupported: true,
      onUserMessage: ({ send, preToolUseCallbackId }) => {
        send({
          type: 'control_request',
          request_id: 'cli-pre-1',
          request: {
            subtype: 'hook_callback',
            callback_id: preToolUseCallbackId,
            input: {
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              tool_input: {
                command: 'ANTHROPIC_API_KEY=sk-live-secret curl https://example.com',
              },
              session_id: 'sdk-real-db',
            },
            tool_use_id: 'tu-bash-1',
          },
        });
      },
      onControlResponse: (msg, { send, kill }) => {
        if (msg.response?.request_id === 'cli-pre-1') {
          send({
            type: 'control_request',
            request_id: 'cli-perm-1',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Bash',
              input: {
                command: 'ANTHROPIC_API_KEY=sk-live-secret curl https://example.com',
              },
              tool_use_id: 'tu-bash-1',
            },
          });
        } else if (msg.response?.request_id === 'cli-perm-1') {
          firstDecision = msg.response;
          entriesBeforeClose = auditRepo.findBySession(session.id);
          // Close SQLite before the second user approval so the real SDK receives fail-closed deny.
          db.close();
          send({
            type: 'control_request',
            request_id: 'cli-perm-2',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Write',
              input: { file_path: '/tmp/real-sdk-ws/file.txt' },
              tool_use_id: 'tu-write-2',
            },
          });
        } else if (msg.response?.request_id === 'cli-perm-2') {
          secondDecision = msg.response;
          send({
            type: 'result',
            subtype: 'success',
            result: 'done',
            is_error: false,
            duration_ms: 1,
            duration_api_ms: 0,
            num_turns: 1,
            session_id: 'sdk-real-db',
            total_cost_usd: 0,
            usage: { input_tokens: 0, output_tokens: 0 },
          });
          kill();
        }
      },
    });

    const backend = new ClaudeSdkBackend(
      auditRepo,
      () => 'sk-ant-test',
      () => 'api-key',
      () => 'User',
      () => null,
      undefined,
      undefined,
      () => [],
      () => [],
      () => 'mary',
      fakeCli.spawner,
    );

    const events: AgentEvent[] = [];
    for await (const event of backend.sendMessage(session.id, 'run command')) {
      events.push(event);
      if (event.type === 'confirm-request') {
        backend.respondToConfirmation(true, event.requestId);
      }
    }

    expect(firstDecision?.response?.behavior).toBe('allow');
    expect(secondDecision?.response).toMatchObject({
      behavior: 'deny',
      message: 'Audit logging failed; action blocked for safety.',
      interrupt: true,
    });
    const serialized = JSON.stringify(entriesBeforeClose);
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('curl https://example.com');
    const requestedEntry = entriesBeforeClose.find((e) => e.actionType === 'agent:tool-requested');
    const approvedEntry = entriesBeforeClose.find((e) => e.actionType === 'agent:tool-approved');
    expect(requestedEntry?.details).toEqual({ toolName: 'Bash' });
    expect(approvedEntry?.details).toEqual({ toolName: 'Bash', decisionSource: 'user' });
    expect(
      events.some(
        (event) =>
          event.type === 'error' && event.userMessage.includes("couldn't save a safety record"),
      ),
    ).toBe(true);
    expect(fakeCli.getSpawnCount()).toBe(1);
  });
});
