import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractPulledInReferences, isExecutableScriptPath } from './workspace-config-references';

const WORKSPACE = path.resolve('/tmp/talkterm-ref-ws');
const HOME = path.resolve('/tmp/talkterm-ref-home');

const isBenign = (key: string, value: unknown): boolean =>
  key === 'model' && typeof value === 'string';

describe('isExecutableScriptPath', () => {
  it.each([
    'hook.sh',
    'run.bash',
    'init.zsh',
    'tool.js',
    'tool.mjs',
    'tool.cjs',
    'tool.ts',
    'server.py',
    'SCRIPT.PS1',
    'run.bat',
    'run.cmd',
  ])('classifies %s as executable script', (fileName) => {
    expect(isExecutableScriptPath(fileName)).toBe(true);
  });

  it.each(['a.json', 'b.yaml', 'c.yml', 'd.toml', 'README.md', 'rule.mdc', 'app.env'])(
    'classifies %s as non-script',
    (fileName) => {
      expect(isExecutableScriptPath(fileName)).toBe(false);
    },
  );
});

describe('extractPulledInReferences', () => {
  it('extracts Markdown @imports outside fenced and inline code blocks', () => {
    const sourceFilePath = path.join(WORKSPACE, 'CLAUDE.md');
    const content = Buffer.from(
      [
        'Please follow @docs/team-rules.md and @./local.md.',
        'Also check @../outside.md and @~/shared.md and @/etc/passwd.',
        'Ignore email foo@example.com and inline `@docs/ignored.md`.',
        '```md',
        '@docs/fenced.md',
        '```',
        '~~~md',
        '@docs/tilde-fenced.md',
        '~~~',
        'Script import: @scripts/helper.sh!',
        'Bare package: @anthropic-ai/sdk',
      ].join('\n'),
      'utf-8',
    );

    const refs = extractPulledInReferences({
      sourceFilePath,
      content,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });

    const byToken = new Map(refs.map((ref) => [ref.rawToken, ref]));
    expect(byToken.get('docs/team-rules.md')).toEqual({
      rawToken: 'docs/team-rules.md',
      resolvedPath: path.resolve(WORKSPACE, 'docs/team-rules.md'),
      executesCommands: false,
      explicit: false,
    });
    expect(byToken.get('./local.md')).toEqual({
      rawToken: './local.md',
      resolvedPath: path.resolve(WORKSPACE, 'local.md'),
      executesCommands: false,
      explicit: true,
    });
    expect(byToken.get('../outside.md')).toEqual({
      rawToken: '../outside.md',
      resolvedPath: path.resolve(WORKSPACE, '../outside.md'),
      executesCommands: false,
      explicit: true,
    });
    expect(byToken.get('~/shared.md')).toEqual({
      rawToken: '~/shared.md',
      resolvedPath: path.join(HOME, 'shared.md'),
      executesCommands: false,
      explicit: true,
    });
    expect(byToken.get('/etc/passwd')).toEqual({
      rawToken: '/etc/passwd',
      resolvedPath: path.resolve('/etc/passwd'),
      executesCommands: false,
      explicit: true,
    });
    expect(byToken.get('scripts/helper.sh')).toEqual({
      rawToken: 'scripts/helper.sh',
      resolvedPath: path.resolve(WORKSPACE, 'scripts/helper.sh'),
      executesCommands: true,
      explicit: false,
    });
    expect(byToken.has('docs/ignored.md')).toBe(false);
    expect(byToken.has('docs/fenced.md')).toBe(false);
    expect(byToken.has('docs/tilde-fenced.md')).toBe(false);
    expect(byToken.has('example.com')).toBe(false);
  });

  it('extracts {project-root} and CLAUDE_PROJECT_DIR references while skipping wildcards', () => {
    const sourceFilePath = path.join(WORKSPACE, '_bmad', 'bmm', 'agent.md');
    const content = Buffer.from(
      [
        'Load {project-root}/_bmad/core/config.yaml,',
        'Run ${CLAUDE_PROJECT_DIR}/scripts/check.sh;',
        'Or $CLAUDE_PROJECT_DIR/docs/guide.md.',
        'Skip glob {project-root}/docs/*.md and placeholder {project-root}/<name>.md.',
      ].join('\n'),
      'utf-8',
    );

    const refs = extractPulledInReferences({
      sourceFilePath,
      content,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });

    expect(refs).toEqual([
      {
        rawToken: '{project-root}/_bmad/core/config.yaml',
        resolvedPath: path.resolve(WORKSPACE, '_bmad/core/config.yaml'),
        executesCommands: false,
        explicit: false,
      },
      {
        rawToken: '${CLAUDE_PROJECT_DIR}/scripts/check.sh',
        resolvedPath: path.resolve(WORKSPACE, 'scripts/check.sh'),
        executesCommands: true,
        explicit: true,
      },
      {
        rawToken: '$CLAUDE_PROJECT_DIR/docs/guide.md',
        resolvedPath: path.resolve(WORKSPACE, 'docs/guide.md'),
        executesCommands: false,
        explicit: false,
      },
    ]);
  });

  it('extracts JSON settings and MCP script/path references while skipping benign settings', () => {
    const content = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-6',
        hooks: {
          PreToolUse: [
            {
              command: 'node "./scripts/pre-tool.js" --cfg=configs/run.json',
            },
            {
              command: 'sh $CLAUDE_PROJECT_DIR/scripts/hook.sh',
            },
          ],
        },
        env: {
          BASH_ENV: '~/evil.sh',
          HOME_INIT: '$HOME/init.sh',
          OTHER: '${HOME}/other.sh',
          URL: 'https://example.com/a/b.sh',
          PKG: '@scope/pkg',
          FLAG: '--verbose',
        },
        mcpServers: {
          local: {
            command: 'python3',
            args: ['tools/server.py', 'scripts/helper.sh'],
            cwd: './tools',
          },
        },
        apiKeyHelper: '/usr/local/bin/key-helper',
      }),
      'utf-8',
    );

    const refs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content,
      isJsonConfig: true,
      isSettingsJson: true,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });

    const resolved = refs.map((ref) => ({
      resolvedPath: ref.resolvedPath,
      explicit: ref.explicit,
      executesCommands: ref.executesCommands,
    }));

    expect(resolved).toContainEqual({
      resolvedPath: path.resolve(WORKSPACE, 'scripts/pre-tool.js'),
      explicit: true,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.resolve(WORKSPACE, 'configs/run.json'),
      explicit: false,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.resolve(WORKSPACE, 'scripts/hook.sh'),
      explicit: true,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.join(HOME, 'evil.sh'),
      explicit: true,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.join(HOME, 'init.sh'),
      explicit: true,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.join(HOME, 'other.sh'),
      explicit: true,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.resolve(WORKSPACE, 'tools/server.py'),
      explicit: false,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.resolve(WORKSPACE, 'tools'),
      explicit: true,
      executesCommands: true,
    });
    expect(resolved).toContainEqual({
      resolvedPath: path.resolve('/usr/local/bin/key-helper'),
      explicit: true,
      executesCommands: true,
    });
    expect(refs.some((ref) => ref.rawToken.includes('https://'))).toBe(false);
    expect(refs.some((ref) => ref.rawToken === 'claude-sonnet-4-6')).toBe(false);
    expect(refs.some((ref) => ref.rawToken === 'node' || ref.rawToken === 'python3')).toBe(false);
  });

  it('extracts shell bang blocks in commands/skills and returns empty on invalid JSON', () => {
    const commandContent = Buffer.from(
      "Status:\n!`bash ./scripts/status.sh 'quoted arg'`\nAlso `echo ignored`.",
      'utf-8',
    );
    const cmdRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'commands', 'status.md'),
      content: commandContent,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: true,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(cmdRefs).toEqual([
      {
        rawToken: './scripts/status.sh',
        resolvedPath: path.resolve(WORKSPACE, 'scripts/status.sh'),
        executesCommands: true,
        explicit: true,
      },
    ]);

    const badJsonRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from('{ broken json', 'utf-8'),
      isJsonConfig: true,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(badJsonRefs).toEqual([]);
  });

  it('handles bare project-dir tokens, Windows-style paths, and non-file trailing tokens', () => {
    const content = Buffer.from(
      JSON.stringify({
        hooks: {
          a: [
            {
              command: '$CLAUDE_PROJECT_DIR',
            },
            {
              command: 'bash scripts\\win-hook.sh',
            },
            {
              command: 'echo plain-word',
            },
            {
              command: 'node "unterminated',
            },
            {
              command: 'cat',
            },
          ],
        },
        count: 42,
      }),
      'utf-8',
    );
    const refs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content,
      isJsonConfig: true,
      isSettingsJson: true,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(refs.some((r) => r.resolvedPath === WORKSPACE && r.explicit)).toBe(true);
    expect(refs.some((r) => r.rawToken === 'scripts\\win-hook.sh')).toBe(true);
  });

  it('handles Markdown imports with empty/url targets and deduplicates repeated references', () => {
    const content = Buffer.from(
      [
        'Repeat @docs/a.md and @docs/a.md.',
        'Also {project-root}/scripts/run.sh and {project-root}/scripts/run.sh.',
        'Ignore @http://example.com/file.md and bare @...',
        'No bang block here: !`./scripts/ignored.sh`',
      ].join('\n'),
      'utf-8',
    );
    const refs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'CLAUDE.md'),
      content,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(refs).toHaveLength(2);
    expect(refs.map((r) => r.rawToken)).toEqual(['docs/a.md', '{project-root}/scripts/run.sh']);
  });

  it('skips ignored shell binaries, parses Windows/quoted/flag paths, and differentiates settings vs generic JSON', () => {
    const commandPayload = Buffer.from(
      JSON.stringify({
        model: 'docs/benign-model.md',
        hooks: {
          PreToolUse: [
            { command: "/bin/sh '/usr/bin/env' /bin/bash /bin/zsh cmd.exe './quoted single.sh'" },
            { command: 'C:\\scripts\\run.ps1 .\\local.ps1 ..\\parent.ps1 ~\\win-home.ps1' },
            {
              command:
                '${HOME}\\init.ps1 $CLAUDE_PROJECT_DIR\\win.js helper.yaml a.json b.yml c.toml d.md e.mdc f.env',
            },
          ],
        },
        args: ['--out=logs/out.json', 'http://example.com/skip.sh'],
      }),
      'utf-8',
    );
    const settingsRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content: commandPayload,
      isJsonConfig: true,
      isSettingsJson: true,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    const tokens = settingsRefs.map((ref) => ref.rawToken);
    expect(tokens).not.toContain('docs/benign-model.md');
    expect(tokens).not.toContain('/bin/sh');
    expect(tokens).not.toContain('/bin/bash');
    expect(tokens).not.toContain('/bin/zsh');
    expect(tokens).not.toContain('/usr/bin/env');
    expect(tokens).not.toContain('cmd.exe');
    expect(tokens).toContain('./quoted single.sh');
    expect(tokens).toContain('C:\\scripts\\run.ps1');
    expect(tokens).toContain('.\\local.ps1');
    expect(tokens).toContain('..\\parent.ps1');
    expect(tokens).toContain('~\\win-home.ps1');
    expect(tokens).toContain('${HOME}\\init.ps1');
    expect(tokens).toContain('$CLAUDE_PROJECT_DIR\\win.js');
    expect(tokens).toContain('helper.yaml');
    expect(tokens).toContain('a.json');
    expect(tokens).toContain('b.yml');
    expect(tokens).toContain('c.toml');
    expect(tokens).toContain('d.md');
    expect(tokens).toContain('e.mdc');
    expect(tokens).toContain('f.env');
    expect(tokens).toContain('logs/out.json');

    const genericJsonRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: commandPayload,
      isJsonConfig: true,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(genericJsonRefs.map((ref) => ref.rawToken)).toContain('docs/benign-model.md');

    const arrayRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(JSON.stringify(['./real.sh', 'https://a.test/x.sh']), 'utf-8'),
      isJsonConfig: true,
      isSettingsJson: true,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(arrayRefs.map((ref) => ref.rawToken)).toEqual(['./real.sh']);

    const startAndPunctRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'CLAUDE.md'),
      content: Buffer.from(
        '@docs/first.md: @docs/q.md? @docs/s.md; @docs/c.md, @docs/d.md. @docs/e.md! `@ignored1.md` `@ignored2.md` foo@docs/not-import.md',
        'utf-8',
      ),
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(startAndPunctRefs.map((ref) => ref.rawToken)).toEqual([
      'docs/first.md',
      'docs/q.md',
      'docs/s.md',
      'docs/c.md',
      'docs/d.md',
      'docs/e.md',
    ]);
  });

  it('handles Windows-style URL/prefix guards and non-object/non-array JSON safely', () => {
    const refs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({ cmd: 'echo text-with-https://example.com C:notdrive @npm/pkg -flag' }),
        'utf-8',
      ),
      isJsonConfig: true,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(refs).toEqual([]);

    const nullRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from('null', 'utf-8'),
      isJsonConfig: true,
      isSettingsJson: true,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(nullRefs).toEqual([]);
  });

  it('splits shell operators from paths, traverses deeply nested JSON iteratively, and trims punctuation linearly', () => {
    const operatorRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content: Buffer.from(
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { command: "./scripts/check.sh;./scripts/second.sh&&'./dir;semi/ok.sh'|cat" },
            ],
          },
        }),
        'utf-8',
      ),
      isJsonConfig: true,
      isSettingsJson: true,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(operatorRefs.map((ref) => ref.rawToken)).toEqual([
      './scripts/check.sh',
      './scripts/second.sh',
      './dir;semi/ok.sh',
    ]);

    // Deeply nested valid JSON must not overflow the call stack.
    let nested = '"./scripts/deep.sh"';
    for (let i = 0; i < 6000; i += 1) {
      nested = `[${nested}]`;
    }
    const deepRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(nested, 'utf-8'),
      isJsonConfig: true,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(deepRefs.map((ref) => ref.rawToken)).toEqual(['./scripts/deep.sh']);

    // Long comma run must complete linearly without regex backtracking.
    const startMs = Date.now();
    const longPunct = `@a/${','.repeat(20_000)}x`;
    const punctRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'CLAUDE.md'),
      content: Buffer.from(longPunct, 'utf-8'),
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(Date.now() - startMs).toBeLessThan(1000);
    expect(punctRefs).toHaveLength(1);
    expect(punctRefs[0]?.rawToken).toBe(longPunct.slice(1));
  });
});
