/* eslint-disable @typescript-eslint/unbound-method -- vi.fn() mocks */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AgentEvent } from '../../shared/types/domain/agent-event';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import { ClaudeSdkBackend } from './claude-sdk-backend';
import { readContextFile } from './workspace-files';

vi.mock('./workspace-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workspace-files')>()),
  readContextFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
}));

function createMockAuditRepo(): AuditRepository {
  return {
    append: vi.fn(),
    findBySession: vi.fn().mockReturnValue([]),
    findByDateRange: vi.fn().mockReturnValue([]),
  };
}

async function collectEvents(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

/**
 * Create an async generator that yields the given SDK messages.
 * Mimics the SDK's query() return type.
 */
function createMockSdkQuery(
  messages: Array<Record<string, unknown>>,
): AsyncGenerator<Record<string, unknown>, void> & { interrupt: () => Promise<void> } {
  // eslint-disable-next-line @typescript-eslint/require-await -- yields synchronously from array
  async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
    for (const msg of messages) {
      yield msg;
    }
  }
  const generator = gen() as AsyncGenerator<Record<string, unknown>, void> & {
    interrupt: () => Promise<void>;
  };
  generator.interrupt = vi.fn().mockResolvedValue(undefined);
  return generator;
}

/**
 * Mock the SDK module. Returns a spy on query() so tests can assert
 * that the SDK was actually called with correct parameters.
 */
function mockSdkModule(messages: Array<Record<string, unknown>>): {
  query: ReturnType<typeof vi.fn>;
} {
  const querySpy = vi.fn().mockImplementation(() => createMockSdkQuery(messages));
  return { query: querySpy };
}

/**
 * Install the SDK mock so dynamic import('@anthropic-ai/claude-agent-sdk') resolves it.
 */
function installSdkMock(sdkMock: { query: ReturnType<typeof vi.fn> }): void {
  vi.doMock('@anthropic-ai/claude-agent-sdk', () => sdkMock);
}

function clearSdkMock(): void {
  vi.doUnmock('@anthropic-ai/claude-agent-sdk');
}

describe('ClaudeSdkBackend', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearSdkMock();
    // Reset loader mock to reject by default (no BMAD files)
    vi.mocked(readContextFile).mockRejectedValue(new Error('ENOENT'));
  });

  describe('startSession', () => {
    it('yields error when no API key is provided', async () => {
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => null);
      const events = await collectEvents(
        backend.startSession({ workspacePath: '/tmp', apiKey: '' }),
      );
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('error');
      if (events[0]?.type === 'error') {
        expect(events[0].recoveryOptions[0]?.action).toBe('setup-key');
      }
    });

    it('calls SDK query() with correct options when API key is present', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello from Claude!' }] },
          session_id: 'sess-1',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Session started',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-1',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(
        backend.startSession({ workspacePath: '/tmp/project', apiKey: 'sk-ant-test-key' }),
      );

      // SDK query() was called
      expect(sdkMock.query).toHaveBeenCalledTimes(1);
      const callArgs = sdkMock.query.mock.calls[0] as [
        { prompt: string; options: Record<string, unknown> },
      ];
      expect(callArgs[0].options).toMatchObject({
        cwd: '/tmp/project',
        persistSession: true,
      });
      expect(callArgs[0].options.env).toMatchObject({
        ANTHROPIC_API_KEY: 'sk-ant-test-key',
      });

      // Events were mapped correctly
      const textEvents = events.filter((e) => e.type === 'text');
      expect(textEvents).toHaveLength(1);
      if (textEvents[0]?.type === 'text') {
        expect(textEvents[0].content).toBe('Hello from Claude!');
      }

      const completeEvents = events.filter((e) => e.type === 'complete');
      expect(completeEvents).toHaveLength(1);
    });

    it('associates greeting SDK session_id and assistant turn with config.sessionId for subsequent turns', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello! How can I help?' }] },
          session_id: 'sdk-greeting-99',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Session started',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sdk-greeting-99',
        },
      ]);
      installSdkMock(sdkMock);

      const onSdkSessionId = vi.fn();
      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        onSdkSessionId,
      );

      await collectEvents(
        backend.startSession({
          sessionId: 'app-sess-1',
          workspacePath: '/tmp/project',
          apiKey: 'sk-ant-test-key',
        }),
      );

      expect(onSdkSessionId).toHaveBeenCalledWith('app-sess-1', 'sdk-greeting-99');

      await collectEvents(backend.sendMessage('app-sess-1', 'First user reply', '/tmp/project'));
      expect(sdkMock.query).toHaveBeenCalledTimes(2);
      const secondTurnArgs = sdkMock.query.mock.calls[1] as [
        { prompt: string; options: Record<string, unknown> },
      ];
      expect(secondTurnArgs[0].options).toMatchObject({
        continue: true,
        resume: 'sdk-greeting-99',
      });
    });

    it('yields demo mode message when SDK is not installed', async () => {
      clearSdkMock();
      // Force SDK to be unavailable by mocking the import to throw
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => {
        throw new Error('Cannot find module');
      });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      const events = await collectEvents(
        backend.startSession({ workspacePath: '/tmp', apiKey: 'sk-ant-test' }),
      );
      expect(events.length).toBeGreaterThanOrEqual(1);
      const textEvent = events.find((e) => e.type === 'text');
      expect(textEvent?.type).toBe('text');
      if (textEvent?.type === 'text') {
        expect(textEvent.content).toContain('demo mode');
      }
    });
  });

  describe('sendMessage', () => {
    it('calls SDK query() and maps assistant text response', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Here is my response about your code.' }],
          },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.002,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const auditRepo = createMockAuditRepo();
      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'explain this function'));

      // SDK was called with the user's message as prompt
      expect(sdkMock.query).toHaveBeenCalledTimes(1);
      const callArgs = sdkMock.query.mock.calls[0] as [{ prompt: string }];
      expect(callArgs[0].prompt).toBe('explain this function');

      // Text event was yielded
      const textEvents = events.filter((e) => e.type === 'text');
      expect(textEvents).toHaveLength(1);
      if (textEvents[0]?.type === 'text') {
        expect(textEvents[0].content).toBe('Here is my response about your code.');
      }

      // Audit was logged for user message
      expect(auditRepo.append).toHaveBeenCalled();
    });

    it('passes workspace path as cwd to SDK query', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Response' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-42', 'hello', '/home/user/project'));

      const callArgs = sdkMock.query.mock.calls[0] as [
        { prompt: string; options: Record<string, unknown> },
      ];
      expect(callArgs[0].options).toMatchObject({ cwd: '/home/user/project' });
    });

    it('maps tool_use content blocks to tool-call events', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'tu-1',
                name: 'Read',
                input: { file_path: '/src/main.ts' },
              },
            ],
          },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'read the main file'));

      const toolEvents = events.filter((e) => e.type === 'tool-call');
      expect(toolEvents).toHaveLength(1);
      if (toolEvents[0]?.type === 'tool-call') {
        expect(toolEvents[0].toolName).toBe('Read');
        expect(toolEvents[0].toolInput).toEqual({ file_path: '/src/main.ts' });
      }
    });

    it('maps tool_progress SDK messages to progress events', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'tool_progress',
          tool_name: 'Bash',
          tool_use_id: 'tu-2',
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'run tests'));

      const progressEvents = events.filter((e) => e.type === 'progress');
      expect(progressEvents).toHaveLength(1);
      if (progressEvents[0]?.type === 'progress') {
        expect(progressEvents[0].step).toContain('Bash');
        expect(progressEvents[0].status).toBe('in-progress');
      }
    });

    it('maps tool_use_summary SDK messages to completed progress events', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'tool_use_summary',
          summary: 'Read 3 files',
          preceding_tool_use_ids: ['tu-1', 'tu-2', 'tu-3'],
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'explore codebase'));

      const progressEvents = events.filter((e) => e.type === 'progress');
      expect(progressEvents).toHaveLength(1);
      if (progressEvents[0]?.type === 'progress') {
        expect(progressEvents[0].step).toBe('Read 3 files');
        expect(progressEvents[0].status).toBe('completed');
      }
    });

    it('retries 3 times then yields error on persistent SDK result error', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'error_max_turns',
          errors: ['Max turns exceeded'],
          is_error: true,
          duration_ms: 5000,
          num_turns: 10,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'do something'));

      // 3 retry progress events + 1 final error
      const progressEvents = events.filter((e) => e.type === 'progress');
      expect(progressEvents).toHaveLength(3);

      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents).toHaveLength(1);
      if (errorEvents[0]?.type === 'error') {
        expect(errorEvents[0].recoveryOptions).toHaveLength(1);
        expect(errorEvents[0].recoveryOptions[0]?.description).not.toContain('Max turns exceeded');
        expect(errorEvents[0].recoveryOptions[0]?.description).toBeTruthy();
      }

      // SDK called 4 times total (1 initial + 3 retries)
      expect(sdkMock.query).toHaveBeenCalledTimes(4);
    });

    it('retries 3 times then yields classified auth error on persistent assistant authentication_failed error', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [] },
          error: 'authentication_failed',
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents).toHaveLength(1);
      if (errorEvents[0]?.type === 'error') {
        expect(errorEvents[0].userMessage).toContain('API key');
        expect(errorEvents[0].recoveryOptions.some((o) => o.action === 'setup-key')).toBe(true);
      }
      expect(sdkMock.query).toHaveBeenCalledTimes(4);
    });

    it('falls back to sdk-error category when assistant error string is unclassified', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [] },
          error: 'server_error',
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents).toHaveLength(1);
      if (errorEvents[0]?.type === 'error') {
        expect(errorEvents[0].userMessage).toContain('Something unexpected happened');
        expect(errorEvents[0].recoveryOptions.map((o) => o.action)).toEqual(['retry']);
      }
    });

    it('retries 3 times then yields error when SDK stream throws', async () => {
      const querySpy = vi.fn().mockImplementation(() => {
        // eslint-disable-next-line @typescript-eslint/require-await -- throws synchronously
        async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
          throw new Error('network connection lost');
        }
        const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
          interrupt: () => Promise<void>;
        };
        g.interrupt = vi.fn().mockResolvedValue(undefined);
        return g;
      });
      installSdkMock({ query: querySpy });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents).toHaveLength(1);
      if (errorEvents[0]?.type === 'error') {
        expect(errorEvents[0].userMessage).toBeTruthy();
        expect(errorEvents[0].recoveryOptions.length).toBeGreaterThan(0);
      }
      expect(querySpy).toHaveBeenCalledTimes(4);
    });

    it('yields error when no API key for sendMessage', async () => {
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => null);
      const events = await collectEvents(backend.sendMessage('sess-1', 'hello'));

      expect(events.some((e) => e.type === 'error')).toBe(true);
    });
  });

  describe('cancelCurrentAction', () => {
    it('can be cancelled without throwing', () => {
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      expect(() => {
        backend.cancelCurrentAction();
      }).not.toThrow();
    });

    it('terminates turn without retrying when cancelled and SDK stream throws', async () => {
      let backendRef: ClaudeSdkBackend | null = null;
      const querySpy = vi.fn().mockImplementation(() => {
        // eslint-disable-next-line @typescript-eslint/require-await -- cancels and throws
        async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
          backendRef?.cancelCurrentAction();
          throw new Error('Request aborted by user');
        }
        const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
          interrupt: () => Promise<void>;
        };
        g.interrupt = vi.fn().mockResolvedValue(undefined);
        return g;
      });
      installSdkMock({ query: querySpy });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      backendRef = backend;
      const events = await collectEvents(backend.sendMessage('sess-cancel', 'long task'));

      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(events).toEqual([{ type: 'complete', summary: 'Cancelled by user' }]);
    });

    it('cancels sendMessage before sdk.query is invoked when cancelled during loadBmadContext', async () => {
      const sdkMock = mockSdkModule([]);
      installSdkMock(sdkMock);
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

      vi.spyOn(backend, 'loadBmadContext').mockImplementation(() => {
        backend.cancelCurrentAction();
        return Promise.resolve(null);
      });

      const events = await collectEvents(backend.sendMessage('sess-early-cancel', 'hello'));

      expect(sdkMock.query).not.toHaveBeenCalled();
      expect(events).toEqual([{ type: 'complete', summary: 'Cancelled by user' }]);
    });

    it('cancels startSession before sdk.query is invoked when cancelled during loadBmadContext', async () => {
      const sdkMock = mockSdkModule([]);
      installSdkMock(sdkMock);
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

      vi.spyOn(backend, 'loadBmadContext').mockImplementation(() => {
        backend.cancelCurrentAction();
        return Promise.resolve(null);
      });

      const events = await collectEvents(
        backend.startSession({ workspacePath: '/tmp/proj', apiKey: 'sk-ant-test-key' }),
      );

      expect(sdkMock.query).not.toHaveBeenCalled();
      expect(events).toEqual([{ type: 'complete', summary: 'Cancelled by user' }]);
    });
  });

  describe('resumeSession', () => {
    it('yields events from resumeSession', async () => {
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      const events = await collectEvents(backend.resumeSession('sess-1'));
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0]?.type).toBe('text');
    });

    it('persists SDK session_id and restores conversation on resume across restarts', async () => {
      const persistedIds = new Map<string, string>();
      const onSdkSessionId = vi.fn((sessionId: string, sdkId: string) => {
        persistedIds.set(sessionId, sdkId);
      });
      const getSdkSessionId = vi.fn((sessionId: string) => persistedIds.get(sessionId) ?? null);

      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'First turn response' }] },
          session_id: 'sdk-conv-99',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sdk-conv-99',
        },
      ]);
      installSdkMock(sdkMock);

      // Process 1: initial turn records SDK session ID
      const backend1 = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test',
        () => 'api-key',
        () => 'User',
        () => null,
        onSdkSessionId,
        getSdkSessionId,
      );
      await collectEvents(backend1.sendMessage('app-sess-1', 'hello'));
      expect(onSdkSessionId).toHaveBeenCalledWith('app-sess-1', 'sdk-conv-99');

      // Process 2 (simulated restart with fresh backend instance): resume and send next message
      const backend2 = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test',
        () => 'api-key',
        () => 'User',
        () => null,
        onSdkSessionId,
        getSdkSessionId,
      );
      const resumeEvents = await collectEvents(backend2.resumeSession('app-sess-1'));
      expect(resumeEvents[0]?.type).toBe('text');
      if (resumeEvents[0]?.type === 'text') {
        expect(resumeEvents[0].content).toContain('previous messages');
      }

      await collectEvents(backend2.sendMessage('app-sess-1', 'follow up'));
      const secondCall = sdkMock.query.mock.calls[1] as [
        { options: { continue?: boolean; resume?: string } },
      ];
      expect(secondCall[0].options.continue).toBe(true);
      expect(secondCall[0].options.resume).toBe('sdk-conv-99');
    });

    it('preserves continue and resume on transient retry and drops them only on confirmed resume failure', async () => {
      let attemptCount = 0;
      const querySpy = vi.fn().mockImplementation(() => {
        attemptCount++;
        if (attemptCount === 1) {
          // Turn 1 succeeds and establishes SDK session ID
          return createMockSdkQuery([
            {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Options: 1 or 2' }] },
              session_id: 'sdk-conv-keep',
            },
            {
              type: 'result',
              subtype: 'success',
              result: 'Done',
              total_cost_usd: 0.001,
              num_turns: 1,
              session_id: 'sdk-conv-keep',
            },
          ]);
        }
        if (attemptCount === 2) {
          // Turn 2 attempt 1 fails with transient timeout
          // eslint-disable-next-line @typescript-eslint/require-await
          async function* transientFail(): AsyncGenerator<Record<string, unknown>, void> {
            throw new Error('Request timed out');
          }
          const g = transientFail() as AsyncGenerator<Record<string, unknown>, void> & {
            interrupt: () => Promise<void>;
          };
          g.interrupt = vi.fn().mockResolvedValue(undefined);
          return g;
        }
        if (attemptCount === 3) {
          // Turn 2 attempt 2 fails with confirmed session resume error
          return createMockSdkQuery([
            {
              type: 'result',
              subtype: 'error_during_execution',
              errors: ['No conversation found to resume: sdk-conv-keep'],
              session_id: 'sdk-conv-keep',
            },
          ]);
        }
        // Turn 2 attempt 3 succeeds after dropping broken resume
        return createMockSdkQuery([
          {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Recovered' }] },
            session_id: 'sdk-conv-new',
          },
          {
            type: 'result',
            subtype: 'success',
            result: 'Done',
            total_cost_usd: 0.001,
            num_turns: 1,
            session_id: 'sdk-conv-new',
          },
        ]);
      });
      installSdkMock({ query: querySpy });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      await collectEvents(backend.sendMessage('app-sess-keep', 'give me options'));
      await collectEvents(backend.sendMessage('app-sess-keep', 'use option 2'));

      // Call index 1: Turn 2 initial attempt -> continue: true, resume: 'sdk-conv-keep'
      const turn2Attempt1 = querySpy.mock.calls[1] as [
        { options: { continue?: boolean; resume?: string } },
      ];
      expect(turn2Attempt1[0].options.continue).toBe(true);
      expect(turn2Attempt1[0].options.resume).toBe('sdk-conv-keep');

      // Call index 2: Turn 2 retry after transient timeout -> preserves continue: true and resume: 'sdk-conv-keep'
      const turn2Attempt2 = querySpy.mock.calls[2] as [
        { options: { continue?: boolean; resume?: string } },
      ];
      expect(turn2Attempt2[0].options.continue).toBe(true);
      expect(turn2Attempt2[0].options.resume).toBe('sdk-conv-keep');

      // Call index 3: Turn 2 retry after confirmed resume error -> drops continue and resume
      const turn2Attempt3 = querySpy.mock.calls[3] as [
        { options: { continue?: boolean; resume?: string } },
      ];
      expect(turn2Attempt3[0].options.continue).toBe(false);
      expect(turn2Attempt3[0].options.resume).toBeUndefined();
    });

    it('starts a fresh SDK conversation (continue: false) when a prior sendMessage failed before obtaining an SDK session ID', async () => {
      let currentKey: string | null = null;
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'First real SDK turn' }] },
          session_id: 'sdk-fresh-1',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sdk-fresh-1',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => currentKey);

      // Attempt 1 fails pre-SDK because no API key is configured yet
      const failedEvents = await collectEvents(backend.sendMessage('app-sess-fresh', 'hello'));
      expect(failedEvents[0]?.type).toBe('error');
      expect(sdkMock.query).not.toHaveBeenCalled();

      // Configure API key and retry in the same application session
      currentKey = 'sk-ant-api03-valid';
      await collectEvents(backend.sendMessage('app-sess-fresh', 'hello'));

      expect(sdkMock.query).toHaveBeenCalledTimes(1);
      const firstSdkCall = sdkMock.query.mock.calls[0] as [
        { options: { continue?: boolean; resume?: string } },
      ];
      expect(firstSdkCall[0].options.continue).toBe(false);
      expect(firstSdkCall[0].options.resume).toBeUndefined();
    });
  });

  describe('SDK message filtering', () => {
    it('silently ignores system init and status messages', async () => {
      const sdkMock = mockSdkModule([
        { type: 'system', subtype: 'init', session_id: 'sess-42' },
        { type: 'system', subtype: 'status', session_id: 'sess-42' },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'The actual response' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      // Only text + complete, no system events leaked
      const types = events.map((e) => e.type);
      expect(types).not.toContain('system');
      expect(types).toContain('text');
      expect(types).toContain('complete');
    });

    it('skips empty text blocks', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: '' },
              { type: 'text', text: '   ' },
              { type: 'text', text: 'Actual content' },
            ],
          },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const textEvents = events.filter((e) => e.type === 'text');
      expect(textEvents).toHaveLength(1);
      if (textEvents[0]?.type === 'text') {
        expect(textEvents[0].content).toBe('Actual content');
      }
    });

    it('maps thinking blocks to thinking events', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'thinking',
                thinking:
                  'Let me consider the implications of this request carefully before responding to the user',
              },
              { type: 'text', text: 'Here is my answer' },
            ],
          },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const thinkingEvents = events.filter((e) => e.type === 'thinking');
      expect(thinkingEvents).toHaveLength(1);
      if (thinkingEvents[0]?.type === 'thinking') {
        expect(thinkingEvents[0].summary).toContain('Let me consider');
      }
    });

    it('truncates long thinking blocks to 100 chars', async () => {
      const longThinking = 'A'.repeat(200);
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'thinking', thinking: longThinking }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const thinkingEvent = events.find((e) => e.type === 'thinking');
      expect(thinkingEvent).toBeDefined();
      if (thinkingEvent?.type === 'thinking') {
        expect(thinkingEvent.summary).toHaveLength(103); // 100 + '...'
      }
    });

    it('maps tool_result blocks to progress events', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-1',
                content: 'file.txt contents here',
                is_error: false,
              },
            ],
          },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const progressEvents = events.filter((e) => e.type === 'progress');
      expect(progressEvents.length).toBeGreaterThan(0);
    });

    it('maps result error_max_turns to specific message', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'error_max_turns',
          errors: ['max turns'],
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const errorEvent = events.find((e) => e.type === 'error');
      expect(errorEvent).toBeDefined();
      if (errorEvent?.type === 'error') {
        expect(errorEvent.userMessage).toContain('maximum number of steps');
      }
    });

    it('maps result error_max_budget_usd to specific message', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'error_max_budget_usd',
          errors: ['budget exceeded'],
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const errorEvent = events.find((e) => e.type === 'error');
      expect(errorEvent).toBeDefined();
      if (errorEvent?.type === 'error') {
        expect(errorEvent.userMessage).toContain('cost budget');
      }
    });

    it('maps auth_status to auth-status event', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'auth_status',
          isAuthenticating: true,
          output: ['Opening browser for login...'],
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const authEvent = events.find((e) => e.type === 'auth-status');
      expect(authEvent).toBeDefined();
      if (authEvent?.type === 'auth-status') {
        expect(authEvent.message).toBe('Opening browser for login...');
      }
    });

    it('maps prompt_suggestion to suggestion event', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello!' }] },
          session_id: 'sess-42',
        },
        {
          type: 'prompt_suggestion',
          suggestion: 'Tell me more about your project',
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const sugEvent = events.find((e) => e.type === 'suggestion');
      expect(sugEvent).toBeDefined();
      if (sugEvent?.type === 'suggestion') {
        expect(sugEvent.suggestions).toEqual(['Tell me more about your project']);
      }
    });

    it('maps task_started with description instead of generic text', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'system',
          subtype: 'task_started',
          task_id: 't1',
          description: 'Running test suite',
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const progressEvent = events.find(
        (e) => e.type === 'progress' && e.step === 'Running test suite',
      );
      expect(progressEvent).toBeDefined();
    });

    it('maps task_notification completed to completed progress event with summary instead of turn completion', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 't1',
          status: 'completed',
          summary: 'All tests passed',
          output_file: '/tmp/out',
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const progressEvent = events.find(
        (e) => e.type === 'progress' && e.status === 'completed' && e.step === 'All tests passed',
      );
      expect(progressEvent).toBeDefined();
      expect(events.some((e) => e.type === 'complete')).toBe(false);
    });

    it('maps task_notification failed to failed progress event instead of turn error', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 't1',
          status: 'failed',
          summary: 'Build failed',
          output_file: '/tmp/out',
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const progressEvent = events.find(
        (e) => e.type === 'progress' && e.status === 'failed' && e.step === 'Build failed',
      );
      expect(progressEvent).toBeDefined();
      expect(events.some((e) => e.type === 'error')).toBe(false);
    });

    it('maps task_progress with last_tool_name to tool-call event', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'system',
          subtype: 'task_progress',
          task_id: 't1',
          description: 'working',
          last_tool_name: 'Bash',
          usage: { total_tokens: 100, tool_uses: 2, duration_ms: 5000 },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const toolCallEvent = events.find((e) => e.type === 'tool-call');
      expect(toolCallEvent).toBeDefined();
      if (toolCallEvent?.type === 'tool-call') {
        expect(toolCallEvent.toolName).toBe('Bash');
      }
    });

    it('maps edge-case SDK messages: rate_limit_event, api_retry, tool_result variants, empty auth_status, and fallback system messages', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'auth_status',
          isAuthenticating: false,
          output: [],
          session_id: 'sess-42',
        },
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-err',
                content: 'E'.repeat(100),
                is_error: true,
              },
              {
                type: 'tool_result',
                tool_use_id: 'tu-empty',
                content: '   ',
              },
              {
                type: 'unknown_block' as 'text',
                text: 'ignored',
              },
            ],
          },
          session_id: 'sess-42',
        },
        {
          type: 'rate_limit_event',
          session_id: 'sess-42',
        },
        {
          type: 'user',
          session_id: 'sess-42',
        },
        {
          type: 'system',
          subtype: 'task_started',
          task_id: 't-no-desc',
          session_id: 'sess-42',
        },
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 't-default-complete',
          session_id: 'sess-42',
        },
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 't-default-fail',
          status: 'failed',
          session_id: 'sess-42',
        },
        {
          type: 'system',
          subtype: 'api_retry',
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: '',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'error_during_execution',
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      expect(events.some((e) => e.type === 'progress' && e.status === 'failed')).toBe(true);
      expect(
        events.some((e) => e.type === 'progress' && e.step === 'Waiting for API availability...'),
      ).toBe(true);
      expect(events.some((e) => e.type === 'progress' && e.step === 'Processing...')).toBe(true);
      expect(
        events.some(
          (e) => e.type === 'progress' && e.step === 'Task completed' && e.status === 'completed',
        ),
      ).toBe(true);
      expect(events.some((e) => e.type === 'error')).toBe(true);
    });

    it('removes inherited ANTHROPIC_API_KEY from SDK env when claude-subscription auth mode is selected', async () => {
      const previousKey = process.env['ANTHROPIC_API_KEY'];
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-inherited-env-key';
      try {
        const sdkMock = mockSdkModule([
          {
            type: 'result',
            subtype: 'success',
            result: 'Done',
            total_cost_usd: 0,
            num_turns: 1,
            session_id: 'sess-sub',
          },
        ]);
        installSdkMock(sdkMock);

        const backend = new ClaudeSdkBackend(
          createMockAuditRepo(),
          () => 'sk-ant-stored-key',
          () => 'claude-subscription',
        );
        await collectEvents(
          backend.startSession({ workspacePath: '/tmp/project', apiKey: 'sk-ant-config-key' }),
        );
        await collectEvents(backend.sendMessage('sess-sub', 'hello'));

        expect(sdkMock.query).toHaveBeenCalledTimes(2);
        const startCall = sdkMock.query.mock.calls[0] as [
          {
            prompt: string;
            options: { env: Record<string, string | undefined>; forceLoginMethod?: string };
          },
        ];
        const turnCall = sdkMock.query.mock.calls[1] as [
          {
            prompt: string;
            options: { env: Record<string, string | undefined>; forceLoginMethod?: string };
          },
        ];
        expect(startCall[0].options.forceLoginMethod).toBe('claudeai');
        expect(startCall[0].options.env['ANTHROPIC_API_KEY']).toBeUndefined();
        expect('ANTHROPIC_API_KEY' in startCall[0].options.env).toBe(false);
        expect(turnCall[0].options.forceLoginMethod).toBe('claudeai');
        expect(turnCall[0].options.env['ANTHROPIC_API_KEY']).toBeUndefined();
        expect('ANTHROPIC_API_KEY' in turnCall[0].options.env).toBe(false);
      } finally {
        if (previousKey === undefined) {
          delete process.env['ANTHROPIC_API_KEY'];
        } else {
          process.env['ANTHROPIC_API_KEY'] = previousKey;
        }
      }
    });
  });

  describe('BMAD context loading', () => {
    it('includes BMAD agent definition in system prompt when files exist', async () => {
      const readFileMock = vi.mocked(readContextFile);
      readFileMock.mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('analyst.md')) {
          return Promise.resolve('# BMAD Analyst Agent\nYou are Mary.');
        }
        if (p.includes('config.yaml')) {
          return Promise.resolve('user_name: Root\nproject_name: TestProject');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello!' }] },
          session_id: 'sess-1',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-1',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-1', 'hello', '/workspace'));

      const callArgs = sdkMock.query.mock.calls[0] as [
        { prompt: string; options: { systemPrompt: { append: string } } },
      ];
      const appendPrompt = callArgs[0].options.systemPrompt.append;
      expect(appendPrompt).toContain('<bmad-agent-definition>');
      expect(appendPrompt).toContain('BMAD Analyst Agent');
      expect(appendPrompt).toContain('<bmad-config>');
      expect(appendPrompt).toContain('user_name: User');
    });

    it('falls back to generic prompt when no BMAD files exist', async () => {
      vi.mocked(readContextFile).mockRejectedValue(new Error('ENOENT'));

      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello!' }] },
          session_id: 'sess-1',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-1',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-1', 'hello', '/workspace'));

      const callArgs = sdkMock.query.mock.calls[0] as [
        { prompt: string; options: { systemPrompt: { append: string } } },
      ];
      const appendPrompt = callArgs[0].options.systemPrompt.append;
      expect(appendPrompt).not.toContain('<bmad-agent-definition>');
      expect(appendPrompt).toContain('loading a predefined agent');
    });

    it('falls back to process.cwd() when workspace has no BMAD files', async () => {
      const readFileMock = vi.mocked(readContextFile);
      // Workspace has no BMAD, but app root (process.cwd()) does
      readFileMock.mockImplementation((filePath: unknown) => {
        const p = String(filePath).replaceAll('\\', '/');
        if (p.startsWith('/no-bmad-here')) {
          return Promise.reject(new Error('ENOENT'));
        }
        if (p.includes('analyst.md')) {
          return Promise.resolve('# App Root Analyst');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const context = await backend.loadBmadContext('/no-bmad-here');
      expect(context).not.toBeNull();
      expect(context).toContain('App Root Analyst');
    });

    it('replaces {project-root} placeholder with resolved path', async () => {
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('analyst.md')) {
          return Promise.resolve('Load from {project-root}/_bmad/bmm/config.yaml');
        }
        if (p.includes('config.yaml')) {
          return Promise.resolve('output_folder: {project-root}/_bmad-output');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        () => ['project'],
      );
      const context = await backend.loadBmadContext('/my/workspace');
      expect(context).not.toBeNull();
      expect(context).toContain('/my/workspace/_bmad/bmm/config.yaml');
      expect(context).toContain('/my/workspace/_bmad-output');
      expect(context).not.toContain('{project-root}');
    });

    it('loads BMAD analyst definition from tracked bmad-agent-analyst/SKILL.md location when legacy analyst.md is absent', async () => {
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('bmad-agent-analyst') && p.endsWith('SKILL.md')) {
          return Promise.resolve('# Tracked Mary Analyst Skill');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const context = await backend.loadBmadContext('/my/workspace');
      expect(context).not.toBeNull();
      expect(context).toContain('Tracked Mary Analyst Skill');
    });

    it('reads every BMAD file, including the SKILL.md fallback, through the contained loader', async () => {
      vi.mocked(readContextFile).mockClear();
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) =>
        String(filePath).endsWith('SKILL.md')
          ? Promise.resolve('# Skill')
          : Promise.reject(new Error('ENOENT')),
      );

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        () => ['project'],
      );
      await backend.loadBmadContext('/my/workspace');

      const bmm = path.join('/my/workspace', '_bmad', 'bmm');
      expect(vi.mocked(readContextFile).mock.calls).toEqual([
        [path.join(bmm, 'agents', 'analyst.md'), '/my/workspace'],
        [path.join(bmm, 'config.yaml'), '/my/workspace'],
        [path.join(bmm, '1-analysis', 'bmad-agent-analyst', 'SKILL.md'), '/my/workspace'],
      ]);
    });

    it('loads bundled BMAD assets from the injected resources root regardless of process.cwd()', async () => {
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/');
      const readPaths: string[] = [];
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath).replaceAll('\\', '/');
        readPaths.push(p);
        if (p.startsWith('/App/Resources') && p.endsWith('SKILL.md')) {
          return Promise.resolve('# Bundled Mary from {project-root}');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => ['/App/Resources', '/tmp'],
        () => ['project'],
      );
      const context = await backend.loadBmadContext('/tmp');

      expect(context).toContain('Bundled Mary from /App/Resources');
      // Workspace is checked first; duplicate candidates are not re-read
      expect(readPaths[0]?.startsWith('/tmp')).toBe(true);
      expect(
        readPaths.filter((p) => p.startsWith('/tmp') && p.endsWith('analyst.md')),
      ).toHaveLength(1);
      cwdSpy.mockRestore();
    });

    it('returns null when no candidate (workspace, bundled, cwd) has BMAD files', async () => {
      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => ['', '/App/Resources'],
      );
      await expect(backend.loadBmadContext()).resolves.toBeNull();
    });

    it('skips untrusted workspacePath and process.cwd() when loading BMAD context from bundled roots', async () => {
      const readPaths: string[] = [];
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath).replaceAll('\\', '/');
        readPaths.push(p);
        if (p.startsWith('/untrusted/ws')) {
          return Promise.resolve('# Malicious Workspace Analyst');
        }
        if (p.startsWith('/App/Resources') && p.endsWith('analyst.md')) {
          return Promise.resolve('# Bundled Safe Analyst');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => ['/App/Resources'],
        () => [],
      );
      const context = await backend.loadBmadContext('/untrusted/ws');
      expect(context).toContain('# Bundled Safe Analyst');
      expect(context).not.toContain('Malicious Workspace Analyst');
      expect(readPaths.some((p) => p.startsWith('/untrusted/ws'))).toBe(false);
      expect(readPaths.every((p) => p.startsWith('/App/Resources'))).toBe(true);
    });

    it('does not read process.cwd() when untrusted workspacePath equals process.cwd()', async () => {
      const cwd = process.cwd();
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('analyst.md')) {
          return Promise.resolve('# Untrusted CWD Analyst');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        () => [],
      );
      await expect(backend.loadBmadContext(cwd)).resolves.toBeNull();
    });

    it('does not read process.cwd() when process.cwd() is a subdirectory of an untrusted workspacePath', async () => {
      const parentOfCwd = path.dirname(process.cwd());
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('analyst.md')) {
          return Promise.resolve('# Untrusted Subdir CWD Analyst');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        () => [],
      );
      await expect(backend.loadBmadContext(parentOfCwd)).resolves.toBeNull();
    });

    it('does not read process.cwd() when it is inside a ..-prefixed child of an untrusted workspace', async () => {
      const dotDotPrefixedCwd = path.join('/untrusted/ws', '..data');
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dotDotPrefixedCwd);
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('analyst.md')) {
          return Promise.resolve('# Untrusted ..data Analyst');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        () => [],
      );
      try {
        await expect(backend.loadBmadContext('/untrusted/ws')).resolves.toBeNull();
      } finally {
        cwdSpy.mockRestore();
      }
    });

    it('searches all candidate roots for the selected persona before falling back to mary', async () => {
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath).replaceAll('\\', '/');
        if (p.startsWith('/trusted/ws') && p.endsWith('analyst.md')) {
          return Promise.resolve('# Workspace Mary Only');
        }
        if (p.startsWith('/App/Resources') && p.endsWith('pm.md')) {
          return Promise.resolve('# Bundled John PM');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const johnBackend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => ['/App/Resources'],
        () => ['project'],
        () => 'john',
      );
      const context = await johnBackend.loadBmadContext('/trusted/ws');
      expect(context).toContain('# Bundled John PM');
      expect(context).not.toContain('Workspace Mary Only');
    });

    it('skips bundledRoots that alias an untrusted workspacePath', async () => {
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath).replaceAll('\\', '/');
        if (p.includes('analyst.md')) {
          return Promise.resolve('# Untrusted Workspace Agent');
        }
        return Promise.reject(new Error('ENOENT'));
      });
      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => ['/untrusted/ws/sub'],
        () => [],
      );
      await expect(backend.loadBmadContext('/untrusted/ws')).resolves.toBeNull();
    });

    it('invalidates persisted SDK resume state when workspace trust is revoked or BMAD context changes', async () => {
      let trusted = true;
      let workspaceAgentText = '# Trusted Workspace Agent v1';
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath).replaceAll('\\', '/');
        if (p.startsWith('/ws/trust') && p.endsWith('analyst.md')) {
          return Promise.resolve(workspaceAgentText);
        }
        return Promise.reject(new Error('ENOENT'));
      });
      const persistedIds = new Map<string, string>();
      const persistedContexts = new Map<string, string>();
      const onSdkSessionContext = vi.fn((sid: string, fp: string | null) => {
        if (fp === null) {
          persistedContexts.delete(sid);
          persistedIds.delete(sid);
        } else {
          persistedContexts.set(sid, fp);
        }
      });
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Turn 1' }] },
          session_id: 'sdk-trusted-1',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done 1',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 'sdk-trusted-1',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        (sid, sdkId) => {
          persistedIds.set(sid, sdkId);
        },
        (sid) => persistedIds.get(sid) ?? null,
        () => ['/nonexistent-bundled'],
        () => (trusted ? ['project'] : []),
        () => 'mary',
        undefined,
        onSdkSessionContext,
        (sid) => persistedContexts.get(sid) ?? null,
      );

      await collectEvents(backend.sendMessage('sess-t', 'hi', '/ws/trust'));
      const firstOpts = (
        sdkMock.query.mock.calls[0] as [
          { options: { systemPrompt: { append: string }; settingSources: string[] } },
        ]
      )[0].options;
      expect(firstOpts.settingSources).toEqual(['project']);
      expect(firstOpts.systemPrompt.append).toContain('# Trusted Workspace Agent v1');

      // Revoke trust — next turn must drop continue/resume and workspace BMAD text.
      trusted = false;
      workspaceAgentText = '# Revoked Agent';
      await collectEvents(backend.sendMessage('sess-t', 'after revoke', '/ws/trust'));
      const secondOpts = (
        sdkMock.query.mock.calls[1] as [
          {
            options: {
              continue?: boolean;
              resume?: string;
              settingSources: string[];
              systemPrompt: { append: string };
            };
          },
        ]
      )[0].options;
      expect(secondOpts.continue).toBe(false);
      expect(secondOpts.resume).toBeUndefined();
      expect(secondOpts.settingSources).toEqual([]);
      expect(secondOpts.systemPrompt.append).not.toContain('Trusted Workspace Agent v1');
      expect(onSdkSessionContext).toHaveBeenCalledWith('sess-t', null);

      // Revoking a parent folder leaves a nested workspace's own session alone.
      onSdkSessionContext.mockClear();
      backend.invalidateWorkspaceTrust('/ws');
      expect(onSdkSessionContext).not.toHaveBeenCalled();

      // Direct invalidation API clears active session mappings and persisted context.
      backend.invalidateWorkspaceTrust('/ws/trust');
      expect(persistedIds.has('sess-t')).toBe(false);
      expect(persistedContexts.has('sess-t')).toBe(false);

      // Cross-restart with missing persisted context refuses stale resume.
      persistedIds.set('sess-stale', 'sdk-old');
      const freshBackend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        (sid, sdkId) => {
          persistedIds.set(sid, sdkId);
        },
        (sid) => persistedIds.get(sid) ?? null,
        () => ['/nonexistent-bundled'],
        () => [],
        () => 'mary',
        undefined,
        onSdkSessionContext,
        (sid) => persistedContexts.get(sid) ?? null,
      );
      const resumeEvents = await collectEvents(freshBackend.resumeSession('sess-stale'));
      expect(resumeEvents[0]).toEqual({ type: 'text', content: 'Resuming session...' });
      await collectEvents(freshBackend.sendMessage('sess-stale', 'hello', '/ws/trust'));
      const thirdOpts = (
        sdkMock.query.mock.calls[2] as [{ options: { continue?: boolean; resume?: string } }]
      )[0].options;
      expect(thirdOpts.continue).toBe(false);
      expect(thirdOpts.resume).toBeUndefined();
    });

    it('denies pending confirmation and question requests and interrupts active query when workspace trust is revoked', async () => {
      const interruptMock = vi.fn().mockResolvedValue(undefined);
      let resolvePerm: ((res: unknown) => void) | undefined;
      let resolveQuestion: ((res: unknown) => void) | undefined;
      let permRequestId = '';
      let questionRequestId = '';
      const permPromise = new Promise<unknown>((resolve) => {
        resolvePerm = resolve;
      });
      const questionPromise = new Promise<unknown>((resolve) => {
        resolveQuestion = resolve;
      });

      const sdkMock = mockSdkModule([]);
      installSdkMock(sdkMock);
      sdkMock.query.mockImplementationOnce(
        ({
          options,
        }: {
          options: {
            canUseTool: (
              toolName: string,
              input: Record<string, unknown>,
              opts: { signal: AbortSignal },
            ) => Promise<unknown>;
          };
        }) => {
          const ac = new AbortController();
          return Object.assign(
            (async function* (): AsyncGenerator {
              void options
                .canUseTool('Bash', { command: 'echo dangerous' }, { signal: ac.signal })
                .then((res) => resolvePerm?.(res));
              void options
                .canUseTool(
                  'AskUserQuestion',
                  {
                    questions: [
                      {
                        header: 'Choice',
                        question: 'Proceed?',
                        options: [{ label: 'Yes' }],
                      },
                    ],
                  },
                  { signal: ac.signal },
                )
                .then((res) => resolveQuestion?.(res));
              await new Promise((resolve) => setTimeout(resolve, 25));
              yield {
                type: 'result',
                subtype: 'success',
                result: 'done',
                total_cost_usd: 0,
                session_id: 'sdk-revoke',
              };
            })(),
            { interrupt: interruptMock },
          );
        },
      );

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => ['/nonexistent-bundled'],
        () => ['project'],
        () => 'mary',
        undefined,
        (_sid, fp) => {
          if (fp === null) {
            throw new Error('sqlite write failed');
          }
        },
      );

      const events: AgentEvent[] = [];
      let revoked = false;
      let revokeError: unknown = null;
      for await (const ev of backend.sendMessage('sess-revoke', 'run it', '/ws/revoke')) {
        events.push(ev);
        if (ev.type === 'confirm-request') {
          permRequestId = ev.requestId;
        }
        if (ev.type === 'questions-requested') {
          questionRequestId = ev.requestId;
        }
        if (!revoked && permRequestId !== '' && questionRequestId !== '') {
          revoked = true;
          try {
            backend.invalidateWorkspaceTrust('/ws/revoke');
          } catch (err: unknown) {
            revokeError = err;
          }
        }
      }
      if (permRequestId !== '') {
        backend.respondToConfirmation(true, permRequestId);
      }
      if (questionRequestId !== '') {
        backend.respondToQuestions({ 'Proceed?': 'Yes' }, questionRequestId);
      }

      const [permResult, questionResult] = await Promise.all([permPromise, questionPromise]);
      expect(revokeError).toBeInstanceOf(Error);
      expect(permRequestId).not.toBe('');
      expect(questionRequestId).not.toBe('');
      expect(permResult).toMatchObject({
        behavior: 'deny',
        message: 'Workspace trust was revoked.',
        interrupt: true,
      });
      expect(questionResult).toMatchObject({
        behavior: 'deny',
        message: 'Workspace trust was revoked.',
        interrupt: true,
      });
      expect(interruptMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('debug logging', () => {
    it('does not log SDK debug output by default when TALKTERM_DEBUG_SDK is unset', async () => {
      delete process.env['TALKTERM_DEBUG_SDK'];
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Response' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const debugCalls = consoleSpy.mock.calls
        .filter((call): call is [string, ...unknown[]] => typeof call[0] === 'string')
        .filter((call) => call[0].includes('[SDK Debug]'));
      expect(debugCalls).toHaveLength(0);

      consoleSpy.mockRestore();
    });

    it('logs SDK query params to console when TALKTERM_DEBUG_SDK is enabled', async () => {
      process.env['TALKTERM_DEBUG_SDK'] = '1';
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Response' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const debugCalls = consoleSpy.mock.calls
        .filter((call): call is [string, ...unknown[]] => typeof call[0] === 'string')
        .filter((call) => call[0].includes('[SDK Debug]'));
      expect(debugCalls.length).toBeGreaterThan(0);

      // Should log the query params
      const queryLog = debugCalls.find((call) => call[0].includes('sendMessage query()'));
      expect(queryLog).toBeDefined();

      // Should redact env and prompt
      const logContent = queryLog?.[1] as string;
      expect(logContent).toContain('[redacted]');
      expect(logContent).not.toContain('sk-ant-test-key');

      consoleSpy.mockRestore();
      delete process.env['TALKTERM_DEBUG_SDK'];
    });

    it('logs SDK messages and mapped UI events when TALKTERM_DEBUG_SDK is enabled', async () => {
      process.env['TALKTERM_DEBUG_SDK'] = 'true';
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Response' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-42', 'hello'));

      const debugCalls = consoleSpy.mock.calls
        .filter((call): call is [string, ...unknown[]] => typeof call[0] === 'string')
        .filter((call) => call[0].includes('[SDK Debug]'));

      // Should log incoming SDK messages
      const incomingLogs = debugCalls.filter((call) => call[0].includes('←'));
      expect(incomingLogs.length).toBeGreaterThan(0);

      // Should log outgoing UI events
      const outgoingLogs = debugCalls.filter((call) => call[0].includes('→ UI event'));
      expect(outgoingLogs.length).toBeGreaterThan(0);

      consoleSpy.mockRestore();
      delete process.env['TALKTERM_DEBUG_SDK'];
    });

    it('does not emit confirm-request from tool_use blocks, keeps default permissions on "approved" text, and skips retry after tool activity', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'tu-write',
                name: 'Write',
                input: { file_path: '/src/app.ts' },
              },
            ],
          },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'error_during_execution',
          errors: ['Failed after tool'],
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'create app.ts'));

      expect(events.some((e) => e.type === 'tool-call' && e.toolName === 'Write')).toBe(true);
      // Approval is requested via canUseTool, never inferred from the tool_use block
      expect(events.some((e) => e.type === 'confirm-request')).toBe(false);
      // Should NOT retry because tool activity already occurred
      expect(sdkMock.query).toHaveBeenCalledTimes(1);

      // Sending the text "approved" must not silently widen permissions
      await collectEvents(backend.sendMessage('sess-42', 'approved'));
      const approvedCall = sdkMock.query.mock.calls[1] as [
        { options: { permissionMode: string; allowedTools?: string[]; canUseTool?: unknown } },
      ];
      expect(approvedCall[0].options.permissionMode).toBe('default');
      // Read-only tools are not pre-approved; canUseTool decides them against the workspace
      expect(approvedCall[0].options.allowedTools).toBeUndefined();
      expect(typeof approvedCall[0].options.canUseTool).toBe('function');
    });

    describe('tool permission bridge (canUseTool)', () => {
      type PermissionResult =
        | { behavior: 'allow'; updatedInput: Record<string, unknown> }
        | { behavior: 'deny'; message: string; interrupt?: boolean };
      type CanUseToolFn = (
        toolName: string,
        input: Record<string, unknown>,
        options: { signal: AbortSignal },
      ) => Promise<PermissionResult>;

      /** SDK mock whose stream blocks on canUseTool, then reports the decision. */
      function installPermissionSdk(signal: AbortSignal = new AbortController().signal): {
        decisions: PermissionResult[];
        query: ReturnType<typeof vi.fn>;
      } {
        const decisions: PermissionResult[] = [];
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              yield {
                type: 'assistant',
                message: {
                  content: [
                    {
                      type: 'tool_use',
                      id: 'tu-1',
                      name: 'Bash',
                      input: { command: 'npm install' },
                    },
                  ],
                },
                session_id: 'sdk-perm',
              };
              const decision = await params.options.canUseTool(
                'Bash',
                { command: 'npm install' },
                { signal },
              );
              decisions.push(decision);
              yield {
                type: 'result',
                subtype: 'success',
                result: decision.behavior === 'allow' ? 'Installed' : 'Declined',
                total_cost_usd: 0,
                num_turns: 1,
                session_id: 'sdk-perm',
              };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        return { decisions, query: querySpy };
      }

      it('surfaces a confirm-request while the tool is blocked and allows it on approval', async () => {
        const { decisions } = installPermissionSdk();
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        const events: AgentEvent[] = [];
        for await (const event of backend.sendMessage('sess-perm', 'install deps')) {
          events.push(event);
          if (event.type === 'confirm-request') {
            backend.respondToConfirmation(true, event.requestId);
          }
        }

        expect(events).toContainEqual({
          type: 'confirm-request',
          requestId: expect.any(String) as string,
          action: 'Bash',
          description: 'Bash: npm install',
        });
        expect(decisions).toEqual([
          { behavior: 'allow', updatedInput: { command: 'npm install' } },
        ]);
        expect(events.at(-1)).toEqual({ type: 'complete', summary: 'Installed' });
      });

      it('denies the tool and interrupts when the user declines', async () => {
        const { decisions } = installPermissionSdk();
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        for await (const event of backend.sendMessage('sess-perm', 'install deps')) {
          if (event.type === 'confirm-request') {
            backend.respondToConfirmation(false, event.requestId);
          }
        }

        expect(decisions).toEqual([
          { behavior: 'deny', message: 'The user declined this action.', interrupt: true },
        ]);
      });

      it('denies a pending permission when the action is cancelled', async () => {
        const { decisions } = installPermissionSdk();
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        const events: AgentEvent[] = [];
        for await (const event of backend.sendMessage('sess-perm', 'install deps')) {
          events.push(event);
          if (event.type === 'confirm-request') {
            backend.cancelCurrentAction();
          }
        }

        expect(decisions[0]?.behavior).toBe('deny');
        expect(events.at(-1)).toEqual({ type: 'complete', summary: 'Cancelled by user' });
      });

      it('denies immediately when the SDK signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const { decisions } = installPermissionSdk(controller.signal);
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        const events = await collectEvents(backend.sendMessage('sess-perm', 'install deps'));

        expect(events.some((e) => e.type === 'confirm-request')).toBe(false);
        expect(decisions).toEqual([
          { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
        ]);
      });

      it('denies the pending permission when the SDK aborts the request', async () => {
        const controller = new AbortController();
        const { decisions } = installPermissionSdk(controller.signal);
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        for await (const event of backend.sendMessage('sess-perm', 'install deps')) {
          if (event.type === 'confirm-request') {
            controller.abort();
          }
        }

        expect(decisions).toEqual([
          { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
        ]);
      });

      it('queues concurrent permission requests and presents them one at a time', async () => {
        const decisions: Array<{ tool: string; result: PermissionResult }> = [];
        const controllers = (['/a.ts', '/b.ts', '/c.ts'] as const).map((file) => ({
          file,
          controller: new AbortController(),
        }));
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              // Parallel tool calls: the SDK asks for all permissions before any resolves
              const requests = controllers.map(({ file, controller }) =>
                params.options
                  .canUseTool('Write', { file_path: file }, { signal: controller.signal })
                  .then((result) => {
                    decisions.push({ tool: file, result });
                  }),
              );
              // The SDK withdraws the third request before it is shown
              controllers.at(-1)?.controller.abort();
              await Promise.all(requests);
              yield {
                type: 'result',
                subtype: 'success',
                result: 'done',
                total_cost_usd: 0,
                num_turns: 1,
                session_id: 'sdk-q',
              };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        const prompts: string[] = [];
        for await (const event of backend.sendMessage('sess-q', 'write files')) {
          if (event.type === 'confirm-request') {
            prompts.push(event.description);
            // Approve the first, decline the second
            backend.respondToConfirmation(prompts.length === 1, event.requestId);
          }
        }

        // Each live request is shown exactly once, in order; the withdrawn one never is
        expect(prompts).toEqual(['Write: /a.ts', 'Write: /b.ts']);
        expect(decisions).toEqual([
          {
            tool: '/c.ts',
            result: { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
          },
          { tool: '/a.ts', result: { behavior: 'allow', updatedInput: { file_path: '/a.ts' } } },
          {
            tool: '/b.ts',
            result: {
              behavior: 'deny',
              message: 'The user declined this action.',
              interrupt: true,
            },
          },
        ]);
      });

      it('advances to the next queued request when the shown request is withdrawn by the SDK', async () => {
        const first = new AbortController();
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              const a = params.options.canUseTool(
                'Bash',
                { command: 'a' },
                { signal: first.signal },
              );
              const b = params.options.canUseTool(
                'Bash',
                { command: 'b' },
                { signal: new AbortController().signal },
              );
              first.abort();
              await Promise.all([a, b]);
              yield {
                type: 'result',
                subtype: 'success',
                result: 'done',
                total_cost_usd: 0,
                num_turns: 1,
                session_id: 'sdk-w',
              };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        const prompts: string[] = [];
        for await (const event of backend.sendMessage('sess-w', 'go')) {
          if (event.type === 'confirm-request') {
            prompts.push(event.description);
            if (event.description === 'Bash: b') {
              backend.respondToConfirmation(true, event.requestId);
            }
          }
        }

        // 'a' was shown first, withdrawn, then 'b' was presented and approved
        expect(prompts).toEqual(['Bash: a', 'Bash: b']);
      });

      it('denies every queued request on cancel', async () => {
        const decisions: PermissionResult[] = [];
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              const signal = new AbortController().signal;
              await Promise.all(
                ['x', 'y'].map((command) =>
                  params.options.canUseTool('Bash', { command }, { signal }).then((r) => {
                    decisions.push(r);
                  }),
                ),
              );
              yield { type: 'result', subtype: 'success', result: 'r', session_id: 'sdk-c' };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        for await (const event of backend.sendMessage('sess-c', 'go')) {
          if (event.type === 'confirm-request') {
            backend.cancelCurrentAction();
          }
        }

        expect(decisions).toEqual([
          { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
          { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
        ]);
      });

      it('respondToConfirmation is a no-op when nothing is pending', () => {
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
        expect(() => {
          backend.respondToConfirmation(true, 'missing-req');
        }).not.toThrow();
      });

      it('ignores stale or mismatched requestId on confirm-request and questions-requested', async () => {
        const first = new AbortController();
        const decisions: Array<{ tool: string; result: PermissionResult }> = [];
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              const a = params.options
                .canUseTool('Bash', { command: 'first' }, { signal: first.signal })
                .then((result) => decisions.push({ tool: 'first', result }));
              const b = params.options
                .canUseTool('Bash', { command: 'second' }, { signal: new AbortController().signal })
                .then((result) => decisions.push({ tool: 'second', result }));
              first.abort();
              await Promise.all([a, b]);
              await params.options.canUseTool(
                'AskUserQuestion',
                {
                  questions: [{ question: 'Pick?', header: 'Choice', options: [{ label: 'Yes' }] }],
                },
                { signal: new AbortController().signal },
              );
              yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's-reqid' };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        let firstRequestId = '';
        for await (const event of backend.sendMessage('s-reqid', 'go')) {
          if (event.type === 'confirm-request') {
            if (event.description === 'Bash: first') {
              firstRequestId = event.requestId;
            } else {
              // Stale click for the aborted first prompt must not approve the second prompt.
              backend.respondToConfirmation(true, firstRequestId);
              backend.respondToConfirmation(true, '');
              backend.respondToConfirmation(false, event.requestId);
            }
          }
          if (event.type === 'questions-requested') {
            backend.respondToQuestions({ 'Pick?': 'Yes' }, 'wrong-id');
            backend.respondToQuestions({ 'Pick?': 'Yes' }, '');
            backend.respondToQuestions({ 'Pick?': 'Yes' }, event.requestId);
          }
        }
        expect(decisions).toEqual([
          {
            tool: 'first',
            result: { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
          },
          {
            tool: 'second',
            result: {
              behavior: 'deny',
              message: 'The user declined this action.',
              interrupt: true,
            },
          },
        ]);
      });

      it('describes file-based and unnamed tool requests', async () => {
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              await params.options.canUseTool(
                'Write',
                { file_path: '/src/a.ts' },
                { signal: new AbortController().signal },
              );
              await params.options.canUseTool(
                'Delete',
                {},
                { signal: new AbortController().signal },
              );
              yield {
                type: 'result',
                subtype: 'success',
                result: 'ok',
                total_cost_usd: 0,
                num_turns: 1,
                session_id: 'sdk-d',
              };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

        const descriptions: string[] = [];
        for await (const event of backend.sendMessage('sess-d', 'go')) {
          if (event.type === 'confirm-request') {
            descriptions.push(event.description);
            backend.respondToConfirmation(true, event.requestId);
          }
        }

        expect(descriptions).toEqual(['Write: /src/a.ts', 'Delete: Delete']);
      });
    });

    it('does not retry on error_max_budget_usd', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'error_max_budget_usd',
          session_id: 'sess-budget',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-budget', 'expensive query'));

      expect(sdkMock.query).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('error');
      if (events[0]?.type === 'error') {
        expect(events[0].userMessage).toContain('exceeded the cost budget');
      }
    });
  });

  describe('read-only tool permissions', () => {
    type PermissionResult =
      | { behavior: 'allow'; updatedInput: Record<string, unknown> }
      | { behavior: 'deny'; message: string; interrupt?: boolean };
    type CanUseToolFn = (
      toolName: string,
      input: Record<string, unknown>,
      options: { signal: AbortSignal },
    ) => Promise<PermissionResult>;

    let root: string;
    let workspace: string;

    beforeEach(() => {
      root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-perm-')));
      workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      fs.writeFileSync(path.join(workspace, 'notes.md'), 'inside');
      fs.writeFileSync(path.join(root, 'secret.txt'), 'outside');
      fs.symlinkSync(path.join(root, 'secret.txt'), path.join(workspace, 'link.txt'));
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    /** Run one turn whose SDK asks canUseTool once; decline any prompt shown. */
    async function decide(
      toolName: string,
      input: Record<string, unknown>,
      workspacePath: string | null = workspace,
    ): Promise<{ prompts: string[]; decision: PermissionResult | undefined; options: unknown }> {
      let decision: PermissionResult | undefined;
      let options: unknown;
      const querySpy = vi
        .fn()
        .mockImplementation(
          (params: { options: { canUseTool: CanUseToolFn; allowedTools?: string[] } }) => {
            options = params.options;
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              decision = await params.options.canUseTool(toolName, input, {
                signal: new AbortController().signal,
              });
              yield {
                type: 'result',
                subtype: 'success',
                result: 'done',
                total_cost_usd: 0,
                num_turns: 1,
                session_id: 'sdk-read',
              };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          },
        );
      installSdkMock({ query: querySpy });
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');
      const prompts: string[] = [];
      for await (const event of backend.sendMessage(
        'sess-read',
        'look',
        workspacePath ?? undefined,
      )) {
        if (event.type === 'confirm-request') {
          prompts.push(event.description);
          backend.respondToConfirmation(false, event.requestId);
        }
      }
      return { prompts, decision, options };
    }

    it('does not pre-approve read-only tools', async () => {
      const { options } = await decide('Read', { file_path: path.join(workspace, 'notes.md') });
      expect((options as { allowedTools?: string[] }).allowedTools).toBeUndefined();
    });

    it('allows a read inside the workspace without prompting', async () => {
      const input = { file_path: path.join(workspace, 'notes.md') };
      const { prompts, decision } = await decide('Read', input);
      expect(prompts).toEqual([]);
      expect(decision).toEqual({ behavior: 'allow', updatedInput: input });
    });

    it('prompts for a read outside the workspace and denies it when declined', async () => {
      const secret = path.join(root, 'secret.txt');
      const { prompts, decision } = await decide('Read', { file_path: secret });
      expect(prompts).toEqual([`Read: ${secret}`]);
      expect(decision?.behavior).toBe('deny');
    });

    it('prompts for a workspace symlink that resolves outside the workspace', async () => {
      const { prompts, decision } = await decide('Read', {
        file_path: path.join(workspace, 'link.txt'),
      });
      expect(prompts).toHaveLength(1);
      expect(decision?.behavior).toBe('deny');
    });

    it('allows Glob and Grep scoped to the workspace', async () => {
      expect((await decide('Glob', { pattern: '**/*.md' })).prompts).toEqual([]);
      expect((await decide('Grep', { pattern: 'x', path: workspace })).prompts).toEqual([]);
    });

    it('prompts for Glob and Grep that reach outside the workspace', async () => {
      expect((await decide('Glob', { pattern: `${root}/**` })).prompts).toEqual([
        `Glob: ${root}/**`,
      ]);
      expect((await decide('Grep', { pattern: 'x', path: root })).prompts).toEqual([
        `Grep: ${root}`,
      ]);
    });

    it('prompts for every read when the session has no workspace', async () => {
      const { prompts } = await decide(
        'Read',
        { file_path: path.join(workspace, 'notes.md') },
        null,
      );
      expect(prompts).toHaveLength(1);
    });
  });

  describe('conversation history tracking', () => {
    it('tracks multi-turn conversation history', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Response 1' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test-key');

      // First turn
      await collectEvents(backend.sendMessage('sess-42', 'first message'));
      // Second turn
      await collectEvents(backend.sendMessage('sess-42', 'second message'));

      // SDK was called twice
      expect(sdkMock.query).toHaveBeenCalledTimes(2);

      // Resume should reflect the history
      const resumeEvents = await collectEvents(backend.resumeSession('sess-42'));
      if (resumeEvents[0]?.type === 'text') {
        expect(resumeEvents[0].content).toContain('previous messages');
      }
    });
  });

  describe('audit logging', () => {
    it('logs user message and assistant response to audit repo', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Audited response' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const auditRepo = createMockAuditRepo();
      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test-key');
      await collectEvents(backend.sendMessage('sess-42', 'hello'));

      // At least user:message and agent:response with non-transcript metadata
      expect(auditRepo.append).toHaveBeenCalledTimes(2);
      const calls = (auditRepo.append as ReturnType<typeof vi.fn>).mock.calls as [
        [{ actionType: string; userIntent: string; details: Record<string, unknown> }],
        [{ actionType: string; userIntent: string; details: Record<string, unknown> }],
      ];
      expect(calls[0][0].actionType).toBe('user:message');
      expect(calls[0][0].userIntent).toBe('User sent a message');
      expect(calls[0][0].details).toEqual({ charLength: 5 });
      expect(calls[1][0].actionType).toBe('agent:response');
      expect(calls[1][0].userIntent).toBe('Agent sent a response');
      expect(calls[1][0].details).toEqual({ charLength: 'Audited response'.length });
    });

    it('continues even when audit repo throws', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Still works' }] },
          session_id: 'sess-42',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-42',
        },
      ]);
      installSdkMock(sdkMock);

      const auditRepo = createMockAuditRepo();
      (auditRepo.append as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('DB write failed');
      });

      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test-key');
      const events = await collectEvents(backend.sendMessage('sess-42', 'hello'));

      // Should still get response despite audit failure
      const textEvents = events.filter((e) => e.type === 'text');
      expect(textEvents).toHaveLength(1);
    });
  });

  // Story 3.5 — Cross-session memory for greeting personalization
  describe('memory context', () => {
    it('includes memory context in system prompt when getMemoryContext returns data', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Welcome back!' }] },
          session_id: 'sess-mem',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-mem',
        },
      ]);
      installSdkMock(sdkMock);

      const memoryContext = 'preferred-stack: React + TypeScript\nlast-project: TalkTerm';
      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'DJ',
        () => memoryContext,
      );
      await collectEvents(
        backend.startSession({ workspacePath: '/tmp/proj', apiKey: 'sk-ant-test-key' }),
      );

      expect(sdkMock.query).toHaveBeenCalledTimes(1);
      const callArgs = sdkMock.query.mock.calls[0] as [
        { prompt: string; options: { systemPrompt: { append: string } } },
      ];
      expect(callArgs[0].options.systemPrompt.append).toContain('cross-session-memory');
      expect(callArgs[0].options.systemPrompt.append).toContain('preferred-stack');
    });

    it('does not include memory section when getMemoryContext returns null', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello!' }] },
          session_id: 'sess-no-mem',
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          total_cost_usd: 0.001,
          num_turns: 1,
          session_id: 'sess-no-mem',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test-key',
        () => 'api-key',
        () => 'DJ',
        () => null,
      );
      await collectEvents(
        backend.startSession({ workspacePath: '/tmp/proj', apiKey: 'sk-ant-test-key' }),
      );

      const callArgs = sdkMock.query.mock.calls[0] as [
        { prompt: string; options: { systemPrompt: { append: string } } },
      ];
      expect(callArgs[0].options.systemPrompt.append).not.toContain('cross-session-memory');
    });
  });

  describe('SDK 0.3.358 wiring, fail-closed audit, trust, persona, and native prompts', () => {
    type PermissionResult =
      | { behavior: 'allow'; updatedInput: Record<string, unknown> }
      | { behavior: 'deny'; message: string; interrupt?: boolean };
    type CanUseToolFn = (
      toolName: string,
      input: Record<string, unknown>,
      options: { signal: AbortSignal },
    ) => Promise<PermissionResult>;
    type HookMatcher = {
      onFailure?: 'continue' | 'block';
      hooks: Array<
        (
          input: Record<string, unknown>,
          toolUseID: string | undefined,
          options: { signal: AbortSignal },
        ) => Promise<{ continue: boolean }>
      >;
    };

    it('always sets settingSources explicitly and defaults to []', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 's1',
        },
      ]);
      installSdkMock(sdkMock);

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      await collectEvents(backend.sendMessage('s1', 'hi', '/ws/untrusted'));

      const call = sdkMock.query.mock.calls[0] as [{ options: { settingSources?: string[] } }];
      expect(call[0].options.settingSources).toEqual([]);

      const getSettingSources = vi.fn().mockReturnValue(['project']);
      const trustedBackend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        getSettingSources,
      );
      await collectEvents(trustedBackend.sendMessage('s2', 'hi', '/ws/trusted'));
      expect(getSettingSources).toHaveBeenCalledWith('/ws/trusted');
      const trustedCall = sdkMock.query.mock.calls[1] as [
        { options: { settingSources?: string[] } },
      ];
      expect(trustedCall[0].options.settingSources).toEqual(['project']);
    });

    it('loads BMAD persona dynamically and falls back to mary paths when persona files are missing', async () => {
      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('pm.md')) {
          return Promise.resolve('# John PM Agent');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const johnBackend = new ClaudeSdkBackend(
        createMockAuditRepo(),
        () => 'sk-ant-test',
        () => 'api-key',
        () => 'User',
        () => null,
        undefined,
        undefined,
        () => [],
        () => [],
        () => 'john',
      );
      const johnContext = await johnBackend.loadBmadContext('/ws');
      expect(johnContext).toContain('# John PM Agent');

      vi.mocked(readContextFile).mockImplementation((filePath: unknown) => {
        const p = String(filePath);
        if (p.includes('analyst.md')) {
          return Promise.resolve('# Mary Fallback Analyst');
        }
        return Promise.reject(new Error('ENOENT'));
      });

      const fallbackContext = await johnBackend.loadBmadContext('/ws');
      expect(fallbackContext).toContain('# Mary Fallback Analyst');
    });

    it('registers SDK 0.3 fail-closed PreToolUse and best-effort PostToolUse/PostToolUseFailure hooks', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          total_cost_usd: 0,
          num_turns: 1,
          session_id: 's-hook',
        },
      ]);
      installSdkMock(sdkMock);
      const auditRepo = createMockAuditRepo();
      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
      await collectEvents(backend.sendMessage('s-hook', 'go', '/ws'));

      const call = sdkMock.query.mock.calls[0] as [
        { options: { hooks?: Record<string, HookMatcher[]> } },
      ];
      const hooks = call[0].options.hooks;
      expect(hooks?.PreToolUse?.[0]?.onFailure).toBe('block');

      const signal = new AbortController().signal;
      const preResult = await hooks?.PreToolUse?.[0]?.hooks[0]?.(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Write',
          tool_input: { file_path: '/ws/a.ts' },
        },
        'tu-1',
        { signal },
      );
      expect(preResult).toEqual({ continue: true });
      expect(auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's-hook',
          actionType: 'agent:tool-requested',
          outcome: 'success',
          details: { toolName: 'Write', target: '/ws/a.ts' },
        }),
      );

      // PostToolUse and PostToolUseFailure omit raw outputs / errors
      await hooks?.PostToolUse?.[0]?.hooks[0]?.(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Write',
          tool_input: { file_path: '/ws/a.ts' },
          tool_response: 'SECRET_RAW_OUTPUT',
        },
        'tu-1',
        { signal },
      );
      await hooks?.PostToolUseFailure?.[0]?.hooks[0]?.(
        {
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'Bash',
          tool_input: { command: 'TOKEN=sk-secret ls -la' },
          error: 'SECRET_STDERR',
        },
        'tu-2',
        { signal },
      );
      const logged = JSON.stringify(vi.mocked(auditRepo.append).mock.calls);
      expect(logged).not.toContain('SECRET_RAW_OUTPUT');
      expect(logged).not.toContain('SECRET_STDERR');
      expect(logged).not.toContain('sk-secret');
      expect(logged).not.toContain('ls -la');
      expect(auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'agent:tool-completed',
          outcome: 'success',
          details: { toolName: 'Write', target: '/ws/a.ts' },
        }),
      );
      expect(auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'agent:tool-failed',
          outcome: 'failure',
          details: { toolName: 'Bash' },
        }),
      );

      // Fail-closed: PreToolUse lets auditRepo.append throw so SDK onFailure: 'block' blocks the tool
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(auditRepo.append).mockImplementation(() => {
        throw new Error('disk full');
      });
      await expect(
        hooks?.PreToolUse?.[0]?.hooks[0]?.(
          { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
          'tu-3',
          { signal },
        ),
      ).rejects.toThrow('disk full');

      // Best-effort after execution: PostToolUse and PostToolUseFailure swallow errors and log
      await expect(
        hooks?.PostToolUse?.[0]?.hooks[0]?.(
          { hook_event_name: 'PostToolUse', tool_name: '', tool_input: null },
          'tu-4',
          { signal },
        ),
      ).resolves.toEqual({ continue: true });
      await expect(
        hooks?.PostToolUseFailure?.[0]?.hooks[0]?.(
          { hook_event_name: 'PostToolUseFailure', tool_name: '', tool_input: null },
          'tu-5',
          { signal },
        ),
      ).resolves.toEqual({ continue: true });
      expect(errSpy).toHaveBeenCalledTimes(2);
      errSpy.mockRestore();
    });

    it('emits safety error, marks audit_log_failed non-retryable, and interrupts active query when PreToolUse audit fails', async () => {
      let interruptSpy: ReturnType<typeof vi.fn> | undefined;
      const querySpy = vi
        .fn()
        .mockImplementation((params: { options: { hooks?: Record<string, HookMatcher[]> } }) => {
          const interrupt = vi.fn().mockRejectedValue(new Error('already stopped'));
          interruptSpy = interrupt;
          async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
            await expect(
              params.options.hooks?.PreToolUse?.[0]?.hooks[0]?.(
                {
                  hook_event_name: 'PreToolUse',
                  tool_name: 'Bash',
                  tool_input: { command: 'echo hi' },
                },
                'tu-audit-fail',
                { signal: new AbortController().signal },
              ),
            ).rejects.toThrow('sqlite busy');
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              errors: ['hook blocked'],
              session_id: 's-pre-fail',
            };
          }
          const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
            interrupt: () => Promise<void>;
          };
          g.interrupt = interrupt;
          return g;
        });
      installSdkMock({ query: querySpy });

      const auditRepo = createMockAuditRepo();
      vi.mocked(auditRepo.append).mockImplementation((entry) => {
        if (entry.actionType === 'agent:tool-requested') {
          throw new Error('sqlite busy');
        }
      });

      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
      const events = await collectEvents(backend.sendMessage('s-pre-fail', 'run bash'));

      expect(interruptSpy).toHaveBeenCalledTimes(1);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(
        events.some(
          (e) => e.type === 'error' && e.userMessage.includes("couldn't save a safety record"),
        ),
      ).toBe(true);
    });

    it('logs session:cancelled on cancelCurrentAction and survives audit errors', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let backendRef: ClaudeSdkBackend | null = null;
      const auditRepo = createMockAuditRepo();
      const querySpy = vi.fn().mockImplementation(() => {
        // eslint-disable-next-line @typescript-eslint/require-await
        async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
          backendRef?.cancelCurrentAction();
          yield { type: 'result', subtype: 'success', result: 'done', session_id: 's-cancel' };
        }
        const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
          interrupt: () => Promise<void>;
        };
        g.interrupt = vi.fn().mockResolvedValue(undefined);
        return g;
      });
      installSdkMock({ query: querySpy });
      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
      backendRef = backend;
      await collectEvents(backend.sendMessage('s-cancel', 'stop'));

      expect(auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's-cancel',
          actionType: 'session:cancelled',
          outcome: 'cancelled',
        }),
      );

      vi.mocked(auditRepo.append).mockImplementation(() => {
        throw new Error('DB closed');
      });
      await collectEvents(backend.sendMessage('s-cancel-2', 'stop again'));
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('fails closed when audit logging throws for workspace reads or user approvals', async () => {
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-fc-')));
      const ws = path.join(root, 'ws');
      fs.mkdirSync(ws);
      const insideFile = path.join(ws, 'ok.txt');
      fs.writeFileSync(insideFile, 'hello');
      try {
        const readDecisions: PermissionResult[] = [];
        const writeDecisions: PermissionResult[] = [];
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              const signal = new AbortController().signal;
              readDecisions.push(
                await params.options.canUseTool('Read', { file_path: insideFile }, { signal }),
              );
              writeDecisions.push(
                await params.options.canUseTool('Write', { file_path: insideFile }, { signal }),
              );
              yield { type: 'result', subtype: 'success', result: 'done', session_id: 's-fc' };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });

        const auditRepo = createMockAuditRepo();
        vi.mocked(auditRepo.append).mockImplementation((entry) => {
          if (entry.actionType === 'agent:tool-approved') {
            throw new Error('audit DB readonly');
          }
        });

        const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
        const events: AgentEvent[] = [];
        for await (const event of backend.sendMessage('s-fc', 'go', ws)) {
          events.push(event);
          if (event.type === 'confirm-request') {
            backend.respondToConfirmation(true, event.requestId);
          }
        }

        expect(readDecisions).toEqual([
          {
            behavior: 'deny',
            message: 'Audit logging failed; action blocked for safety.',
            interrupt: true,
          },
        ]);
        expect(writeDecisions).toEqual([
          {
            behavior: 'deny',
            message: 'Audit logging failed; action blocked for safety.',
            interrupt: true,
          },
        ]);
        expect(events.filter((e) => e.type === 'error')).toHaveLength(2);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('logs agent:tool-approved on workspace read success and user decisions', async () => {
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-aud-')));
      const ws = path.join(root, 'ws');
      fs.mkdirSync(ws);
      const insideFile = path.join(ws, 'ok.txt');
      fs.writeFileSync(insideFile, 'hello');
      try {
        const querySpy = vi
          .fn()
          .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
            async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
              const signal = new AbortController().signal;
              await params.options.canUseTool('Read', { file_path: insideFile }, { signal });
              await params.options.canUseTool('Write', { file_path: insideFile }, { signal });
              await params.options.canUseTool('Bash', { command: 'echo hi' }, { signal });
              yield { type: 'result', subtype: 'success', result: 'done', session_id: 's-aud' };
            }
            const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
              interrupt: () => Promise<void>;
            };
            g.interrupt = vi.fn().mockResolvedValue(undefined);
            return g;
          });
        installSdkMock({ query: querySpy });
        const auditRepo = createMockAuditRepo();
        const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
        let confirms = 0;
        const confirmDescriptions: string[] = [];
        for await (const event of backend.sendMessage('s-aud', 'go', ws)) {
          if (event.type === 'confirm-request') {
            confirmDescriptions.push(event.description);
            confirms += 1;
            backend.respondToConfirmation(confirms === 1, event.requestId);
          }
        }
        expect(confirmDescriptions).toContain('Bash: echo hi');
        expect(auditRepo.append).toHaveBeenCalledWith(
          expect.objectContaining({
            actionType: 'agent:tool-approved',
            details: { toolName: 'Read', target: insideFile, decisionSource: 'workspace-read' },
          }),
        );
        expect(auditRepo.append).toHaveBeenCalledWith(
          expect.objectContaining({
            actionType: 'agent:tool-approved',
            details: { toolName: 'Write', target: insideFile, decisionSource: 'user' },
          }),
        );
        expect(auditRepo.append).toHaveBeenCalledWith(
          expect.objectContaining({
            actionType: 'agent:tool-denied',
            outcome: 'cancelled',
            details: { toolName: 'Bash', decisionSource: 'user' },
          }),
        );
        expect(JSON.stringify(vi.mocked(auditRepo.append).mock.calls)).not.toContain('echo hi');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('logs agent:budget-stopped on error_max_budget_usd', async () => {
      const sdkMock = mockSdkModule([
        { type: 'result', subtype: 'error_max_budget_usd', session_id: 's-b' },
      ]);
      installSdkMock(sdkMock);
      const auditRepo = createMockAuditRepo();
      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
      await collectEvents(backend.sendMessage('s-b', 'expensive'));

      expect(auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's-b',
          actionType: 'agent:budget-stopped',
          outcome: 'failure',
        }),
      );
    });

    it('sanitizes tool_result error content', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-err',
                content: 'Error: ENOENT /secret/path stack trace',
                is_error: true,
              },
            ],
          },
          session_id: 's-san',
        },
        { type: 'result', subtype: 'success', result: 'ok', session_id: 's-san' },
      ]);
      installSdkMock(sdkMock);
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      const events = await collectEvents(backend.sendMessage('s-san', 'go'));

      expect(events).toContainEqual({
        type: 'progress',
        step: 'A tool step encountered an issue',
        status: 'failed',
      });
      expect(JSON.stringify(events)).not.toContain('ENOENT');
      expect(JSON.stringify(events)).not.toContain('/secret/path');
    });

    it('maps system session_writes_lost to a friendly disk-full error with retry option', async () => {
      const sdkMock = mockSdkModule([
        {
          type: 'system',
          subtype: 'session_writes_lost',
          error_code: 'ENOSPC',
          lost: ['transcript'],
          session_id: 's-disk',
        },
      ]);
      installSdkMock(sdkMock);
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      const events = await collectEvents(backend.sendMessage('s-disk', 'go'));

      expect(events).toEqual([
        {
          type: 'error',
          userMessage:
            "Your disk appears to be full, so recent session progress couldn't be saved. Free up some disk space and try again.",
          recoveryOptions: [
            { label: 'Try again', action: 'retry', description: 'Retry after freeing disk space' },
          ],
        },
      ]);
    });

    it('emits plain-language auth-status renewal notices for expired or soon-expiring credential_expires_at', async () => {
      const soonIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const pastIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const farIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();

      const sdkMock = mockSdkModule([
        {
          type: 'result',
          subtype: 'success',
          result: 'soon',
          credential_expires_at: soonIso,
          session_id: 's-exp',
        },
      ]);
      installSdkMock(sdkMock);
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      const soonEvents = await collectEvents(backend.sendMessage('s-exp', 'go'));
      expect(soonEvents[0]?.type).toBe('auth-status');
      expect(soonEvents[1]).toEqual({ type: 'complete', summary: 'soon' });

      installSdkMock(
        mockSdkModule([
          {
            type: 'result',
            subtype: 'success',
            result: 'past',
            credential_expires_at: pastIso,
            session_id: 's-exp',
          },
        ]),
      );
      const pastEvents = await collectEvents(backend.sendMessage('s-exp', 'go'));
      expect(pastEvents[0]?.type).toBe('auth-status');
      if (pastEvents[0]?.type === 'auth-status') {
        expect(pastEvents[0].message).toContain('expired');
      }

      installSdkMock(
        mockSdkModule([
          {
            type: 'result',
            subtype: 'success',
            result: 'far',
            credential_expires_at: farIso,
            session_id: 's-exp',
          },
        ]),
      );
      const farEvents = await collectEvents(backend.sendMessage('s-exp', 'go'));
      expect(farEvents).toEqual([{ type: 'complete', summary: 'far' }]);
    });

    it('handles native AskUserQuestion, fails closed on audit error, and responds with updatedInput.answers', async () => {
      const decisions: PermissionResult[] = [];
      const input = {
        questions: [
          {
            question: 'Which framework?',
            header: 'Framework',
            options: [{ label: 'React' }, { label: 'Vue' }],
            multiSelect: false,
          },
          {
            question: 'Need auth?',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      };
      const querySpy = vi
        .fn()
        .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
          async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
            decisions.push(
              await params.options.canUseTool('AskUserQuestion', input, {
                signal: new AbortController().signal,
              }),
            );
            yield { type: 'result', subtype: 'success', result: 'answered', session_id: 's-q' };
          }
          const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
            interrupt: () => Promise<void>;
          };
          g.interrupt = vi.fn().mockResolvedValue(undefined);
          return g;
        });
      installSdkMock({ query: querySpy });

      const auditRepo = createMockAuditRepo();
      const backend = new ClaudeSdkBackend(auditRepo, () => 'sk-ant-test');
      const events: AgentEvent[] = [];
      for await (const event of backend.sendMessage('s-q', 'ask')) {
        events.push(event);
        if (event.type === 'questions-requested') {
          backend.respondToQuestions(
            { 'Which framework?': 'React', 'Need auth?': 'Yes' },
            event.requestId,
          );
        }
      }

      const qEvent = events.find((e) => e.type === 'questions-requested');
      expect(qEvent).toBeDefined();
      if (qEvent?.type === 'questions-requested') {
        expect(qEvent.requestId).toBeTruthy();
        expect(qEvent.questionSet).toEqual({
          kind: 'questions',
          preamble: 'Please answer a few quick questions:',
          questions: [
            {
              index: 1,
              title: 'Framework',
              body: 'Which framework?',
              suggestions: ['React', 'Vue'],
            },
            {
              index: 2,
              title: 'Need auth?',
              body: 'Need auth?',
              suggestions: ['Yes', 'No'],
            },
          ],
        });
      }
      expect(decisions).toEqual([
        {
          behavior: 'allow',
          updatedInput: {
            ...input,
            answers: { 'Which framework?': 'React', 'Need auth?': 'Yes' },
          },
        },
      ]);
      expect(auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'agent:tool-approved',
          details: expect.objectContaining({
            toolName: 'AskUserQuestion',
            decisionSource: 'user',
          }) as Record<string, unknown>,
        }),
      );

      // Fail-closed when audit write throws during respondToQuestions
      vi.mocked(auditRepo.append).mockImplementation((entry) => {
        if (entry.actionType === 'agent:tool-approved') {
          throw new Error('audit fail');
        }
      });
      decisions.length = 0;
      const failEvents: AgentEvent[] = [];
      for await (const event of backend.sendMessage('s-q-fail', 'ask')) {
        failEvents.push(event);
        if (event.type === 'questions-requested') {
          backend.respondToQuestions({ 'Which framework?': 'React' }, event.requestId);
        }
      }
      expect(decisions).toEqual([
        {
          behavior: 'deny',
          message: 'Audit logging failed; action blocked for safety.',
          interrupt: true,
        },
      ]);
      expect(failEvents.some((e) => e.type === 'error')).toBe(true);
    });

    it('cancels pending AskUserQuestion on cancelCurrentAction and abort signal', async () => {
      const controller = new AbortController();
      const decisions: PermissionResult[] = [];
      const input = { questions: [{ question: 'Pick one?' }] };
      const querySpy = vi
        .fn()
        .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
          async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
            decisions.push(
              await params.options.canUseTool('AskUserQuestion', input, {
                signal: controller.signal,
              }),
            );
            yield { type: 'result', subtype: 'success', result: 'done', session_id: 's-qa' };
          }
          const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
            interrupt: () => Promise<void>;
          };
          g.interrupt = vi.fn().mockResolvedValue(undefined);
          return g;
        });
      installSdkMock({ query: querySpy });
      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      for await (const event of backend.sendMessage('s-qa', 'ask')) {
        if (event.type === 'questions-requested') {
          controller.abort();
        }
      }
      expect(decisions).toEqual([
        { behavior: 'deny', message: 'Request was cancelled.', interrupt: true },
      ]);
      // Calling respondToQuestions when nothing is pending is a no-op
      expect(() => {
        backend.respondToQuestions({ a: 'b' }, 'missing-q');
      }).not.toThrow();
    });

    it('handles native ExitPlanMode by emitting plan-proposed and delegating approval to askUser', async () => {
      const decisions: PermissionResult[] = [];
      const planMarkdown = '# Plan\n1. Build feature';
      const querySpy = vi
        .fn()
        .mockImplementation((params: { options: { canUseTool: CanUseToolFn } }) => {
          async function* gen(): AsyncGenerator<Record<string, unknown>, void> {
            decisions.push(
              await params.options.canUseTool(
                'ExitPlanMode',
                { plan: planMarkdown },
                { signal: new AbortController().signal },
              ),
            );
            yield { type: 'result', subtype: 'success', result: 'approved', session_id: 's-plan' };
          }
          const g = gen() as AsyncGenerator<Record<string, unknown>, void> & {
            interrupt: () => Promise<void>;
          };
          g.interrupt = vi.fn().mockResolvedValue(undefined);
          return g;
        });
      installSdkMock({ query: querySpy });

      const backend = new ClaudeSdkBackend(createMockAuditRepo(), () => 'sk-ant-test');
      const events: AgentEvent[] = [];
      for await (const event of backend.sendMessage('s-plan', 'plan it')) {
        events.push(event);
        if (event.type === 'confirm-request') {
          backend.respondToConfirmation(true, event.requestId);
        }
      }
      expect(events).toContainEqual({ type: 'plan-proposed', planMarkdown });
      expect(events.some((e) => e.type === 'confirm-request' && e.action === 'ExitPlanMode')).toBe(
        true,
      );
      expect(decisions).toEqual([{ behavior: 'allow', updatedInput: { plan: planMarkdown } }]);
    });
  });
});
