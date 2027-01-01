import { describe, it, expect } from 'vitest';
import { IPC_CHANNELS } from './ipc-channels';

describe('IPC_CHANNELS', () => {
  it('all channels follow namespace:verb pattern', () => {
    for (const [_key, channel] of Object.entries(IPC_CHANNELS)) {
      expect(channel).toMatch(/^[a-z]+:[a-z][-a-z]*$/);
    }
  });

  it('has no duplicate channel values', () => {
    const values = Object.values(IPC_CHANNELS);
    expect(new Set(values).size).toBe(values.length);
  });

  it('defines Phase 1 channels for questions, workspace trust, file upload, and audit history', () => {
    expect(IPC_CHANNELS.AGENT_ANSWER_QUESTIONS).toBe('agent:answer-questions');
    expect(IPC_CHANNELS.WORKSPACE_ASSESS_TRUST).toBe('workspace:assess-trust');
    expect(IPC_CHANNELS.WORKSPACE_SET_TRUST).toBe('workspace:set-trust');
    expect(IPC_CHANNELS.FILE_UPLOAD_DIALOG).toBe('file:upload-dialog');
    expect(IPC_CHANNELS.AUDIT_GET_SESSION_HISTORY).toBe('audit:get-session-history');
  });
});
