import {
  classifyError,
  createUserFriendlyMessage,
  recoveryOptionsForCategory,
} from '../../shared/types/domain/agent-error';
import { IPC_CHANNELS } from '../../shared/types/domain/ipc-channels';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import type { SessionRepository } from '../../shared/types/ports/session-repository';
import type { AgentMessageRouter } from '../agent/agent-message-router';
import {
  cancelRouterOperations,
  enqueueRouterOperation,
  type IPCMain,
  type IPCRegistrar,
} from './ipc-registrar';
import { validateString } from './validate-string';

export interface WebContents {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed?(): boolean;
}

function parseQuestionAnswers(value: unknown): Record<string, string> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const parsed: Record<string, string> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (typeof entryValue !== 'string') {
      return null;
    }
    Object.defineProperty(parsed, key, {
      value: entryValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return parsed;
}

export class AgentIPCHandler implements IPCRegistrar {
  constructor(
    private readonly router: AgentMessageRouter,
    private readonly getWebContents: () => WebContents | null,
    private readonly sessionRepo?: SessionRepository,
    private readonly auditRepo?: AuditRepository,
  ) {}

  private getUsableWebContents(): WebContents | null {
    const wc = this.getWebContents();
    if (wc === null || wc.isDestroyed?.() === true) {
      return null;
    }
    return wc;
  }

  /**
   * Cancels the active agent turn (including any pending tool-permission prompt)
   * and invalidates queued router operations (e.g. on AGENT_CANCEL or window close).
   */
  cancelActiveOperations(): void {
    cancelRouterOperations(this.router);
    this.router.cancel();
  }

  register(ipcMain: IPCMain): void {
    // Set up event forwarding once during registration
    this.router.onEvent((event) => {
      const webContents = this.getUsableWebContents();
      if (webContents !== null) {
        webContents.send(IPC_CHANNELS.AGENT_MESSAGE, event);
      }
    });

    ipcMain.handle(
      IPC_CHANNELS.AGENT_ACTION,
      async (_event: unknown, sessionId: unknown, message: unknown) => {
        const webContents = this.getUsableWebContents();
        if (webContents === null) {
          throw new Error('No active window');
        }

        const validSessionId = validateString(sessionId, 'sessionId');
        const validMessage = validateString(message, 'message');

        await enqueueRouterOperation(
          this.router,
          async () => {
            try {
              const session = this.sessionRepo?.findById(validSessionId);
              const workspacePath = session?.workspacePath;
              await this.router.sendMessage(validSessionId, validMessage, workspacePath);
            } catch (err: unknown) {
              console.error('[AgentIPC] Error handling agent action:', err);
              const category = classifyError(err);
              this.getUsableWebContents()?.send(IPC_CHANNELS.AGENT_MESSAGE, {
                type: 'error',
                userMessage: createUserFriendlyMessage(category),
                recoveryOptions: recoveryOptionsForCategory(category),
              });
            }
          },
          { cancellable: true },
        );
      },
    );

    ipcMain.on(IPC_CHANNELS.AGENT_CANCEL, () => {
      this.cancelActiveOperations();
    });

    ipcMain.on(
      IPC_CHANNELS.AGENT_CONFIRM,
      (_event: unknown, approved: unknown, requestId: unknown) => {
        if (
          typeof approved !== 'boolean' ||
          typeof requestId !== 'string' ||
          requestId.trim() === ''
        ) {
          console.warn('[AgentIPC] Ignoring agent:confirm with invalid payload');
          return;
        }
        this.router.respondToConfirmation(approved, requestId.trim());
      },
    );

    ipcMain.on(
      IPC_CHANNELS.AGENT_ANSWER_QUESTIONS,
      (_event: unknown, answers: unknown, requestId: unknown) => {
        const parsedAnswers = parseQuestionAnswers(answers);
        if (parsedAnswers === null || typeof requestId !== 'string' || requestId.trim() === '') {
          console.warn('[AgentIPC] Ignoring agent:answer-questions with invalid payload');
          return;
        }
        this.router.respondToQuestions(parsedAnswers, requestId.trim());
      },
    );

    const auditRepo = this.auditRepo;
    if (auditRepo !== undefined) {
      ipcMain.handle(
        IPC_CHANNELS.AUDIT_GET_SESSION_HISTORY,
        (_event: unknown, sessionId: unknown) => {
          const validSessionId = validateString(sessionId, 'Session ID');
          return auditRepo.findBySession(validSessionId);
        },
      );
    }
  }
}
