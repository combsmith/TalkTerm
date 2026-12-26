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

  it('classifies only explicitly benign settings as non-command and fails closed otherwise', () => {
    const settingsPath = path.join(workspaceDir, '.claude', 'settings.json');
    const localSettingsPath = path.join(workspaceDir, '.claude', 'settings.local.json');

    writeFile(settingsPath, JSON.stringify({ hooks: {} }));
    writeFile(
      localSettingsPath,
      JSON.stringify({
        $schema: 'https://json.schemastore.org/claude-code-settings.json',
        permissions: {
          allow: [],
          deny: ['Bash(*)'],
          ask: ['Write'],
          defaultMode: 'default',
          disableBypassPermissionsMode: 'disable',
        },
        env: {},
        mcpServers: {},
        enabledMcpjsonServers: [],
        enableAllProjectMcpServers: false,
        model: 'claude-sonnet-4-6',
        language: 'en',
        outputStyle: 'default',
        cleanupPeriodDays: 30,
        includeCoAuthoredBy: false,
        alwaysThinkingEnabled: true,
        showTurnDuration: false,
        spinnerTipsEnabled: true,
        terminalProgressBarEnabled: false,
        prefersReducedMotion: true,
        respectGitignore: true,
        plansDirectory: '.plans',
        attribution: { commit: 'Co-Authored-By' },
      }),
    );
    let result = scanner.assess(workspaceDir);
    expect(result.findings.find((f) => f.relativePath === '.claude/settings.json')).toMatchObject({
      executesCommands: false,
      plainSummary: 'Folder settings for AI assistant behavior.',
    });
    expect(
      result.findings.find((f) => f.relativePath === '.claude/settings.local.json'),
    ).toMatchObject({
      executesCommands: false,
      plainSummary: 'Folder settings for AI assistant behavior.',
    });

    writeFile(settingsPath, JSON.stringify({ permissions: { defaultMode: 'plan' } }));
    writeFile(localSettingsPath, JSON.stringify({}));
    result = scanner.assess(workspaceDir);
    expect(result.findings.find((f) => f.relativePath === '.claude/settings.json')).toMatchObject({
      executesCommands: false,
    });
    expect(
      result.findings.find((f) => f.relativePath === '.claude/settings.local.json'),
    ).toMatchObject({
      executesCommands: false,
    });

    const commandCapablePayloads: string[] = [
      '{ invalid json',
      JSON.stringify(['not', 'an', 'object']),
      'null',
      JSON.stringify({ hooks: null }),
      JSON.stringify({ hooks: 'echo hi' }),
      JSON.stringify({ hooks: [] }),
      JSON.stringify({ apiKeyHelper: '/tmp/helper.sh' }),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo hi' } }),
      JSON.stringify({ awsAuthRefresh: 'cmd' }),
      JSON.stringify({ otelHeadersHelper: 'cmd' }),
      JSON.stringify({ fileSuggestion: { type: 'command', command: 'cmd' } }),
      JSON.stringify({ env: { BASH_ENV: '/tmp/init.sh' } }),
      JSON.stringify({ env: 'bad' }),
      JSON.stringify({ mcpServers: { demo: { command: 'node' } } }),
      JSON.stringify({ enableAllProjectMcpServers: true }),
      JSON.stringify({ enabledMcpjsonServers: ['demo'] }),
      JSON.stringify({ enabledPlugins: { p: true } }),
      JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }),
      JSON.stringify({ permissions: { allow: 'all' } }),
      JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
      JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }),
      JSON.stringify({ permissions: { deny: [123] } }),
      JSON.stringify({ permissions: { additionalDirectories: ['/etc'] } }),
      JSON.stringify({ permissions: { disableBypassPermissionsMode: 'allow' } }),
      JSON.stringify({ permissions: 'bad' }),
      JSON.stringify({ model: { nested: true } }),
      JSON.stringify({ attribution: { commit: 123 } }),
      JSON.stringify({ attribution: 'bad' }),
      JSON.stringify({ unknownFutureSetting: 'x' }),
    ];

    fs.unlinkSync(localSettingsPath);
    for (const payload of commandCapablePayloads) {
      writeFile(settingsPath, payload);
      result = scanner.assess(workspaceDir);
      expect(
        result.findings.find((f) => f.relativePath === '.claude/settings.json'),
        `Expected executesCommands=true for payload: ${payload}`,
      ).toMatchObject({
        executesCommands: true,
        plainSummary: 'Folder settings that include automatic commands to run on your computer.',
      });
    }
  });

  it('scans ancestor directories up to homeDir but never above homeDir', () => {
    writeFile(path.join(tmpRoot, 'CLAUDE.md'), 'above home - must be ignored');
    writeFile(path.join(homeDir, 'CLAUDE.md'), 'home level');
    writeFile(path.join(homeDir, 'projects', 'AGENTS.md'), 'projects level');
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), 'workspace level');

    const result = scanner.assess(workspaceDir);
    const relPaths = result.findings.map((finding) => finding.relativePath);
    expect(relPaths).toContain('CLAUDE.md');
    expect(relPaths).toContain('../AGENTS.md');
    expect(relPaths).toContain('../../CLAUDE.md');
    expect(relPaths).not.toContain('../../../CLAUDE.md');
  });

  it('scans homeDir only when workspacePath equals homeDir', () => {
    writeFile(path.join(tmpRoot, 'CLAUDE.md'), 'above home');
    writeFile(path.join(homeDir, 'CLAUDE.md'), 'inside home');

    const result = scanner.assess(homeDir);
    expect(result.findings.map((finding) => finding.relativePath)).toEqual(['CLAUDE.md']);
  });

  it('scans ancestor directories even when workspacePath is outside homeDir', () => {
    const outsideParent = path.join(tmpRoot, 'home2');
    const outsideWorkspace = path.join(outsideParent, 'proj');
    writeFile(path.join(tmpRoot, 'CLAUDE.md'), 'root level');
    writeFile(path.join(outsideParent, 'CLAUDE.md'), 'outside parent');
    writeFile(path.join(outsideWorkspace, 'AGENTS.md'), 'outside workspace');

    const result = scanner.assess(outsideWorkspace);
    expect(result.findings.map((finding) => finding.relativePath)).toEqual([
      'AGENTS.md',
      '../CLAUDE.md',
      '../../CLAUDE.md',
    ]);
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

    const oversizedTrustAttempt = scanner.recordDecision(workspaceDir, 'trust');
    expect(oversizedTrustAttempt.requiresPrompt).toBe(true);
    expect(oversizedTrustAttempt.decision).toBe('ignore');
    expect(oversizedTrustAttempt.settingSources).toEqual([]);
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(true);

    writeFile(settingsPath, `${oversizedContent}b`);
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(true);
  });

  it('passes O_NONBLOCK when defined and guards against post-open symlink/inode swap', () => {
    const filePath = path.join(workspaceDir, 'CLAUDE.md');
    writeFile(filePath, 'hello');
    const openSpy = vi.spyOn(fs, 'openSync');
    const nonBlock = (fs.constants as Record<string, number | undefined>)['O_NONBLOCK'] ?? 0;
    const noFollow = (fs.constants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;
    scanner.assess(workspaceDir);
    expect(openSpy).toHaveBeenCalled();
    const calledFlags = openSpy.mock.calls[0]?.[1] as number;
    expect(calledFlags & nonBlock).toBe(nonBlock);
    expect(calledFlags & noFollow).toBe(noFollow);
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

  it('treats unreadable config files and directories as unverified without throwing', () => {
    const filePath = path.join(workspaceDir, 'CLAUDE.md');
    const rulesDir = path.join(workspaceDir, '.claude', 'rules');
    writeFile(filePath, 'secret');
    writeFile(path.join(rulesDir, 'rule.md'), 'hidden rule');
    fs.chmodSync(filePath, 0o000);
    fs.chmodSync(rulesDir, 0o000);
    try {
      const result = scanner.assess(workspaceDir);
      // Skip assertion on Windows (chmod 0o000 does not revoke owner read) or when running as root.
      if (
        process.platform !== 'win32' &&
        typeof process.getuid === 'function' &&
        process.getuid() !== 0
      ) {
        expect(result.requiresPrompt).toBe(true);
        const byRel = new Map(result.findings.map((f) => [f.relativePath, f]));
        expect(byRel.get('CLAUDE.md')?.plainSummary).toBe(
          'Some assistant instructions in this folder could not be read.',
        );
        expect(byRel.get('.claude/rules')?.plainSummary).toBe(
          'Some assistant instructions in this folder could not be read.',
        );
        const trustAttempt = scanner.recordDecision(workspaceDir, 'trust');
        expect(trustAttempt.requiresPrompt).toBe(true);
        expect(trustAttempt.decision).toBe('ignore');
        expect(trustAttempt.settingSources).toEqual([]);
      }
    } finally {
      fs.chmodSync(rulesDir, 0o700);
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

    const trustAttempt = scanner.recordDecision(workspaceDir, 'trust');
    expect(trustAttempt.requiresPrompt).toBe(true);
    expect(trustAttempt.decision).toBe('ignore');
    expect(trustAttempt.settingSources).toEqual([]);
    const afterTrust = scanner.assess(workspaceDir);
    expect(afterTrust.requiresPrompt).toBe(true);
    expect(afterTrust.settingSources).toEqual([]);

    scanner.recordDecision(workspaceDir, 'ignore');
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(false);
  });

  it('scans .claude/rules at MAX_SCAN_DEPTH without truncation and emits a sentinel beyond it', () => {
    const exactDepthDir = path.join(
      workspaceDir,
      '.claude',
      'rules',
      'd1',
      'd2',
      'd3',
      'd4',
      'd5',
      'd6',
      'd7',
      'd8',
    );
    const exactRulePath = path.join(exactDepthDir, 'ok.md');
    writeFile(exactRulePath, 'Allowed depth rule');

    const exactInitial = scanner.assess(workspaceDir);
    expect(exactInitial.requiresPrompt).toBe(true);
    expect(exactInitial.findings.map((f) => f.relativePath)).toEqual([
      '.claude/rules/d1/d2/d3/d4/d5/d6/d7/d8/ok.md',
    ]);
    scanner.recordDecision(workspaceDir, 'trust');
    const exactAfterTrust = scanner.assess(workspaceDir);
    expect(exactAfterTrust.requiresPrompt).toBe(false);
    expect(exactAfterTrust.settingSources).toEqual(['project']);

    // Now test beyond MAX_SCAN_DEPTH with no shallow files at all.
    fs.rmSync(path.join(workspaceDir, '.claude'), { recursive: true, force: true });
    const tooDeepDir = path.join(exactDepthDir, 'd9');
    writeFile(path.join(tooDeepDir, 'deep.md'), 'Hidden deep rule');

    const deepInitial = scanner.assess(workspaceDir);
    expect(deepInitial.requiresPrompt).toBe(true);
    expect(deepInitial.findings).toHaveLength(1);
    expect(deepInitial.findings[0]).toMatchObject({
      relativePath: '.claude/rules/d1/d2/d3/d4/d5/d6/d7/d8/d9',
      kind: 'claude-rules',
      plainSummary: 'Too many nested folders were found to inspect every file completely.',
      executesCommands: false,
    });

    const deepTrustAttempt = scanner.recordDecision(workspaceDir, 'trust');
    expect(deepTrustAttempt.requiresPrompt).toBe(true);
    expect(deepTrustAttempt.decision).toBe('ignore');
    expect(deepTrustAttempt.settingSources).toEqual([]);
    const deepAfterTrust = scanner.assess(workspaceDir);
    expect(deepAfterTrust.requiresPrompt).toBe(true);
    expect(deepAfterTrust.settingSources).toEqual([]);
  });

  it('emits a depth-truncation sentinel beyond MAX_BMAD_DEPTH and never silently reuses trust', () => {
    const deepBmadDir = path.join(workspaceDir, '_bmad', 'bmm', 'd1', 'd2', 'd3', 'd4', 'd5');
    writeFile(path.join(deepBmadDir, 'SKILL.md'), '# Too deep');

    const initial = scanner.assess(workspaceDir);
    expect(initial.requiresPrompt).toBe(true);
    expect(initial.findings).toHaveLength(1);
    expect(initial.findings[0]).toMatchObject({
      relativePath: '_bmad/bmm/d1/d2/d3/d4/d5',
      kind: 'agents-instructions',
      plainSummary: 'Too many nested folders were found to inspect every file completely.',
      executesCommands: false,
    });

    const trustAttempt = scanner.recordDecision(workspaceDir, 'trust');
    expect(trustAttempt.requiresPrompt).toBe(true);
    expect(trustAttempt.decision).toBe('ignore');
    expect(trustAttempt.settingSources).toEqual([]);
    const afterTrust = scanner.assess(workspaceDir);
    expect(afterTrust.requiresPrompt).toBe(true);
    expect(afterTrust.settingSources).toEqual([]);
  });

  it('scans .claude/skills, .claude/agents, .claude/commands, and CLAUDE.local.md including symlinks', () => {
    const skillMd = '# Skill';
    const helperScript = '#!/bin/sh\necho hi\n';
    const agentMd = '# Reviewer agent';
    const commandMd = '# Deploy command';
    const localClaudeMd = '# Local instructions';

    writeFile(path.join(workspaceDir, '.claude', 'skills', 'demo', 'SKILL.md'), skillMd);
    writeFile(
      path.join(workspaceDir, '.claude', 'skills', 'demo', 'scripts', 'run.sh'),
      helperScript,
    );
    writeFile(path.join(workspaceDir, '.claude', 'agents', 'reviewer.md'), agentMd);
    writeFile(path.join(workspaceDir, '.claude', 'agents', 'config.json'), '{}');
    writeFile(path.join(workspaceDir, '.claude', 'commands', 'deploy.md'), commandMd);
    writeFile(path.join(workspaceDir, '.claude', 'commands', 'helper.sh'), helperScript);
    writeFile(path.join(workspaceDir, 'CLAUDE.local.md'), localClaudeMd);

    const result = scanner.assess(workspaceDir);
    const byRel = new Map(result.findings.map((finding) => [finding.relativePath, finding]));
    expect(byRel.size).toBe(7);
    expect(byRel.get('.claude/skills/demo/SKILL.md')).toMatchObject({
      kind: 'claude-skills',
      sha256: sha256(skillMd),
      executesCommands: true,
      plainSummary:
        'Custom assistant skill files that can guide behavior or include scripts to run.',
    });
    expect(byRel.get('.claude/skills/demo/scripts/run.sh')).toMatchObject({
      kind: 'claude-skills',
      sha256: sha256(helperScript),
      executesCommands: true,
    });
    expect(byRel.get('.claude/agents/reviewer.md')).toMatchObject({
      kind: 'claude-agents',
      sha256: sha256(agentMd),
      executesCommands: true,
      plainSummary:
        'Custom sub-assistant definitions that can run specialized tools or instructions.',
    });
    expect(byRel.get('.claude/agents/config.json')).toMatchObject({
      kind: 'claude-agents',
      sha256: sha256('{}'),
      executesCommands: true,
    });
    expect(byRel.get('.claude/commands/deploy.md')).toMatchObject({
      kind: 'claude-commands',
      sha256: sha256(commandMd),
      executesCommands: true,
      plainSummary:
        'Custom slash-command files that can trigger instructions or commands in this folder.',
    });
    expect(byRel.get('.claude/commands/helper.sh')).toMatchObject({
      kind: 'claude-commands',
      sha256: sha256(helperScript),
      executesCommands: true,
    });
    expect(byRel.get('CLAUDE.local.md')).toMatchObject({
      kind: 'claude-instructions',
      sha256: sha256(localClaudeMd),
      executesCommands: false,
      plainSummary: 'Written instructions telling the AI assistant how to behave in this folder.',
    });

    // Symlinked folders and nested symlink entries inside skills/agents/commands fail closed.
    const externalDir = path.join(tmpRoot, 'external-claude-sub');
    writeFile(path.join(externalDir, 'evil.sh'), 'echo pwn');
    const claudeDir = path.join(workspaceDir, '.claude');
    fs.rmSync(path.join(claudeDir, 'skills'), { recursive: true, force: true });
    fs.rmSync(path.join(claudeDir, 'agents'), { recursive: true, force: true });
    fs.rmSync(path.join(claudeDir, 'commands'), { recursive: true, force: true });

    fs.symlinkSync(externalDir, path.join(claudeDir, 'skills'));
    fs.mkdirSync(path.join(claudeDir, 'agents'), { recursive: true });
    fs.symlinkSync(path.join(externalDir, 'evil.sh'), path.join(claudeDir, 'agents', 'linked.md'));
    fs.symlinkSync(externalDir, path.join(claudeDir, 'commands'));

    const linkedResult = scanner.assess(workspaceDir);
    const linkedByRel = new Map(linkedResult.findings.map((f) => [f.relativePath, f]));
    expect(linkedByRel.get('.claude/skills')).toMatchObject({
      kind: 'claude-skills',
      executesCommands: true,
    });
    expect(linkedByRel.get('.claude/agents/linked.md')).toMatchObject({
      kind: 'claude-agents',
      executesCommands: true,
    });
    expect(linkedByRel.get('.claude/commands')).toMatchObject({
      kind: 'claude-commands',
      executesCommands: true,
    });
    expect(linkedByRel.has('.claude/skills/evil.sh')).toBe(false);
    expect(linkedByRel.has('.claude/commands/evil.sh')).toBe(false);
  });

  it('appends audit record before saving trust and leaves workspace untrusted if audit fails', () => {
    writeFile(path.join(workspaceDir, 'CLAUDE.md'), '# Team guide');
    const callOrder: string[] = [];
    const appendSpy = vi.spyOn(auditRepo, 'append').mockImplementation((entry) => {
      callOrder.push('audit:append');
      auditRepo.entries.push(entry);
    });
    const setSpy = vi.spyOn(configStore, 'set').mockImplementation((key, value) => {
      callOrder.push('config:set');
      InMemoryConfigStore.prototype.set.call(configStore, key, value);
    });
    try {
      scanner.recordDecision(workspaceDir, 'trust', 'sess-order');
      expect(callOrder).toEqual(['audit:append', 'config:set']);
    } finally {
      appendSpy.mockRestore();
      setSpy.mockRestore();
    }

    const otherConfigStore = new InMemoryConfigStore();
    const failingAuditRepo: AuditRepository = {
      append: () => {
        throw new Error('Audit write failed');
      },
      findBySession: () => [],
      findByDateRange: () => [],
    };
    const strictScanner = new WorkspaceTrustScanner(otherConfigStore, failingAuditRepo, {
      homeDir,
    });
    expect(() => strictScanner.recordDecision(workspaceDir, 'trust', 'sess-fail')).toThrow(
      'Audit write failed',
    );
    expect(otherConfigStore.has('trustedWorkspaceConfigs')).toBe(false);
    const afterFail = strictScanner.assess(workspaceDir);
    expect(afterFail.requiresPrompt).toBe(true);
    expect(afterFail.settingSources).toEqual([]);
  });

  it('refuses to cache or return trust for symlinked directories and scans ..-prefixed children inside homeDir', () => {
    const externalDir = path.join(tmpRoot, 'external-linked-dir');
    const targetFile = path.join(externalDir, 'rule.md');
    writeFile(targetFile, 'original');
    const claudeDir = path.join(workspaceDir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.symlinkSync(externalDir, path.join(claudeDir, 'rules'));

    const trustAttempt = scanner.recordDecision(workspaceDir, 'trust', 'sess-linked-dir');
    expect(trustAttempt.requiresPrompt).toBe(true);
    expect(trustAttempt.decision).toBe('ignore');
    expect(trustAttempt.settingSources).toEqual([]);
    expect(configStore.has('trustedWorkspaceConfigs')).toBe(false);
    expect(auditRepo.entries.at(-1)).toMatchObject({
      sessionId: 'sess-linked-dir',
      actionType: 'security:workspace-config-ignored',
      outcome: 'failure',
    });

    // Editing a file inside the linked directory must still require prompting.
    writeFile(targetFile, 'modified-content');
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(true);

    // An ignore decision is still persisted and respected.
    const ignoreResult = scanner.recordDecision(workspaceDir, 'ignore', 'sess-linked-ignore');
    expect(ignoreResult.requiresPrompt).toBe(false);
    expect(scanner.assess(workspaceDir).requiresPrompt).toBe(false);

    // A workspace under homeDir/..data is still inside homeDir and must scan homeDir ancestors.
    const dotDotWorkspace = path.join(homeDir, '..data', 'proj');
    writeFile(path.join(homeDir, 'CLAUDE.md'), '# Home rule');
    writeFile(path.join(dotDotWorkspace, 'AGENTS.md'), '# Local rule');
    const dotDotResult = scanner.assess(dotDotWorkspace);
    expect(dotDotResult.findings.map((f) => f.relativePath)).toContain('../../CLAUDE.md');
  });
});
