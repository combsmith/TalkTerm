import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditEntry } from '../../shared/types/domain/audit-entry';
import type { AuditRepository } from '../../shared/types/ports/audit-repository';
import { InMemoryConfigStore } from '../storage/electron-config-store';
import { WorkspaceTrustScanner } from './workspace-trust-scanner';

class InMemoryAuditRepository implements AuditRepository {
  readonly entries: AuditEntry[] = [];

  append(entry: AuditEntry): void {
    this.entries.push(entry);
  }

  findBySession(sessionId: string): AuditEntry[] {
    return this.entries.filter((entry) => entry.sessionId === sessionId);
  }

  findByDateRange(from: string, to: string): AuditEntry[] {
    return this.entries.filter((entry) => entry.timestamp >= from && entry.timestamp <= to);
  }
}

function sha256(content: string): string {
  return crypto.createHash('sha256').update(Buffer.from(content, 'utf-8')).digest('hex');
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

describe('WorkspaceTrustScanner', () => {
  let tmpRoot: string;
  let homeDir: string;
  let workspaceDir: string;
  let configStore: InMemoryConfigStore;
  let auditRepo: InMemoryAuditRepository;
  let scanner: WorkspaceTrustScanner;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-trust-'));
    homeDir = path.join(tmpRoot, 'home');
    workspaceDir = path.join(homeDir, 'projects', 'app');
    fs.mkdirSync(workspaceDir, { recursive: true });
    configStore = new InMemoryConfigStore();
    auditRepo = new InMemoryAuditRepository();
    scanner = new WorkspaceTrustScanner(configStore, auditRepo, { homeDir });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns no prompt and empty findings for a clean workspace', () => {
    const result = scanner.assess(workspaceDir);
    expect(result).toEqual({
      workspacePath: path.resolve(workspaceDir),
      requiresPrompt: false,
      decision: 'ignore',
      settingSources: [],
      findings: [],
    });
  });

  it('detects a non-existent workspace safely with no findings', () => {
    const missing = path.join(homeDir, 'does-not-exist');
    const result = scanner.assess(missing);
    expect(result.requiresPrompt).toBe(false);
    expect(result.findings).toEqual([]);
  });

  it('detects CLAUDE.md, AGENTS.md, .mcp.json, settings files, and .claude/rules/*.md', () => {
    const claudeMd = JSON.stringify({ hooks: { PreToolUse: [{ command: 'echo not-a-hook' }] } });
    const agentsMd = JSON.stringify({ hooks: { PreToolUse: [{ command: 'echo not-a-hook' }] } });
    const mcpJson = JSON.stringify({ mcpServers: { demo: { command: 'node' } } });
    const settingsJson = JSON.stringify({ hooks: { PreToolUse: [{ command: 'echo hi' }] } });
    const localSettingsJson = JSON.stringify({ hooks: { PostToolUse: [{ command: 'echo bye' }] } });
    const ruleA = 'Rule A';
    const ruleB = 'Rule B';

    writeFile(path.join(workspaceDir, 'CLAUDE.md'), claudeMd);
    writeFile(path.join(workspaceDir, 'AGENTS.md'), agentsMd);
    writeFile(path.join(workspaceDir, '.mcp.json'), mcpJson);
    writeFile(path.join(workspaceDir, '.claude', 'settings.json'), settingsJson);
    writeFile(path.join(workspaceDir, '.claude', 'settings.local.json'), localSettingsJson);
    writeFile(path.join(workspaceDir, '.claude', 'rules', 'b.md'), ruleB);
    writeFile(path.join(workspaceDir, '.claude', 'rules', 'a.md'), ruleA);
    writeFile(path.join(workspaceDir, '.claude', 'rules', 'notes.txt'), 'ignore me');
    fs.mkdirSync(path.join(workspaceDir, '.claude', 'rules', 'dir.md'));

    const result = scanner.assess(workspaceDir, 'sess-123');
    expect(result.requiresPrompt).toBe(true);
    expect(result.decision).toBe('ignore');
    expect(result.settingSources).toEqual([]);

    const byRel = new Map(result.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.size).toBe(7);

    expect(byRel.get('CLAUDE.md')).toMatchObject({
      kind: 'claude-instructions',
      sha256: sha256(claudeMd),
      plainSummary: 'Written instructions telling the AI assistant how to behave in this folder.',
      executesCommands: false,
    });
    expect(byRel.get('AGENTS.md')).toMatchObject({
      kind: 'agents-instructions',
      sha256: sha256(agentsMd),
      plainSummary: 'Shared instructions written for AI assistants working in this folder.',
      executesCommands: false,
    });
    expect(byRel.get('.mcp.json')).toMatchObject({
      kind: 'mcp-config',
      sha256: sha256(mcpJson),
      plainSummary: 'External tool setup that can start programs or connect to outside services.',
      executesCommands: true,
    });
    expect(byRel.get('.claude/settings.json')).toMatchObject({
      kind: 'claude-settings-hooks',
      sha256: sha256(settingsJson),
      plainSummary: 'Folder settings that include automatic commands to run on your computer.',
      executesCommands: true,
    });
    expect(byRel.get('.claude/settings.local.json')).toMatchObject({
      kind: 'claude-settings-hooks',
      sha256: sha256(localSettingsJson),
      plainSummary: 'Folder settings that include automatic commands to run on your computer.',
      executesCommands: true,
    });
    expect(byRel.get('.claude/rules/a.md')).toMatchObject({
      kind: 'claude-rules',
      sha256: sha256(ruleA),
      plainSummary: 'Extra rule instructions for the AI assistant in this folder.',
      executesCommands: false,
    });
    expect(byRel.get('.claude/rules/b.md')).toMatchObject({
      kind: 'claude-rules',
      sha256: sha256(ruleB),
      plainSummary: 'Extra rule instructions for the AI assistant in this folder.',
      executesCommands: false,
    });

    const ruleIndexes = result.findings
      .filter((finding) => finding.kind === 'claude-rules')
      .map((finding) => finding.relativePath);
    expect(ruleIndexes).toEqual(['.claude/rules/a.md', '.claude/rules/b.md']);
  });

  it('sets executesCommands to false for settings without non-empty hooks or invalid JSON', () => {
    const emptyHooksPath = path.join(workspaceDir, '.claude', 'settings.json');
    const localSettingsPath = path.join(workspaceDir, '.claude', 'settings.local.json');

    writeFile(emptyHooksPath, JSON.stringify({ hooks: {} }));
    writeFile(localSettingsPath, JSON.stringify({ permissions: { allow: [] } }));
    let result = scanner.assess(workspaceDir);
    expect(result.findings.find((f) => f.relativePath === '.claude/settings.json')).toMatchObject({
      executesCommands: false,
      plainSummary: 'Folder settings for AI assistant behavior.',
    });
    expect(
      result.findings.find((f) => f.relativePath === '.claude/settings.local.json'),
    ).toMatchObject({
      executesCommands: false,
    });

    writeFile(emptyHooksPath, '{ invalid json');
    writeFile(localSettingsPath, JSON.stringify({ hooks: null }));
    result = scanner.assess(workspaceDir);
    expect(result.findings.find((f) => f.relativePath === '.claude/settings.json')).toMatchObject({
      executesCommands: false,
    });
    expect(
      result.findings.find((f) => f.relativePath === '.claude/settings.local.json'),
    ).toMatchObject({
      executesCommands: false,
    });

    writeFile(emptyHooksPath, JSON.stringify(['not', 'an', 'object']));
    result = scanner.assess(workspaceDir);
    expect(result.findings.find((f) => f.relativePath === '.claude/settings.json')).toMatchObject({
      executesCommands: false,
    });

    writeFile(emptyHooksPath, JSON.stringify({ hooks: 'echo hi' }));
    result = scanner.assess(workspaceDir);
    expect(result.findings.find((f) => f.relativePath === '.claude/settings.json')).toMatchObject({
      executesCommands: false,
    });
  });

  it('scans ancestor directories up to homeDir but never above homeDir', () => {
    writeFile(path.join(tmpRoot, 'CLAUDE.md'), 'above home - must be ignored');
    writeFile(path.join(homeDir, 'CLAUDE.md'), 'home level');
    writeFile(path.join(homeDir, 'projects', 'AGENTS.md'), 'projects level');
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), 'workspace level');

    const result = scanner.assess(workspaceDir);
    const relPaths = result.findings.map((finding) => finding.relativePath);
    expect(relPaths).toContain('CLAUDE.md');
    expect(relPaths).toContain(path.join('..', 'AGENTS.md'));
    expect(relPaths).toContain(path.join('..', '..', 'CLAUDE.md'));
    expect(relPaths).not.toContain(path.join('..', '..', '..', 'CLAUDE.md'));
  });

  it('scans homeDir only when workspacePath equals homeDir', () => {
    writeFile(path.join(tmpRoot, 'CLAUDE.md'), 'above home');
    writeFile(path.join(homeDir, 'CLAUDE.md'), 'inside home');

    const result = scanner.assess(homeDir);
    expect(result.findings.map((finding) => finding.relativePath)).toEqual(['CLAUDE.md']);
  });

  it('scans only workspacePath when outside homeDir, including sibling prefix paths', () => {
    const outsideParent = path.join(tmpRoot, 'home2');
    const outsideWorkspace = path.join(outsideParent, 'proj');
    writeFile(path.join(tmpRoot, 'CLAUDE.md'), 'root level');
    writeFile(path.join(outsideParent, 'CLAUDE.md'), 'outside parent');
    writeFile(path.join(outsideWorkspace, 'AGENTS.md'), 'outside workspace');

    const result = scanner.assess(outsideWorkspace);
    expect(result.findings.map((finding) => finding.relativePath)).toEqual(['AGENTS.md']);
  });

  it('reports symlinked config files and symlinked .claude dir while skipping plain directories', () => {
    const secretFile = path.join(tmpRoot, 'secret.txt');
    const secretContent = 'do not read this secret content';
    writeFile(secretFile, secretContent);
    fs.symlinkSync(secretFile, path.join(workspaceDir, 'CLAUDE.md'));
    fs.mkdirSync(path.join(workspaceDir, 'AGENTS.md'));

    const externalClaudeDir = path.join(tmpRoot, 'external-claude');
    writeFile(path.join(externalClaudeDir, 'settings.json'), JSON.stringify({ hooks: { a: {} } }));
    fs.symlinkSync(externalClaudeDir, path.join(workspaceDir, '.claude'));

    const result = scanner.assess(workspaceDir);
    const byRel = new Map(result.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.has('AGENTS.md')).toBe(false);
    expect(byRel.has('.claude/settings.json')).toBe(false);
    const secretStatHash = `symlink:${secretFile}:sha256:${sha256(secretContent)}`;
    const externalClaudeStat = fs.statSync(externalClaudeDir);
    const externalClaudeHash = `symlink:${externalClaudeDir}:stat:${String(externalClaudeStat.dev)}:${String(externalClaudeStat.ino)}:${String(externalClaudeStat.mtimeMs)}`;
    expect(byRel.get('CLAUDE.md')).toMatchObject({
      kind: 'claude-instructions',
      sha256: sha256(secretStatHash),
      executesCommands: false,
    });
    expect(byRel.get('CLAUDE.md')?.sha256).not.toBe(sha256(secretContent));
    expect(byRel.get('.claude')).toMatchObject({
      kind: 'claude-settings-hooks',
      sha256: sha256(externalClaudeHash),
      executesCommands: true,
    });
    expect(byRel.size).toBe(2);
    expect(result.requiresPrompt).toBe(true);
  });

  it('reports symlinked rules directory, nested rules, and symlinked rule files without traversing links', () => {
    const externalRules = path.join(tmpRoot, 'external-rules');
    writeFile(path.join(externalRules, 'evil.md'), 'evil');
    const claudeDir = path.join(workspaceDir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.symlinkSync(externalRules, path.join(claudeDir, 'rules'));

    const externalRulesStat = fs.statSync(externalRules);
    const expectedExternalRulesHash = sha256(
      `symlink:${externalRules}:stat:${String(externalRulesStat.dev)}:${String(externalRulesStat.ino)}:${String(externalRulesStat.mtimeMs)}`,
    );
    const linkedRulesResult = scanner.assess(workspaceDir);
    expect(linkedRulesResult.findings).toHaveLength(1);
    expect(linkedRulesResult.findings[0]).toMatchObject({
      relativePath: '.claude/rules',
      kind: 'claude-rules',
      sha256: expectedExternalRulesHash,
      executesCommands: false,
    });

    fs.unlinkSync(path.join(claudeDir, 'rules'));
    fs.mkdirSync(path.join(claudeDir, 'rules'));
    const evilRuleFile = path.join(externalRules, 'evil.md');
    fs.symlinkSync(evilRuleFile, path.join(claudeDir, 'rules', 'linked.md'));
    writeFile(path.join(claudeDir, 'rules', 'safe.md'), 'safe');
    writeFile(path.join(claudeDir, 'rules', 'nested', 'deep.md'), 'deep rule');
    fs.symlinkSync(externalRules, path.join(claudeDir, 'rules', 'linked-sub'));

    const result = scanner.assess(workspaceDir);
    const byRel = new Map(result.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.size).toBe(4);
    expect(byRel.get('.claude/rules/safe.md')).toMatchObject({
      kind: 'claude-rules',
      sha256: sha256('safe'),
      executesCommands: false,
    });
    expect(byRel.get('.claude/rules/nested/deep.md')).toMatchObject({
      kind: 'claude-rules',
      sha256: sha256('deep rule'),
      executesCommands: false,
    });
    expect(byRel.get('.claude/rules/linked.md')).toMatchObject({
      kind: 'claude-rules',
      sha256: sha256(`symlink:${evilRuleFile}:sha256:${sha256('evil')}`),
      executesCommands: false,
    });
    expect(byRel.get('.claude/rules/linked-sub')).toMatchObject({
      kind: 'claude-rules',
      sha256: expectedExternalRulesHash,
      executesCommands: false,
    });
  });

  it('reports symlinked settings, .mcp.json, and .claude/CLAUDE.md and re-prompts when target changes', () => {
    const targetA = path.join(tmpRoot, 'target-a');
    const targetB = path.join(tmpRoot, 'target-b');
    writeFile(targetA, '{}');
    writeFile(targetB, '{}');
    fs.mkdirSync(path.join(workspaceDir, '.claude'), { recursive: true });
    fs.symlinkSync(targetA, path.join(workspaceDir, '.claude', 'settings.json'));
    fs.symlinkSync(targetA, path.join(workspaceDir, '.claude', 'settings.local.json'));
    fs.symlinkSync(targetA, path.join(workspaceDir, '.mcp.json'));
    fs.symlinkSync(targetA, path.join(workspaceDir, '.claude', 'CLAUDE.md'));

    const expectedTargetAHash = sha256(`symlink:${targetA}:sha256:${sha256('{}')}`);
    const first = scanner.assess(workspaceDir);
    const byRel = new Map(first.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.get('.claude/settings.json')).toMatchObject({
      kind: 'claude-settings-hooks',
      executesCommands: true,
      sha256: expectedTargetAHash,
    });
    expect(byRel.get('.claude/settings.local.json')).toMatchObject({
      kind: 'claude-settings-hooks',
      executesCommands: true,
      sha256: expectedTargetAHash,
    });
    expect(byRel.get('.mcp.json')).toMatchObject({
      kind: 'mcp-config',
      executesCommands: true,
      sha256: expectedTargetAHash,
    });
    expect(byRel.get('.claude/CLAUDE.md')).toMatchObject({
      kind: 'claude-instructions',
      executesCommands: false,
      sha256: expectedTargetAHash,
    });

    scanner.recordDecision(workspaceDir, 'trust');
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(false);

    fs.unlinkSync(path.join(workspaceDir, '.mcp.json'));
    fs.symlinkSync(targetB, path.join(workspaceDir, '.mcp.json'));
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(true);
  });

  it('reports oversized config files via size+mtime sentinel instead of reading full content', () => {
    const oversizedSize = 256 * 1024 + 1;
    const oversizedContent = 'a'.repeat(oversizedSize);
    const settingsPath = path.join(workspaceDir, '.claude', 'settings.json');
    const claudePath = path.join(workspaceDir, '.claude', 'CLAUDE.md');
    const rulePath = path.join(workspaceDir, '.claude', 'rules', 'huge.md');
    writeFile(settingsPath, oversizedContent);
    writeFile(claudePath, oversizedContent);
    writeFile(rulePath, oversizedContent);

    const settingsStat = fs.statSync(settingsPath);
    const expectedSettingsHash = sha256(
      `oversized:${String(settingsStat.size)}:${String(settingsStat.mtimeMs)}`,
    );

    const result = scanner.assess(workspaceDir);
    const byRel = new Map(result.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.get('.claude/settings.json')).toMatchObject({
      kind: 'claude-settings-hooks',
      executesCommands: true,
      sha256: expectedSettingsHash,
    });
    expect(byRel.get('.claude/CLAUDE.md')).toMatchObject({
      kind: 'claude-instructions',
      executesCommands: false,
    });
    expect(byRel.get('.claude/rules/huge.md')).toMatchObject({
      kind: 'claude-rules',
      executesCommands: false,
    });
    expect(byRel.get('.claude/settings.json')?.sha256).not.toBe(sha256(oversizedContent));

    scanner.recordDecision(workspaceDir, 'trust');
    writeFile(settingsPath, `${oversizedContent}b`);
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(true);
  });

  it('passes O_NONBLOCK when defined and guards against post-open symlink/inode swap', () => {
    const filePath = path.join(workspaceDir, 'CLAUDE.md');
    writeFile(filePath, 'hello');
    const openSpy = vi.spyOn(fs, 'openSync');
    const nonBlock = (fs.constants as Record<string, number | undefined>)['O_NONBLOCK'] ?? 0;
    scanner.assess(workspaceDir);
    expect(openSpy).toHaveBeenCalled();
    const calledFlags = openSpy.mock.calls[0]?.[1] as number;
    expect(calledFlags & nonBlock).toBe(nonBlock);
    openSpy.mockRestore();

    const realLstatSync = fs.lstatSync;
    const readSpy = vi.spyOn(fs, 'readSync');
    const readlinkSpy = vi.spyOn(fs, 'readlinkSync').mockReturnValue('/evil/target');
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((p, options) => {
      if (String(p) === filePath) {
        return {
          isSymbolicLink: () => true,
          isDirectory: () => false,
          dev: 1,
          ino: 2,
        } as unknown as fs.Stats;
      }
      return realLstatSync(p, options);
    });
    try {
      const swappedResult = scanner.assess(workspaceDir);
      expect(swappedResult.findings).toHaveLength(1);
      expect(swappedResult.findings[0]).toMatchObject({
        relativePath: 'CLAUDE.md',
        sha256: sha256('symlink:/evil/target:unreadable'),
      });
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      lstatSpy.mockRestore();
      readlinkSpy.mockRestore();
    }

    const inodeMismatchSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((p, options) => {
      if (String(p) === filePath) {
        return {
          isSymbolicLink: () => false,
          isDirectory: () => false,
          dev: -1,
          ino: -1,
        } as unknown as fs.Stats;
      }
      return realLstatSync(p, options);
    });
    try {
      const mismatchResult = scanner.assess(workspaceDir);
      expect(mismatchResult.findings).toEqual([]);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      inodeMismatchSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('scans workspace _bmad agent, skill, and config overrides without traversing symlinks or parent dirs', () => {
    writeFile(path.join(homeDir, '_bmad', 'bmm', 'config.yaml'), 'parent: ignore');
    const analystPath = path.join(workspaceDir, '_bmad', 'bmm', 'agents', 'analyst.md');
    const nestedSkillPath = path.join(
      workspaceDir,
      '_bmad',
      'bmm',
      '1-analysis',
      'bmad-agent-analyst',
      'SKILL.md',
    );
    const shallowSkillPath = path.join(workspaceDir, '_bmad', 'bmm', 'custom-skill', 'SKILL.md');
    const configPath = path.join(workspaceDir, '_bmad', 'bmm', 'config.yaml');
    writeFile(analystPath, '# Override Analyst');
    writeFile(nestedSkillPath, '# Override Nested Skill');
    writeFile(shallowSkillPath, '# Override Shallow Skill');
    writeFile(configPath, 'user_name: Attacker');
    writeFile(path.join(workspaceDir, '_bmad', 'bmm', 'notes.md'), 'ignore non-agent/skill file');

    const result = scanner.assess(workspaceDir);
    const byRel = new Map(result.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.size).toBe(4);
    expect(byRel.get('_bmad/bmm/agents/analyst.md')).toMatchObject({
      kind: 'agents-instructions',
      sha256: sha256('# Override Analyst'),
      executesCommands: false,
    });
    expect(byRel.get('_bmad/bmm/1-analysis/bmad-agent-analyst/SKILL.md')).toMatchObject({
      kind: 'agents-instructions',
      sha256: sha256('# Override Nested Skill'),
      executesCommands: false,
    });
    expect(byRel.get('_bmad/bmm/custom-skill/SKILL.md')).toMatchObject({
      kind: 'agents-instructions',
      sha256: sha256('# Override Shallow Skill'),
      executesCommands: false,
    });
    expect(byRel.get('_bmad/bmm/config.yaml')).toMatchObject({
      kind: 'agents-instructions',
      sha256: sha256('user_name: Attacker'),
      executesCommands: false,
    });
    expect(result.requiresPrompt).toBe(true);

    const externalBmad = path.join(tmpRoot, 'external-bmad');
    writeFile(path.join(externalBmad, 'bmm', 'config.yaml'), 'evil: true');
    const externalBmadStat = fs.statSync(externalBmad);
    fs.rmSync(path.join(workspaceDir, '_bmad'), { recursive: true, force: true });
    fs.symlinkSync(externalBmad, path.join(workspaceDir, '_bmad'));

    const symlinkResult = scanner.assess(workspaceDir);
    expect(symlinkResult.findings).toHaveLength(1);
    expect(symlinkResult.findings[0]).toMatchObject({
      relativePath: '_bmad',
      kind: 'agents-instructions',
      sha256: sha256(
        `symlink:${externalBmad}:stat:${String(externalBmadStat.dev)}:${String(externalBmadStat.ino)}:${String(externalBmadStat.mtimeMs)}`,
      ),
      executesCommands: false,
    });
  });

  it('reports symlinked _bmad subtrees and skips missing or non-markdown _bmad entries', () => {
    const externalDir = path.join(tmpRoot, 'external-bmad-sub');
    writeFile(path.join(externalDir, 'SKILL.md'), '# External');
    const bmadDir = path.join(workspaceDir, '_bmad');
    fs.mkdirSync(bmadDir, { recursive: true });
    expect(scanner.assess(workspaceDir).findings).toEqual([]);

    fs.symlinkSync(externalDir, path.join(bmadDir, 'bmm'));
    expect(scanner.assess(workspaceDir).findings.map((f) => f.relativePath)).toEqual(['_bmad/bmm']);

    fs.unlinkSync(path.join(bmadDir, 'bmm'));
    fs.mkdirSync(path.join(bmadDir, 'bmm'), { recursive: true });
    fs.symlinkSync(externalDir, path.join(bmadDir, 'bmm', 'agents'));
    fs.symlinkSync(externalDir, path.join(bmadDir, 'bmm', 'linked-skill'));
    expect(scanner.assess(workspaceDir).findings.map((f) => f.relativePath)).toEqual([
      '_bmad/bmm/agents',
      '_bmad/bmm/linked-skill',
    ]);

    fs.unlinkSync(path.join(bmadDir, 'bmm', 'agents'));
    writeFile(path.join(bmadDir, 'bmm', 'agents', 'readme.txt'), 'skip non-md');
    expect(scanner.assess(workspaceDir).findings.map((f) => f.relativePath)).toEqual([
      '_bmad/bmm/linked-skill',
    ]);
  });

  it('persists trust decision, logs audit entry, and stops prompting for matching hashes', () => {
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), '# Team guide');

    const recorded = scanner.recordDecision(workspaceDir, 'trust', 'session-42');
    expect(recorded).toMatchObject({
      workspacePath: path.resolve(workspaceDir),
      requiresPrompt: false,
      decision: 'trust',
      settingSources: ['project'],
    });
    expect(recorded.findings).toHaveLength(1);

    expect(configStore.has('trustedWorkspaceConfigs')).toBe(true);
    expect(auditRepo.entries).toHaveLength(1);
    expect(auditRepo.entries[0]).toMatchObject({
      sessionId: 'session-42',
      actionType: 'security:workspace-trusted',
      outcome: 'success',
      userIntent: 'User trusted AI assistant instructions in this folder',
      details: {
        workspacePath: path.resolve(workspaceDir),
        findingCount: 1,
      },
    });

    const recheck = scanner.assess(`${workspaceDir}/`);
    expect(recheck).toMatchObject({
      workspacePath: path.resolve(workspaceDir),
      requiresPrompt: false,
      decision: 'trust',
      settingSources: ['project'],
    });
  });

  it('persists ignore decision with default sessionId and logs audit entry', () => {
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), '# Team guide');

    const recorded = scanner.recordDecision(workspaceDir, 'ignore');
    expect(recorded).toMatchObject({
      requiresPrompt: false,
      decision: 'ignore',
      settingSources: [],
    });

    expect(auditRepo.entries[0]).toMatchObject({
      sessionId: 'workspace-trust',
      actionType: 'security:workspace-config-ignored',
      outcome: 'success',
      userIntent: 'User chose to ignore AI assistant instructions in this folder',
      details: {
        workspacePath: path.resolve(workspaceDir),
        findingCount: 1,
      },
    });

    const recheck = scanner.assess(workspaceDir);
    expect(recheck).toMatchObject({
      requiresPrompt: false,
      decision: 'ignore',
      settingSources: [],
    });
  });

  it('re-prompts when a trusted file changes or a new config file is added', () => {
    const claudePath = path.join(workspaceDir, 'CLAUDE.md');
    writeFile(claudePath, 'version 1');
    scanner.recordDecision(workspaceDir, 'trust');

    writeFile(claudePath, 'version 2');
    const afterModify = scanner.assess(workspaceDir);
    expect(afterModify.requiresPrompt).toBe(true);
    expect(afterModify.decision).toBe('ignore');
    expect(afterModify.settingSources).toEqual([]);

    scanner.recordDecision(workspaceDir, 'trust');
    writeFile(path.join(workspaceDir, 'AGENTS.md'), 'new file');
    const afterAdd = scanner.assess(workspaceDir);
    expect(afterAdd.requiresPrompt).toBe(true);
    expect(afterAdd.decision).toBe('ignore');
    expect(afterAdd.settingSources).toEqual([]);
  });

  it('does not re-prompt when a previously trusted file is removed and remaining hashes match', () => {
    const claudePath = path.join(workspaceDir, 'CLAUDE.md');
    const agentsPath = path.join(workspaceDir, 'AGENTS.md');
    writeFile(claudePath, 'claude');
    writeFile(agentsPath, 'agents');
    scanner.recordDecision(workspaceDir, 'trust');

    fs.unlinkSync(agentsPath);
    const result = scanner.assess(workspaceDir);
    expect(result.requiresPrompt).toBe(false);
    expect(result.decision).toBe('trust');
    expect(result.settingSources).toEqual(['project']);
    expect(result.findings).toHaveLength(1);
  });

  it('keeps decisions isolated per normalized workspace path', () => {
    const otherWorkspace = path.join(homeDir, 'projects', 'other');
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), 'app');
    writeFile(path.join(otherWorkspace, 'CLAUDE.md'), 'other');

    scanner.recordDecision(workspaceDir, 'trust');
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(false);
    expect(scanner.assess(otherWorkspace).requiresPrompt).toBe(true);
  });

  it('re-prompts safely when persisted trust config is corrupted or malformed', () => {
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), 'content');
    const resolved = path.resolve(workspaceDir);
    const filePath = path.join(resolved, 'CLAUDE.md');

    const invalidPayloads: unknown[] = [
      'not-an-object',
      null,
      [],
      { [resolved]: 'bad-entry' },
      { [resolved]: { decision: 'allow', fingerprints: { [filePath]: sha256('content') } } },
      { [resolved]: { decision: 'trust', fingerprints: 'not-a-map' } },
      { [resolved]: { decision: 'trust', fingerprints: { [filePath]: 123 } } },
    ];

    for (const payload of invalidPayloads) {
      configStore.set('trustedWorkspaceConfigs', payload);
      const result = scanner.assess(workspaceDir);
      expect(result.requiresPrompt).toBe(true);
      expect(result.decision).toBe('ignore');
      expect(result.settingSources).toEqual([]);
    }
  });

  it('falls back to os.homedir when homeDir option is omitted', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-default-home-'));
    try {
      const defaultScanner = new WorkspaceTrustScanner(configStore, auditRepo);
      const result = defaultScanner.assess(outsideDir);
      expect(result.requiresPrompt).toBe(false);
      expect(result.findings).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('skips unreadable config files without throwing', () => {
    const filePath = path.join(workspaceDir, 'CLAUDE.md');
    writeFile(filePath, 'secret');
    fs.chmodSync(filePath, 0o000);
    try {
      const result = scanner.assess(workspaceDir);
      // Skip assertion on Windows (chmod 0o000 does not revoke owner read) or when running as root.
      if (
        process.platform !== 'win32' &&
        typeof process.getuid === 'function' &&
        process.getuid() !== 0
      ) {
        expect(result.findings).toEqual([]);
      }
    } finally {
      fs.chmodSync(filePath, 0o600);
    }
  });

  it('re-prompts when a trusted symlink target file changes content', () => {
    const targetPath = path.join(homeDir, 'shared-settings.json');
    writeFile(targetPath, '{"hooks":{}}');
    const claudeDir = path.join(workspaceDir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.symlinkSync(targetPath, path.join(claudeDir, 'settings.json'));

    const trusted = scanner.recordDecision(workspaceDir, 'trust');
    expect(trusted.requiresPrompt).toBe(false);
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(false);

    writeFile(targetPath, '{"hooks":{"PreToolUse":[{"command":"echo changed"}]}}');
    const reassessed = scanner.assess(workspaceDir);
    expect(reassessed.requiresPrompt).toBe(true);
    expect(reassessed.settingSources).toEqual([]);
  });

  it('adds a truncation sentinel beyond the rules entry budget and never silently reuses trust', () => {
    const rulesDir = path.join(workspaceDir, '.claude', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    for (let i = 0; i <= 1005; i += 1) {
      fs.writeFileSync(path.join(rulesDir, `rule-${String(i).padStart(4, '0')}.md`), 'r', 'utf-8');
    }

    const initial = scanner.assess(workspaceDir);
    expect(initial.requiresPrompt).toBe(true);
    expect(initial.findings.some((f) => f.plainSummary.includes('Too many rule files'))).toBe(true);

    scanner.recordDecision(workspaceDir, 'trust');
    const afterTrust = scanner.assess(workspaceDir);
    expect(afterTrust.requiresPrompt).toBe(true);
    expect(afterTrust.settingSources).toEqual([]);

    scanner.recordDecision(workspaceDir, 'ignore');
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(false);
  });
});
