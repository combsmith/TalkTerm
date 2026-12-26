import { describe, expect, it } from 'vitest';
import { summarizeFindingsForUser, type UntrustedConfigFinding } from './workspace-trust';

function makeFinding(overrides: Partial<UntrustedConfigFinding> = {}): UntrustedConfigFinding {
  return {
    filePath: '/workspace/CLAUDE.md',
    relativePath: 'CLAUDE.md',
    kind: 'claude-instructions',
    sha256: 'abc123',
    plainSummary: 'Written instructions telling the AI assistant how to behave in this folder.',
    executesCommands: false,
    ...overrides,
  };
}

describe('summarizeFindingsForUser', () => {
  it('returns an empty string when there are no findings', () => {
    expect(summarizeFindingsForUser([])).toBe('');
  });

  it('summarizes a single non-command finding in plain language', () => {
    const summary = summarizeFindingsForUser([makeFinding()]);
    expect(summary).toContain('a file');
    expect(summary).toContain('instructions written for AI assistants');
    expect(summary).not.toContain('run programs or commands');
    expect(summary).not.toMatch(/sha|json|mcp|hook/i);
  });

  it('summarizes multiple non-command findings with count', () => {
    const summary = summarizeFindingsForUser([
      makeFinding(),
      makeFinding({
        filePath: '/workspace/AGENTS.md',
        relativePath: 'AGENTS.md',
        kind: 'agents-instructions',
      }),
    ]);
    expect(summary).toContain('2 files');
    expect(summary).toContain('instructions written for AI assistants');
    expect(summary).not.toContain('run programs or commands');
  });

  it('warns clearly when a single finding can execute commands', () => {
    const summary = summarizeFindingsForUser([
      makeFinding({
        filePath: '/workspace/.mcp.json',
        relativePath: '.mcp.json',
        kind: 'mcp-config',
        executesCommands: true,
      }),
    ]);
    expect(summary).toContain('a file');
    expect(summary).toContain('run programs or commands');
    expect(summary).not.toMatch(/sha|json|mcp|hook/i);
  });

  it('warns clearly when any of multiple findings can execute commands', () => {
    const summary = summarizeFindingsForUser([
      makeFinding({ executesCommands: false }),
      makeFinding({
        filePath: '/workspace/.claude/settings.json',
        relativePath: '.claude/settings.json',
        kind: 'claude-settings-hooks',
        executesCommands: true,
      }),
    ]);
    expect(summary).toContain('2 files');
    expect(summary).toContain('run programs or commands');
  });
});
