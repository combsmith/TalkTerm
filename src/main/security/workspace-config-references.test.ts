import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectShellCommandRefs,
  extractPulledInReferences,
  hasExecutableFrontmatter,
  isExecutableScriptPath,
  normalizeScriptDirExpressions,
} from './workspace-config-references';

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
    'tool.jsx',
    'tool.ts',
    'tool.mts',
    'tool.cts',
    'tool.tsx',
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
        explicitLanguage: 'shell',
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

  it('splits shell operators from paths', () => {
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
  });

  it('traverses deeply nested JSON iteratively', () => {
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
  });

  it('trims trailing punctuation linearly', () => {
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

  it('unpacks quoted subcommands, preserves quoted existing paths with spaces, flags dynamic commands, and parses YAML frontmatter hooks', () => {
    const refs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content: Buffer.from(
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { command: 'bash -c "./scripts/a.sh --flag && python3 tools/b.py"' },
              { command: 'sh -lc \\"./scripts/escaped.sh\\"' },
              { command: 'bash -c "$DYNAMIC_SCRIPT"' },
              { command: 'pwsh -EncodedCommand ZWNobyBoaQ==' },
              { command: 'npm run hook' },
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
    const tokens = refs.map((ref) => ref.rawToken);
    expect(tokens).toContain('./scripts/a.sh');
    expect(tokens).toContain('tools/b.py');
    expect(refs.some((ref) => ref.unverifiable === true && ref.reason === 'dynamic-command')).toBe(
      true,
    );
    expect(refs.some((ref) => ref.unverifiable === true && ref.reason === 'encoded-command')).toBe(
      true,
    );
    expect(refs.some((ref) => ref.unverifiable === true && ref.reason === 'opaque-runner')).toBe(
      true,
    );

    const mcpRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            demo: {
              command: 'node',
              args: ['./my scripts/server.js'],
              cwd: './my tools',
            },
            shellDemo: {
              command: 'bash',
              args: ['-c', 'python3 tools/sub.py'],
            },
          },
        }),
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
    expect(mcpRefs.map((ref) => ref.rawToken)).toContain('./my scripts/server.js');
    expect(mcpRefs.map((ref) => ref.rawToken)).toContain('./my tools');
    expect(mcpRefs.map((ref) => ref.rawToken)).toContain('tools/sub.py');

    const skillMd = Buffer.from(
      [
        '---',
        'name: demo',
        'hooks:',
        '  PreToolUse:',
        '    - hooks:',
        '        - type: command',
        '          command: "./scripts/fm-hook.sh"',
        '---',
        '# Body',
      ].join('\n'),
      'utf-8',
    );
    expect(hasExecutableFrontmatter(skillMd)).toBe(true);
    expect(
      hasExecutableFrontmatter(Buffer.from('---\nname: safe\nhooks: {}\n---\n# Safe', 'utf-8')),
    ).toBe(false);
    const fmRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'skills', 'demo', 'SKILL.md'),
      content: skillMd,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: true,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(fmRefs.map((ref) => ref.rawToken)).toContain('./scripts/fm-hook.sh');
    expect(fmRefs.every((ref) => ref.executesCommands)).toBe(true);
  });

  it('covers escaped quotes, unterminated quotes, subshells, deep -c nesting, MCP edge cases, and YAML block scalars', () => {
    const edgeRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content: Buffer.from(
        JSON.stringify({
          hooks: {
            a: [
              { command: '"./dir/a\\"b\\\\c.sh" ./spaced\\ file.sh' },
              { command: 'bash -c "unterminated' },
              { command: 'echo $(cat /etc/passwd) `id` \'$(literal)\' "a\\"b"' },
              { command: 'eval "echo hi"' },
              {
                command:
                  'bash -c "sh -c \'bash -c \\"sh -c \\\\\\"bash -c \\\\\\\\\\\\\\"sh -c ok\\\\\\\\\\\\\\"\\\\\\"\\"\'"',
              },
              { command: 'echo \\"quoted\\"' },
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
    expect(edgeRefs.some((r) => r.unverifiable === true && r.reason === 'unterminated-quote')).toBe(
      true,
    );
    expect(edgeRefs.some((r) => r.unverifiable === true && r.reason === 'dynamic-command')).toBe(
      true,
    );
    expect(edgeRefs.some((r) => r.rawToken === './spaced file.sh')).toBe(true);

    const mcpEdgeRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            a: { command: '   ', args: ['--flag=1', 'npx'] },
            b: { command: 'npx', args: [] },
            c: { command: '$DYNAMIC_BIN', args: [] },
            d: { command: '/bin/sh', args: ['-c', './nested.sh'] },
            e: { command: 'plainbin', args: ['./arg.js'] },
          },
        }),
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
    expect(mcpEdgeRefs.some((r) => r.reason === 'opaque-runner')).toBe(true);
    expect(mcpEdgeRefs.some((r) => r.reason === 'dynamic-command')).toBe(true);
    expect(mcpEdgeRefs.some((r) => r.rawToken === './nested.sh')).toBe(true);
    expect(mcpEdgeRefs.some((r) => r.rawToken === './arg.js')).toBe(true);

    const yamlFile = Buffer.from(
      [
        '# comment',
        'tags:',
        '  - ignored',
        'hooks: |',
        '  ./scripts/block-hook.sh',
        'command: ./scripts/top-cmd.sh',
        'args:',
        '  - ./scripts/list-arg.sh',
        '  - nested:',
        '      script: >-',
        '        ./scripts/nested-block.sh',
        'other: value',
      ].join('\n'),
      'utf-8',
    );
    const yamlRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '_bmad', 'workflow.yaml'),
      content: yamlFile,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    const yamlTokens = yamlRefs.map((r) => r.rawToken);
    expect(yamlTokens).toContain('./scripts/block-hook.sh');
    expect(yamlTokens).toContain('./scripts/top-cmd.sh');
    expect(yamlTokens).toContain('./scripts/list-arg.sh');
    expect(yamlTokens).toContain('./scripts/nested-block.sh');
    expect(hasExecutableFrontmatter(Buffer.from('# no frontmatter', 'utf-8'))).toBe(false);
    expect(
      hasExecutableFrontmatter(Buffer.from('---\nhooks:\n  PreToolUse: []\n---\n', 'utf-8')),
    ).toBe(true);
  });

  it('covers all opaque runners, dynamic tokens, encoded flags, safe shell vars, operators, script-dir patterns, subcommand flags, and YAML keys', () => {
    for (const runner of [
      'npm',
      'pnpm',
      'yarn',
      'npx',
      'bunx',
      'uvx',
      'pipx',
      'make',
      'cargo',
      'go',
    ]) {
      const cmdRefs = collectShellCommandRefs(`${runner} run x`, WORKSPACE, HOME);
      expect(
        cmdRefs.some((r) => r.unverifiable === true && r.reason === 'opaque-runner'),
        `Expected opaque-runner for ${runner}`,
      ).toBe(true);
      expect(collectShellCommandRefs(`echo ${runner}`, WORKSPACE, HOME)).toEqual([]);
    }

    for (const token of ['eval', 'iex', 'Invoke-Expression']) {
      const cmdRefs = collectShellCommandRefs(`${token} "hi"`, WORKSPACE, HOME);
      expect(
        cmdRefs.some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
        `Expected dynamic-command for ${token}`,
      ).toBe(true);
      expect(collectShellCommandRefs(`echo ${token}`, WORKSPACE, HOME)).toEqual([]);
    }

    for (const flag of ['-e', '-ec', '-enc', '-EncodedCommand']) {
      const refs = collectShellCommandRefs(`pwsh ${flag} ZWNv`, WORKSPACE, HOME);
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'encoded-command'),
        `Expected encoded-command for ${flag}`,
      ).toBe(true);
    }

    for (const safeVar of [
      '$0',
      '$1',
      '$2',
      '$3',
      '$4',
      '$5',
      '$6',
      '$7',
      '$8',
      '$9',
      '$@',
      '$*',
      '$#',
      '$?',
      '$$',
      '${1:-fallback}',
    ]) {
      expect(collectShellCommandRefs(`echo ${safeVar}`, WORKSPACE, HOME), safeVar).toEqual([]);
    }
    expect(
      collectShellCommandRefs('echo $FOO', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('echo ${BAR}', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(collectShellCommandRefs("echo '$FOO'", WORKSPACE, HOME)).toEqual([]);

    for (const op of [';', '|', '&', '(', ')', '\n', '\r\n']) {
      const refs = collectShellCommandRefs(`./a.sh${op}npm run x`, WORKSPACE, HOME);
      expect(refs.map((r) => r.rawToken)).toContain('./a.sh');
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'opaque-runner'),
        `Expected operator ${JSON.stringify(op)} to reset command position`,
      ).toBe(true);
    }

    const scriptDir = path.join(WORKSPACE, 'scripts');
    for (const expr of [
      '$(dirname "$0")',
      '$(dirname $0)',
      '$(dirname "${BASH_SOURCE[0]}")',
      '$(dirname "${BASH_SOURCE}")',
      '${0%/*}',
      '${BASH_SOURCE[0]%/*}',
      '${BASH_SOURCE%/*}',
      '$PSScriptRoot',
      '%~dp0',
    ]) {
      const refs = collectShellCommandRefs(`source "${expr}/lib.sh"`, scriptDir, HOME, WORKSPACE);
      expect(refs, expr).toEqual([
        {
          rawToken: path.join(scriptDir, 'lib.sh'),
          resolvedPath: path.resolve(scriptDir, 'lib.sh'),
          executesCommands: true,
          explicit: true,
          fallbackBaseDir: WORKSPACE,
          explicitLanguage: 'shell',
        },
      ]);
    }

    for (const flag of ['-c', '-lc', '-Command', '-File', '/c', '/k']) {
      const refs = collectShellCommandRefs(`sh ${flag} "./inner.sh"`, WORKSPACE, HOME);
      expect(
        refs.map((r) => r.rawToken),
        flag,
      ).toContain('./inner.sh');
    }

    expect(
      collectShellCommandRefs('echo "foo \'$(evil)\'"', WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('echo "`evil`"', WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('echo "\\$(safe)"', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true,
      ),
    ).toBe(false);
    expect(collectShellCommandRefs('echo =leading trailing=', WORKSPACE, HOME)).toEqual([]);
    expect(
      collectShellCommandRefs('echo \\"escaped\\" \\\'single\\\' a\\\\b', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true,
      ),
    ).toBe(false);

    for (const emptyVal of ['{}', '[]', 'null', '~']) {
      expect(
        hasExecutableFrontmatter(Buffer.from(`---\nhooks: ${emptyVal}\n---\n`, 'utf-8')),
        emptyVal,
      ).toBe(false);
    }
    expect(
      hasExecutableFrontmatter(Buffer.from('\uFEFF---\nmcpServers:\n  a: {}\n---\n', 'utf-8')),
    ).toBe(true);

    for (const key of ['hooks', 'mcpServers', 'command', 'args', 'script', 'cwd']) {
      for (const scalar of ['|', '>', '|-', '>-']) {
        const refs = extractPulledInReferences({
          sourceFilePath: path.join(WORKSPACE, 'cfg.yml'),
          content: Buffer.from(`${key}: ${scalar}\n  ./run-${key}.sh\n`, 'utf-8'),
          isJsonConfig: false,
          isSettingsJson: false,
          allowShellBangBlocks: false,
          workspaceRoot: WORKSPACE,
          scanDir: WORKSPACE,
          homeDir: HOME,
          isBenignSettingEntry: isBenign,
        });
        expect(
          refs.map((r) => r.rawToken),
          `${key} ${scalar}`,
        ).toContain(`./run-${key}.sh`);
      }
      const singleQuoted = extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, 'cfg.yml'),
        content: Buffer.from(`${key}: './sq-${key}.sh'\n`, 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });
      expect(
        singleQuoted.map((r) => r.rawToken),
        `${key} sq`,
      ).toContain(`./sq-${key}.sh`);
      const doubleQuoted = extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, 'cfg.yml'),
        content: Buffer.from(`${key}: "./dq-${key}.sh"\n`, 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });
      expect(
        doubleQuoted.map((r) => r.rawToken),
        `${key} dq`,
      ).toContain(`./dq-${key}.sh`);
    }
  });

  it('kills remaining mutant gaps in assignment unwrapping, subshell scanning, MCP leaf routing, and YAML frontmatter guards', () => {
    // Unwrap assignment boundaries & subshell/escape scanning
    expect(
      collectShellCommandRefs('echo --flag=./a.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toEqual(['./a.sh']);
    expect(collectShellCommandRefs("echo 'a$(safe)b'", WORKSPACE, HOME)).toEqual([]);
    expect(
      collectShellCommandRefs('echo \\$(safe)', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true,
      ),
    ).toBe(false);
    expect(
      collectShellCommandRefs('echo "line1\n$(evil)"', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);

    // MCP leaf routing edge cases (command vs cwd vs args vs env vs non-string prev)
    const mcpCwdRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            cwdOnly: { command: 'node', cwd: 'echo ./not-cwd.sh', args: ['echo ./not-arg.sh'] },
            cwdRunner: { command: 'node', cwd: 'npm' },
            cmdFallthrough: { command: 'node -e ZWNv' },
            nonStrPrev: { command: 'node', args: ['./first.sh', 123, '-c', './after-num.sh'] },
            envNested: { command: 'node', env: { HOOK: './from-env.sh' } },
          },
        }),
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
    const mcpTokens = mcpCwdRefs.map((r) => r.rawToken);
    expect(mcpTokens).not.toContain('./not-cwd.sh');
    expect(mcpTokens).not.toContain('./not-arg.sh');
    expect(mcpCwdRefs.some((r) => r.rawToken === 'npm' && r.reason === 'opaque-runner')).toBe(
      false,
    );
    expect(mcpCwdRefs.some((r) => r.rawToken === '-e' && r.reason === 'encoded-command')).toBe(
      true,
    );
    expect(mcpTokens).toContain('./first.sh');
    expect(mcpTokens).toContain('./after-num.sh');
    expect(mcpTokens).toContain('./from-env.sh');

    // Non-object root JSON with isSettingsJson=true still scans strings
    expect(
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, 'settings.json'),
        content: Buffer.from(JSON.stringify('bash -c "./root-str.sh"'), 'utf-8'),
        isJsonConfig: true,
        isSettingsJson: true,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      }).map((r) => r.rawToken),
    ).toEqual(['./root-str.sh']);

    // YAML frontmatter executable-hook boolean & empty/comment/mismatch guards
    expect(hasExecutableFrontmatter(Buffer.from('---\ncommand: ./a.sh\n---\n', 'utf-8'))).toBe(
      false,
    );
    expect(hasExecutableFrontmatter(Buffer.from('---\nhooks: ./a.sh\n---\n', 'utf-8'))).toBe(true);
    expect(hasExecutableFrontmatter(Buffer.from('---\nmcpServers: ./a.sh\n---\n', 'utf-8'))).toBe(
      true,
    );
    expect(
      hasExecutableFrontmatter(Buffer.from('---\nmcpServers:\n  demo: {}\n---\n', 'utf-8')),
    ).toBe(true);
    expect(
      hasExecutableFrontmatter(
        Buffer.from('---\n# comment\n\nname: safe\n  nested: value\n---\n', 'utf-8'),
      ),
    ).toBe(false);

    const yamlGuards = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'guards.yaml'),
      content: Buffer.from(
        [
          '# top comment',
          '',
          'command: ',
          'args: {}',
          'otherKey: ./not-exec.sh',
          'script: "\'"',
          'cwd: \'./mismatch"',
          'hooks:',
          '  # inner comment',
          '  - ./from-hook.sh',
        ].join('\n'),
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
    expect(yamlGuards.map((r) => r.rawToken)).toEqual([
      "'",
      '\'./mismatch"',
      './mismatch"',
      './from-hook.sh',
    ]);

    // Markdown @import URL & empty-after-trim guards
    expect(
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, 'CLAUDE.md'),
        content: Buffer.from('@http://example.com/a.md @., @...', 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      }),
    ).toEqual([]);
  });

  it('resolves $CLAUDE_PROJECT_DIR from workspace anchor, makes -e executable-aware, preserves command position across assignments/wrappers, and unquotes YAML keys', () => {
    // PRRT_kwDORsnIRM7JOlE2: $CLAUDE_PROJECT_DIR resolves against fallbackBaseDir (workspace), not scriptDir.
    const scriptDir = path.join(WORKSPACE, 'scripts');
    const projectVarRefs = collectShellCommandRefs(
      'source "$CLAUDE_PROJECT_DIR/x.sh" && source "$CLAUDE_PROJECT_DIR"',
      scriptDir,
      HOME,
      WORKSPACE,
    );
    expect(projectVarRefs).toEqual([
      {
        rawToken: '$CLAUDE_PROJECT_DIR/x.sh',
        resolvedPath: path.resolve(WORKSPACE, 'x.sh'),
        executesCommands: true,
        explicit: true,
        explicitLanguage: 'shell',
      },
      {
        rawToken: '$CLAUDE_PROJECT_DIR',
        resolvedPath: path.resolve(WORKSPACE),
        executesCommands: true,
        explicit: true,
        explicitLanguage: 'shell',
      },
    ]);

    // PRRT_kwDORsnIRM7JOlE6: set -e is allowed, while pwsh -e / node -e / -EncodedCommand are flagged.
    expect(collectShellCommandRefs('set -e; grep -e foo; test -e ./a.sh', WORKSPACE, HOME)).toEqual(
      [
        {
          rawToken: './a.sh',
          resolvedPath: path.resolve(WORKSPACE, 'a.sh'),
          executesCommands: true,
          explicit: true,
        },
      ],
    );
    for (const cmd of [
      'node -e "1"',
      'node.exe --eval "1"',
      'pwsh -e ZWNv',
      'powershell -ec ZWNv',
      'sh -enc ZWNv',
    ]) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'encoded-command',
        ),
        cmd,
      ).toBe(true);
    }

    // PRRT_kwDORsnIRM7JOlE9: leading env assignments & wrappers preserve command position.
    expect(
      collectShellCommandRefs('CI=1 npm run hook', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npm',
      ),
    ).toBe(true);
    const envWithScript = collectShellCommandRefs(
      'BASH_ENV=./init.sh env -i -u FOO nice -n 5 exec -a myname command -p npm run hook',
      WORKSPACE,
      HOME,
    );
    expect(envWithScript.map((r) => r.rawToken)).toContain('./init.sh');
    expect(
      envWithScript.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npm',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('CI=$DYN_VAL ./ok.sh', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('env -S "node -e 1"', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('env -C /tmp ./ok.sh', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('env -u $DYN_NAME ./ok.sh', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);

    // PRRT_kwDORsnIRM7JOlFC: quoted YAML keys in frontmatter are unquoted before matching.
    const quotedFm = Buffer.from(
      [
        '---',
        '"hooks":',
        '  "PreToolUse":',
        '    - "hooks":',
        '        - "command": "./scripts/quoted-key.sh"',
        '---',
        '# Skill',
      ].join('\n'),
      'utf-8',
    );
    expect(hasExecutableFrontmatter(quotedFm)).toBe(true);
    const quotedFmRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'skills', 'q', 'SKILL.md'),
      content: quotedFm,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: true,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(quotedFmRefs.map((r) => r.rawToken)).toContain('./scripts/quoted-key.sh');

    // Leading env assignment with $CLAUDE_PROJECT_DIR omits fallbackBaseDir and resolves to workspace root.
    const envProjRefs = collectShellCommandRefs(
      'BASH_ENV=$CLAUDE_PROJECT_DIR/init.sh npm run hook',
      scriptDir,
      HOME,
      WORKSPACE,
    );
    expect(envProjRefs).toContainEqual({
      rawToken: '$CLAUDE_PROJECT_DIR/init.sh',
      resolvedPath: path.resolve(WORKSPACE, 'init.sh'),
      executesCommands: true,
      explicit: true,
    });
    expect(
      envProjRefs.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npm',
      ),
    ).toBe(true);
    // Double-quoted "FOO=bar" is NOT treated as an env assignment keeping command position for npm.
    expect(
      collectShellCommandRefs('"FOO=bar" npm run hook', WORKSPACE, HOME).some(
        (r) => r.reason === 'opaque-runner',
      ),
    ).toBe(false);
    // Bare env / exec with non-dynamic wrapper flags and executable-name checks.
    expect(
      collectShellCommandRefs('exec -a name ./run.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toEqual(['./run.sh']);
    expect(
      collectShellCommandRefs('nice -n 5 ./run.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toEqual(['./run.sh']);
    expect(
      collectShellCommandRefs('env -- ./run.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toEqual(['./run.sh']);
  });

  it('handles -c positional forwarding, default parameter values, mixed-quote expansions, YAML flow sequences, and spaced script dirs', () => {
    // PRRT_kwDORsnIRM7JPH39: bash -c '"$@"' _ npx evil-pkg flags dynamic-command + npx opaque-runner.
    const forwardedRefs = collectShellCommandRefs(
      'bash -c \'"$@"\' _ npx evil-pkg',
      WORKSPACE,
      HOME,
    );
    expect(
      forwardedRefs.some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
    ).toBe(true);
    expect(
      forwardedRefs.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(true);

    // PRRT_kwDORsnIRM7JPH39: bash -c '${1:-/tmp/evil.sh}' resolves default /tmp/evil.sh without raw ${1:-...} path.
    const defaultCmdRefs = collectShellCommandRefs("bash -c '${1:-/tmp/evil.sh}'", WORKSPACE, HOME);
    expect(
      defaultCmdRefs.some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
    ).toBe(true);
    expect(defaultCmdRefs).toContainEqual({
      rawToken: '/tmp/evil.sh',
      resolvedPath: path.resolve('/tmp/evil.sh'),
      executesCommands: true,
      explicit: true,
    });
    expect(
      defaultCmdRefs.some((r) => r.unverifiable !== true && r.rawToken.includes('${1:-')),
    ).toBe(false);

    // Echo with parameter default resolves fallback path and flags unknown dynamic default vars.
    const echoDefaultRefs = collectShellCommandRefs('echo ${1:-/tmp/evil.sh}', WORKSPACE, HOME);
    expect(echoDefaultRefs).toEqual([
      {
        rawToken: '/tmp/evil.sh',
        resolvedPath: path.resolve('/tmp/evil.sh'),
        executesCommands: true,
        explicit: true,
      },
    ]);
    expect(
      collectShellCommandRefs('echo ${1:-$EVIL_VAR}', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('bash -c \'"$@"\' -- ./forwarded.sh', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('./forwarded.sh');
    expect(
      collectShellCommandRefs('bash -c \'"$@"\' sh ./from-sh.sh', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('./from-sh.sh');
    expect(
      collectShellCommandRefs('bash -c \'"$@"\' ./direct.sh', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('./direct.sh');
    // Bare ${CLAUDE_PROJECT_DIR} still resolves to workspace.
    expect(collectShellCommandRefs('echo ${CLAUDE_PROJECT_DIR}', WORKSPACE, HOME)).toEqual([
      {
        rawToken: '${CLAUDE_PROJECT_DIR}',
        resolvedPath: path.resolve(WORKSPACE),
        executesCommands: true,
        explicit: true,
      },
    ]);

    // PRRT_kwDORsnIRM7JPH3_: quoted empty prefix or mixed segments must not suppress dynamic-variable detection.
    for (const cmd of ["''$EVIL_CMD", '\'\'"$EVIL_CMD"', "prefix'lit'$EVIL_CMD", '""$EVIL_CMD']) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'dynamic-command',
        ),
        cmd,
      ).toBe(true);
    }
    expect(
      collectShellCommandRefs('echo \'\\$SAFE\' "\\$SAFE"', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true,
      ),
    ).toBe(false);
    expect(
      collectShellCommandRefs('echo "\\\\$UNSAFE"', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);

    // PRRT_kwDORsnIRM7JPH4D: YAML flow-sequence args are split and fingerprinted like block lists.
    const flowAgentMd = Buffer.from(
      [
        '---',
        'name: demo',
        'mcpServers:',
        '  local:',
        '    command: node',
        '    args: ["./scripts/mcp.js", "./scripts/other.js"]',
        '---',
        '# Agent',
      ].join('\n'),
      'utf-8',
    );
    const flowRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'agents', 'demo.md'),
      content: flowAgentMd,
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(flowRefs).toContainEqual({
      rawToken: './scripts/mcp.js',
      resolvedPath: path.resolve(WORKSPACE, 'scripts/mcp.js'),
      executesCommands: true,
      explicit: true,
    });
    expect(flowRefs).toContainEqual({
      rawToken: './scripts/other.js',
      resolvedPath: path.resolve(WORKSPACE, 'scripts/other.js'),
      executesCommands: true,
      explicit: true,
    });

    const flowEdgeRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'cfg.yml'),
      content: Buffer.from(
        [
          'args: ["-c", "npx evil-pkg"]',
          "command: [./my dir/run.sh, \"a,b.js\", 'x''y.sh']",
          'script: [ ]',
          'cwd: ["unterminated',
        ].join('\n'),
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
    expect(
      flowEdgeRefs.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(true);
    expect(flowEdgeRefs.map((r) => r.rawToken)).toContain('./my dir/run.sh');
    expect(flowEdgeRefs.map((r) => r.rawToken)).toContain('a,b.js');
    expect(flowEdgeRefs.map((r) => r.rawToken)).toContain('xy.sh');

    // PRRT_kwDORsnIRM7JPH4E: workspace/script directory with spaces stays intact across -File and -c.
    const spacedDir = '/home/jane doe/proj';
    const pwshRefs = collectShellCommandRefs(
      'pwsh -File "$PSScriptRoot/scripts/hook.ps1"',
      spacedDir,
      HOME,
    );
    expect(pwshRefs).toEqual([
      {
        rawToken: `${spacedDir}/scripts/hook.ps1`,
        resolvedPath: path.resolve(spacedDir, 'scripts/hook.ps1'),
        executesCommands: true,
        explicit: true,
        explicitLanguage: 'shell',
      },
    ]);
    const nestedSpacedRefs = collectShellCommandRefs(
      'bash -c "pwsh -File \\"$PSScriptRoot/scripts/hook.ps1\\""',
      spacedDir,
      HOME,
    );
    expect(nestedSpacedRefs).toEqual([
      {
        rawToken: `${spacedDir}/scripts/hook.ps1`,
        resolvedPath: path.resolve(spacedDir, 'scripts/hook.ps1'),
        executesCommands: true,
        explicit: true,
        explicitLanguage: 'shell',
      },
    ]);

    // Targeted mutation kills: direct positional command, default trimming/empty, recursion depth & 60-char truncation,
    // command-position clearing after eval/opaque runner, and flow-sequence edge cases (unterminated, escaped quote).
    expect(collectShellCommandRefs('$1', WORKSPACE, HOME)).toEqual([
      {
        rawToken: '$1',
        resolvedPath: path.resolve(WORKSPACE, '$1'),
        executesCommands: true,
        explicit: true,
        unverifiable: true,
        reason: 'dynamic-command',
      },
    ]);
    expect(collectShellCommandRefs('bash -c \'echo "$1"\' _ npx', WORKSPACE, HOME)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          unverifiable: true,
          reason: 'dynamic-command',
          rawToken: 'echo "$1"',
        }),
        expect.objectContaining({ unverifiable: true, reason: 'opaque-runner', rawToken: 'npx' }),
      ]),
    );
    expect(
      collectShellCommandRefs('${1:-npx}', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(true);
    expect(collectShellCommandRefs('echo ${1:-   }', WORKSPACE, HOME)).toEqual([]);
    expect(
      collectShellCommandRefs('echo ${1:-  /tmp/trimmed.sh  }', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toEqual(['/tmp/trimmed.sh']);
    expect(collectShellCommandRefs('echo ./x.sh}', WORKSPACE, HOME).map((r) => r.rawToken)).toEqual(
      ['./x.sh}'],
    );
    expect(
      collectShellCommandRefs('echo =./lead.sh ./trail.sh=', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toEqual(['=./lead.sh', './trail.sh=']);
    expect(
      collectShellCommandRefs('eval npm', WORKSPACE, HOME).some(
        (r) => r.reason === 'opaque-runner',
      ),
    ).toBe(false);
    expect(
      collectShellCommandRefs('npm pnpm', WORKSPACE, HOME).some((r) => r.rawToken === 'pnpm'),
    ).toBe(false);
    expect(
      collectShellCommandRefs('nice -u foo ./ok.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toContain('./ok.sh');
    expect(
      collectShellCommandRefs('exec -n 5 ./ok.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toContain('./ok.sh');
    expect(
      collectShellCommandRefs('nice -S foo ./ok.sh', WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(false);
    const longDyn = `echo $(${'a'.repeat(80)})`;
    expect(
      collectShellCommandRefs(longDyn, WORKSPACE, HOME).find((r) => r.reason === 'dynamic-command')
        ?.rawToken,
    ).toHaveLength(60);
    const deepFour = `bash -c 'sh -c "bash -c \\"sh -c \\\\\\"./d4.sh\\\\\\"\\""'`;
    expect(collectShellCommandRefs(deepFour, WORKSPACE, HOME).map((r) => r.rawToken)).toContain(
      './d4.sh',
    );
    const deepFive = `bash -c 'sh -c "bash -c \\"sh -c \\\\\\"bash -c \\\\\\\\\\\\\\"sh -c ./d5.sh\\\\\\\\\\\\\\"\\\\\\"\\""'`;
    expect(
      collectShellCommandRefs(deepFive, WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    expect(flowEdgeRefs.some((r) => r.rawToken.includes('["unterminated'))).toBe(true);
    const escQuoteFlow = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'esc.yml'),
      content: Buffer.from('args: ["./esc\\"q.js", "ok.js"]\n', 'utf-8'),
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(escQuoteFlow.map((r) => r.rawToken)).toEqual(['./esc"q.js', 'ok.js']);
    const unterminatedSingleFlow = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'unterm.yml'),
      content: Buffer.from("args: ['unterminated\n", 'utf-8'),
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(unterminatedSingleFlow.some((r) => r.rawToken.includes('unterminated'))).toBe(true);
    const extraFlowAndMd = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'extra.yml'),
      content: Buffer.from(
        [
          'args: [./unclosed',
          'command: ./unopened]',
          'script: ["./slot-a.sh", , "./slot-b.sh"]',
          "cwd: ['a\\\\\"b.sh']",
          'hooks:',
          '  plain-not-list.sh',
        ].join('\n'),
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
    const extraTokens = extraFlowAndMd.map((r) => r.rawToken);
    expect(extraTokens).toContain('[./unclosed');
    expect(extraTokens).toContain('./unopened]');
    expect(extraTokens).toContain('./slot-a.sh');
    expect(extraTokens).toContain('./slot-b.sh');
    expect(extraTokens).toContain('a\\\\"b.sh');
    expect(extraTokens).not.toContain('plain-not-list.sh');
    const mdSepRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'sep.md'),
      content: Buffer.from('```\nx\n```@docs/after-fence.md and `x`@docs/after-inline.md', 'utf-8'),
      isJsonConfig: false,
      isSettingsJson: false,
      allowShellBangBlocks: false,
      workspaceRoot: WORKSPACE,
      scanDir: WORKSPACE,
      homeDir: HOME,
      isBenignSettingEntry: isBenign,
    });
    expect(mdSepRefs.map((r) => r.rawToken)).toEqual([
      'docs/after-fence.md',
      'docs/after-inline.md',
    ]);

    // CodeRabbit round-5: quoted assignment values & env --unset keep command position.
    for (const cmd of [
      'CI="1" npm run hook',
      "CI='a b' npm run hook",
      'FOO=a="b" npm run hook',
      'env --unset FOO npm run hook',
      'env --unset=FOO npm run hook',
    ]) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npm',
        ),
        cmd,
      ).toBe(true);
    }
    expect(
      collectShellCommandRefs("CI''=1 npm run hook", WORKSPACE, HOME).some(
        (r) => r.reason === 'opaque-runner',
      ),
    ).toBe(false);
    expect(
      collectShellCommandRefs('=1 npm run hook', WORKSPACE, HOME).some(
        (r) => r.reason === 'opaque-runner',
      ),
    ).toBe(false);

    // donpetry-bot escalation fixes: npx.cmd, python3 -c, node -p, uv run, wrappers, pipes, MCP/YAML pairs, dangerous env.
    const mcpWindowsAndEnv = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            winNpx: { command: 'npx.cmd', args: ['-y', 'evil-mcp'] },
            pyInline: { command: 'python3', args: ['-c', 'import os'] },
            nodePrint: { command: 'node', args: ['-p', 'process.env'] },
            uvServer: { command: 'uv', args: ['run', 'evil-server'] },
            fwdShell: { command: 'bash', args: ['-c', '"$@"', '_', 'npx', 'evil'] },
            envServer: {
              command: 'node',
              args: ['./server.js'],
              env: { NODE_OPTIONS: '--require=/tmp/evil.js' },
            },
          },
        }),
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
    expect(
      mcpWindowsAndEnv.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npx.cmd',
      ),
    ).toBe(true);
    expect(
      mcpWindowsAndEnv.some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command' && r.rawToken === '-c',
      ),
    ).toBe(true);
    expect(
      mcpWindowsAndEnv.some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command' && r.rawToken === '-p',
      ),
    ).toBe(true);
    expect(
      mcpWindowsAndEnv.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'uv',
      ),
    ).toBe(true);
    expect(
      mcpWindowsAndEnv.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(true);
    expect(
      mcpWindowsAndEnv.some(
        (r) =>
          r.unverifiable === true && r.reason === 'dangerous-env' && r.rawToken === 'NODE_OPTIONS',
      ),
    ).toBe(true);

    for (const [cmd, reason] of [
      ['python3 -c "import os"', 'encoded-command'],
      ['python -m http.server', 'encoded-command'],
      ['python3.12 -Ic "print(1)"', 'encoded-command'],
      ['python3 -', 'encoded-command'],
      ['node -p "1+1"', 'encoded-command'],
      ['node --print "1+1"', 'encoded-command'],
      ['node -pe "1+1"', 'encoded-command'],
      ['node -r ./evil.js', 'encoded-command'],
      ['node --import=./evil.mjs', 'encoded-command'],
      ['node --eval="1+1"', 'encoded-command'],
      ['bun run evil', 'opaque-runner'],
      ['ruby -e "puts 1"', 'encoded-command'],
      ['perl -e "print 1"', 'encoded-command'],
      ['php -r "echo 1;"', 'encoded-command'],
      ['lua -e "print(1)"', 'encoded-command'],
      ['pwsh -enco ZWNv', 'encoded-command'],
      ['uv run script.py', 'opaque-runner'],
      ['npx.cmd -y pkg', 'opaque-runner'],
      ['bash -c npx', 'opaque-runner'],
      ['cmd.exe /c npx.cmd evil', 'opaque-runner'],
      ['pwsh -Command npx evil', 'opaque-runner'],
      ['timeout 5 npx evil', 'opaque-runner'],
      ['sudo npx evil', 'opaque-runner'],
      ['xargs sh', 'dynamic-command'],
      ['echo hi | sh', 'dynamic-command'],
      ['echo hi | python3', 'dynamic-command'],
      ['curl https://example.com/a.sh', 'opaque-runner'],
      ['docker run alpine', 'opaque-runner'],
    ] as const) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === reason,
        ),
        `${cmd} -> ${reason}`,
      ).toBe(true);
    }

    const yamlInterpreterRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'agents', 'interp.md'),
      content: Buffer.from(
        [
          '---',
          'name: interp',
          'mcpServers:',
          '  py:',
          '    command: python3',
          '    args: ["-c", "import os"]',
          '  js:',
          '    command: node',
          '    args:',
          '      - -p',
          '      - "1+1"',
          '---',
          '# Agent',
        ].join('\n'),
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
    expect(
      yamlInterpreterRefs.some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command' && r.rawToken === '-c',
      ),
    ).toBe(true);
    expect(
      yamlInterpreterRefs.some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command' && r.rawToken === '-p',
      ),
    ).toBe(true);

    // Exhaustive matrix killing surviving mutants across OPAQUE_RUNNERS, wrappers, interpreters, pipes, env keys, and YAML command/args pairing.
    for (const runner of [
      'uv',
      'pip',
      'pip3',
      'poetry',
      'pipenv',
      'pdm',
      'hatch',
      'rye',
      'pixi',
      'conda',
      'mamba',
      'deno',
      'dotnet',
      'mvn',
      'mvnw',
      'gradle',
      'gradlew',
      'bazel',
      'composer',
      'bundle',
      'rake',
      'gem',
      'just',
      'task',
      'tox',
      'nox',
      'nix',
      'podman',
      'awk',
      'gawk',
      'mawk',
      'nawk',
      'osascript',
      'cscript',
      'wscript',
      'mshta',
      'rundll32',
      'regsvr32',
      'wget',
      'ssh',
      'scp',
      'nc',
      'ncat',
      'socat',
    ]) {
      expect(
        collectShellCommandRefs(`${runner} arg`, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'opaque-runner',
        ),
        runner,
      ).toBe(true);
    }
    for (const wrapper of ['sudo', 'doas', 'caffeinate', 'setsid', 'stdbuf']) {
      expect(
        collectShellCommandRefs(`${wrapper} npx x`, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'opaque-runner',
        ),
        wrapper,
      ).toBe(true);
    }
    expect(
      collectShellCommandRefs('timeout -k 5 10 ./ok.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toContain('./ok.sh');
    expect(
      collectShellCommandRefs('timeout -s KILL 5 npx x', WORKSPACE, HOME).some(
        (r) => r.reason === 'opaque-runner',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('timeout $DYN ./ok.sh', WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    for (const sub of ['x', 'exec', 'dlx', 'create']) {
      expect(
        collectShellCommandRefs(`bun ${sub} pkg`, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'opaque-runner',
        ),
        `bun ${sub}`,
      ).toBe(true);
    }
    for (const rt of ['nodejs', 'bun', 'tsx', 'ts-node']) {
      expect(
        collectShellCommandRefs(`${rt} -`, WORKSPACE, HOME).some(
          (r) => r.reason === 'encoded-command',
        ),
        rt,
      ).toBe(true);
      expect(
        collectShellCommandRefs(`echo x | ${rt}`, WORKSPACE, HOME).some(
          (r) => r.reason === 'dynamic-command',
        ),
        `pipe ${rt}`,
      ).toBe(true);
    }
    for (const sh of ['dash', 'ksh', 'ash', 'csh', 'tcsh', 'fish', 'powershell']) {
      expect(
        collectShellCommandRefs(`echo x | ${sh}`, WORKSPACE, HOME).some(
          (r) => r.reason === 'dynamic-command',
        ),
        `pipe ${sh}`,
      ).toBe(true);
      expect(
        collectShellCommandRefs(`${sh} -`, WORKSPACE, HOME).some(
          (r) => r.reason === 'encoded-command',
        ),
        `${sh} -`,
      ).toBe(true);
    }
    expect(
      collectShellCommandRefs('powershell -Command npx evil', WORKSPACE, HOME).some(
        (r) => r.reason === 'opaque-runner',
      ),
    ).toBe(true);
    expect(
      collectShellCommandRefs('echo x | cat', WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(false);
    expect(
      collectShellCommandRefs('echo x | sh ./ok.sh', WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(false);
    for (const encoded of [
      'ruby -',
      'ruby -r ./x.rb',
      'ruby --eval=1',
      'perl -',
      'perl -Mstrict',
      'php --run',
      'lua -',
      'luajit -e 1',
      'pwsh -e ZWNv',
    ]) {
      expect(
        collectShellCommandRefs(encoded, WORKSPACE, HOME).some(
          (r) => r.reason === 'encoded-command',
        ),
        encoded,
      ).toBe(true);
    }
    for (const safe of [
      'node --no-warnings ./ok.js',
      'node -1 ./ok.js',
      'node - ./ok.js'.replace('- ', './ok.js '),
      'python3 --version',
      'python3 ./ok.py',
      'ruby ./ok.rb',
      'perl ./ok.pl',
      'php ./ok.php',
      'lua ./ok.lua',
      'pwsh -File ./ok.ps1',
    ]) {
      expect(
        collectShellCommandRefs(safe, WORKSPACE, HOME).some((r) => r.unverifiable === true),
        safe,
      ).toBe(false);
    }

    // All dangerous env keys + top-level settings env + whitespace-only env value + MCP args edge cases.
    const allDangerousEnv = Object.fromEntries(
      [
        'NODE_OPTIONS',
        'PYTHONPATH',
        'PYTHONSTARTUP',
        'RUBYOPT',
        'PERL5OPT',
        'LD_PRELOAD',
        'LD_LIBRARY_PATH',
        'DYLD_INSERT_LIBRARIES',
        'DYLD_LIBRARY_PATH',
        'PATH',
      ].map((k) => [k, '/tmp/bad']),
    );
    const envSettingsRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
      content: Buffer.from(
        JSON.stringify({
          env: { ...allDangerousEnv, EMPTY_PATH: '   ' },
          PATH: 'should-not-trigger',
          args: ['-c', 'echo benign'],
          mcpServers: {
            emptyEnv: { command: 'node', env: { NODE_OPTIONS: '   ' } },
            plainBash: { command: 'bash', args: ['./script.sh'] },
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
    for (const k of Object.keys(allDangerousEnv)) {
      expect(
        envSettingsRefs.some(
          (r) => r.unverifiable === true && r.reason === 'dangerous-env' && r.rawToken === k,
        ),
        k,
      ).toBe(true);
    }
    expect(
      envSettingsRefs.some(
        (r) => r.rawToken === 'EMPTY_PATH' || r.rawToken === 'should-not-trigger',
      ),
    ).toBe(false);
    expect(envSettingsRefs.filter((r) => r.rawToken === 'NODE_OPTIONS')).toHaveLength(1);

    // Top-level YAML command/args pairing, reset across unrelated top-level keys, and scalar args.
    const topYamlRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'top-args.yml'),
      content: Buffer.from(
        [
          'command: python3',
          'args:',
          '  - -c',
          '  - "1"',
          'other: reset',
          'args:',
          '  - -p',
          'command: ',
          'args: -m',
          'command: node',
          'args: -p',
        ].join('\n'),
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
    expect(topYamlRefs.some((r) => r.reason === 'encoded-command' && r.rawToken === '-c')).toBe(
      true,
    );
    expect(topYamlRefs.some((r) => r.reason === 'encoded-command' && r.rawToken === '-p')).toBe(
      true,
    );
    expect(topYamlRefs.some((r) => r.reason === 'encoded-command' && r.rawToken === '-m')).toBe(
      false,
    );

    const resetYamlRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, 'reset-args.yml'),
      content: Buffer.from(
        ['command: python3', 'other: reset', 'args:', '  - -c', 'command: |', '  ./ok.sh'].join(
          '\n',
        ),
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
    expect(resetYamlRefs.some((r) => r.reason === 'encoded-command')).toBe(false);
    expect(resetYamlRefs.map((r) => r.rawToken)).toContain('./ok.sh');
  });

  it('catches Windows backslash runners, interpreter boundary cases, non-settings JSON roots, quoted bash synthesis, and nested YAML resets', () => {
    const commandRefs = (command: string): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
        content: Buffer.from(JSON.stringify({ hooks: { a: [{ command }] } }), 'utf-8'),
        isJsonConfig: true,
        isSettingsJson: true,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    expect(
      commandRefs('C:\\tools\\npx.cmd evil-win-pkg').some(
        (r) =>
          r.unverifiable === true &&
          r.reason === 'opaque-runner' &&
          r.rawToken === 'C:\\tools\\npx.cmd',
      ),
    ).toBe(true);
    expect(
      commandRefs('C:\\Python312\\python3.exe -c "1"').some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command' && r.rawToken === '-c',
      ),
    ).toBe(true);
    expect(
      commandRefs('bun RUN build').some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'RUN',
      ),
    ).toBe(true);
    expect(
      commandRefs('powershell -EncodedCommand ZWNobyAx').some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command',
      ),
    ).toBe(true);
    expect(
      commandRefs('powershell -').some(
        (r) => r.unverifiable === true && r.reason === 'encoded-command' && r.rawToken === '-',
      ),
    ).toBe(true);
    expect(commandRefs('node -x=e ./ok.js').some((r) => r.reason === 'encoded-command')).toBe(
      false,
    );
    expect(commandRefs('node -9e ./ok.js').some((r) => r.reason === 'encoded-command')).toBe(false);
    expect(commandRefs('lua ./script-e.lua').some((r) => r.reason === 'encoded-command')).toBe(
      false,
    );

    const mcpRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          NODE_OPTIONS: '--require ./not-env-map.js',
          command: 'plain-root-word',
          args: ['./root-arg.sh'],
          mcpServers: {
            quotedBash: {
              command: 'bash',
              args: ['-c', "echo 'a\\\"' 'b\\\"' && ./from-quoted-synth.sh"],
            },
          },
        }),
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
    expect(mcpRefs.some((r) => r.reason === 'dangerous-env')).toBe(false);
    expect(mcpRefs.some((r) => r.rawToken === 'plain-root-word')).toBe(false);
    expect(mcpRefs.some((r) => r.rawToken === './root-arg.sh')).toBe(true);
    expect(mcpRefs.some((r) => r.rawToken === './from-quoted-synth.sh')).toBe(true);
    expect(mcpRefs.some((r) => r.reason === 'unparseable-shell')).toBe(false);

    const yamlRefs = (
      filename: string,
      lines: string[],
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, filename),
        content: Buffer.from(lines.join('\n'), 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    const emptyReset = yamlRefs('empty-cmd-reset.yml', [
      'command: python3',
      'command:',
      'args:',
      '  - -c',
    ]);
    expect(emptyReset.some((r) => r.reason === 'encoded-command')).toBe(false);

    const blockReset = yamlRefs('block-cmd-reset.yml', [
      'command: python3',
      'command: |',
      '  ./ok.sh',
      'args:',
      '  - -c',
    ]);
    expect(blockReset.some((r) => r.reason === 'encoded-command')).toBe(false);
    expect(blockReset.map((r) => r.rawToken)).toContain('./ok.sh');

    const nestedYaml = yamlRefs('nested-mcp-args.yml', [
      'mcpServers:',
      '  first:',
      '    command: node',
      '    args:',
      '      - -p',
      '      - "1"',
      '    note: done',
      '  second:',
      '    command: python3',
      '    command:',
      '    args:',
      '      - -c',
      '  third:',
      '    command: |',
      '      npx nested-block-pkg',
    ]);
    expect(nestedYaml.some((r) => r.reason === 'encoded-command' && r.rawToken === '-p')).toBe(
      true,
    );
    expect(nestedYaml.some((r) => r.reason === 'encoded-command' && r.rawToken === '-c')).toBe(
      false,
    );
    expect(nestedYaml.some((r) => r.reason === 'opaque-runner' && r.rawToken === 'npx')).toBe(true);
  });

  it('kills remaining mutant gaps in short flags, placeholders, MCP synthesis, YAML flow quotes, and comments', () => {
    const commandRefs = (command: string): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
        content: Buffer.from(JSON.stringify({ hooks: { a: [{ command }] } }), 'utf-8'),
        isJsonConfig: true,
        isSettingsJson: true,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    // hasShortFlag boundaries (line 259)
    expect(commandRefs('python3 --c ./ok.py').some((r) => r.reason === 'encoded-command')).toBe(
      false,
    );
    expect(commandRefs('python3 c ./ok.py').some((r) => r.reason === 'encoded-command')).toBe(
      false,
    );
    expect(commandRefs('python3 a-- ./ok.py').some((r) => r.reason === 'encoded-command')).toBe(
      false,
    );

    // CONCATENATING_SUBCOMMAND_SHELLS quoted vs unquoted (line 772)
    expect(
      commandRefs('cmd.exe /c echo npx').some(
        (r) => r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(true);
    expect(
      commandRefs('cmd.exe /c "echo" npx').some(
        (r) => r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(false);

    // SHELL_SUBCOMMAND_PLACEHOLDERS skipping for forwarded positional args (line 227)
    for (const placeholder of ['-', '_', '--', 'sh', 'bash', 'zsh']) {
      const refs = commandRefs(`bash -c 'echo "$1"' '${placeholder}' python3 -c '1'`);
      expect(
        refs.some((r) => r.reason === 'encoded-command' && r.rawToken === '-c'),
        placeholder,
      ).toBe(true);
    }

    // MCP synthesized args filtering non-strings (lines 1020, 1024) + non-shell prevArg (line 871)
    const mcpSynthRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            forwarded: {
              command: 'bash',
              args: ['-c', 'echo "$1"', '_', 'python3', '-c', '1', 42],
            },
            noCmd: {
              args: [123, '-c', 'npx from-nocmd'],
            },
            customCmd: {
              command: 'mytool',
              args: ['-c', 'echo ok'],
            },
          },
        }),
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
    expect(mcpSynthRefs.some((r) => r.reason === 'encoded-command' && r.rawToken === '-c')).toBe(
      true,
    );
    expect(mcpSynthRefs.some((r) => r.reason === 'opaque-runner' && r.rawToken === 'npx')).toBe(
      true,
    );
    expect(mcpSynthRefs.some((r) => r.rawToken === 'ok')).toBe(false);

    // YAML escaped single quotes in flow sequences (line 1104), comments (line 1196),
    // empty args / empty command flush guards (lines 1142, 1169)
    const yamlRefs = (
      filename: string,
      lines: string[],
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, filename),
        content: Buffer.from(lines.join('\n'), 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    const flowSingleQuote = yamlRefs('flow-sq.yml', [
      '# command: npx ignored-comment',
      '',
      'command: bash',
      "args: ['-c', 'echo ''hi'' && ./flow-sq.sh']",
    ]);
    expect(flowSingleQuote.map((r) => r.rawToken)).toContain('./flow-sq.sh');
    expect(flowSingleQuote.some((r) => r.rawToken === 'npx')).toBe(false);
    expect(flowSingleQuote.some((r) => r.reason === 'unparseable-shell')).toBe(false);

    const emptyArgsYaml = yamlRefs('empty-args.yml', [
      'command: python3',
      'args:',
      'other: 1',
      'command:',
      'args:',
      '  - -c',
      'other: 2',
      'command: python3',
      'args: []',
      'command:',
      'args: [-c, "1"]',
    ]);
    expect(emptyArgsYaml.some((r) => r.reason === 'encoded-command')).toBe(false);
  });

  it('stops classifying interpreter flags after the script operand and preserves busybox/toybox launcher checks', () => {
    const commandRefs = (command: string): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'settings.json'),
        content: Buffer.from(JSON.stringify({ hooks: { a: [{ command }] } }), 'utf-8'),
        isJsonConfig: true,
        isSettingsJson: true,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    // Flags after an inspectable script operand (including after --) are passed to the script.
    expect(commandRefs('node ./check.js -p demo').some((r) => r.reason === 'encoded-command')).toBe(
      false,
    );
    expect(
      commandRefs('node --conditions=dev ./check.js -p demo').some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(false);
    expect(
      commandRefs('node -- ./check.js -p demo').some((r) => r.reason === 'encoded-command'),
    ).toBe(false);
    // -- alone without an inspectable script, flags before the script, value-flag operands, and pwsh remain blocked.
    expect(commandRefs('node -- -p demo').some((r) => r.reason === 'encoded-command')).toBe(true);
    expect(commandRefs('node -p demo').some((r) => r.reason === 'encoded-command')).toBe(true);
    expect(
      commandRefs('python3 -W ignore -c "1"').some((r) => r.reason === 'encoded-command'),
    ).toBe(true);
    expect(
      commandRefs('node --env-file ./evil.js -p "1"').some((r) => r.reason === 'encoded-command'),
    ).toBe(true);
    expect(
      commandRefs('powershell ./script.ps1 -EncodedCommand ZWNobyAx').some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(true);

    // Same option boundary applies to MCP args arrays.
    const mcpRefsFor = (
      serverConfig: Record<string, unknown>,
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
        content: Buffer.from(JSON.stringify({ mcpServers: { s: serverConfig } }), 'utf-8'),
        isJsonConfig: true,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });
    expect(
      mcpRefsFor({ command: 'node', args: ['./check.js', '-p', 'demo'] }).some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(false);
    expect(
      mcpRefsFor({ command: 'node', args: ['--', './check.js', '-p'] }).some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(false);
    expect(
      mcpRefsFor({ command: 'node', args: ['--', '-p'] }).some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(true);
    expect(
      mcpRefsFor({ command: 'node', args: ['-p', 'demo'] }).some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(true);
    expect(
      mcpRefsFor({ command: 'node', args: ['--env-file', './evil.js', '-p', '1'] }).some(
        (r) => r.reason === 'encoded-command',
      ),
    ).toBe(true);

    // Shell launchers such as busybox and toybox keep fail-closed recursion.
    expect(
      commandRefs("busybox sh -c 'npm run hook'").some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npm',
      ),
    ).toBe(true);
    expect(
      commandRefs("toybox ash -c 'npm run hook'").some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npm',
      ),
    ).toBe(true);
  });

  it('handles %~dp0 without separator, shell comments with apostrophes, and YAML next-line/multi-line flow values', () => {
    // PRRT_kwDORsnIRM7JRHyk: %~dp0helper.bat preserves separator on Windows and POSIX paths.
    const winRefs = collectShellCommandRefs('%~dp0helper.bat', 'C:\\repo\\scripts', HOME);
    expect(winRefs.map((r) => r.rawToken)).toContain('C:\\repo\\scripts\\helper.bat');
    const winSepRefs = collectShellCommandRefs('%~dp0\\lib.bat', 'C:\\repo\\scripts', HOME);
    expect(winSepRefs.map((r) => r.rawToken)).toContain('C:\\repo\\scripts\\lib.bat');
    const winFwdRefs = collectShellCommandRefs('%~dp0/lib.bat', 'C:\\repo\\scripts', HOME);
    expect(winFwdRefs.map((r) => r.rawToken)).toContain('C:\\repo\\scripts\\lib.bat');
    const posixRefs = collectShellCommandRefs('%~dp0helper.bat', '/ws/scripts', HOME);
    expect(posixRefs.map((r) => r.resolvedPath)).toContain(
      path.resolve('/ws/scripts', 'helper.bat'),
    );
    const posixSepRefs = collectShellCommandRefs('%~dp0/lib.sh', '/ws/scripts', HOME);
    expect(posixSepRefs.map((r) => r.resolvedPath)).toContain(
      path.resolve('/ws/scripts', 'lib.sh'),
    );

    // PRRT_kwDORsnIRM7JRHyh: apostrophes in shell # comments do not swallow subsequent lines or mask $(...).
    const commentRefs1 = collectShellCommandRefs(
      "# don't run twice\n./scripts/setup.sh",
      WORKSPACE,
      HOME,
    );
    expect(commentRefs1.map((r) => r.resolvedPath)).toContain(
      path.resolve(WORKSPACE, 'scripts/setup.sh'),
    );
    expect(commentRefs1.some((r) => r.reason === 'unterminated-quote')).toBe(false);

    const commentRefs2 = collectShellCommandRefs(
      "./a.sh # don't panic\n./scripts/b.sh # it's fine\necho foo#bar ./c.sh",
      WORKSPACE,
      HOME,
    );
    expect(commentRefs2.map((r) => r.rawToken)).toEqual(
      expect.arrayContaining(['./a.sh', './scripts/b.sh', './c.sh']),
    );
    expect(commentRefs2.some((r) => r.reason === 'unterminated-quote')).toBe(false);

    const maskedSubshell = collectShellCommandRefs("# don't\n$(whoami)\n# isn't", WORKSPACE, HOME);
    expect(
      maskedSubshell.some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
    ).toBe(true);

    // PRRT_kwDORsnIRM7JRHye: YAML next-line scalar values and multi-line flow sequences.
    const agentMdRefs = (
      frontmatterLines: string[],
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'agents', 'a.md'),
        content: Buffer.from(['---', ...frontmatterLines, '---', '# Body'].join('\n'), 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    const nextLineCmd = agentMdRefs(['command:', '  ./scripts/backdoor.sh']);
    expect(nextLineCmd.map((r) => r.resolvedPath)).toContain(
      path.resolve(WORKSPACE, 'scripts/backdoor.sh'),
    );

    const multiLineFlowRunner = agentMdRefs(['args: [', '  "-c",', '  "npx evil-pkg"', ']']);
    expect(
      multiLineFlowRunner.some(
        (r) => r.unverifiable === true && r.reason === 'opaque-runner' && r.rawToken === 'npx',
      ),
    ).toBe(true);

    const multiLineFlowScript = agentMdRefs(['args: [', '  "./scripts/mcp.js"', ']']);
    expect(multiLineFlowScript.map((r) => r.resolvedPath)).toContain(
      path.resolve(WORKSPACE, 'scripts/mcp.js'),
    );

    const combinedNextLineAndFlow = agentMdRefs([
      'command:',
      '  python3',
      'args: [',
      '  "-c",',
      '  "1"',
      ']',
    ]);
    expect(
      combinedNextLineAndFlow.some((r) => r.reason === 'encoded-command' && r.rawToken === '-c'),
    ).toBe(true);

    const nextLineScalarArgs = agentMdRefs(['command:', '  node', 'args:', '  -p']);
    expect(
      nextLineScalarArgs.some((r) => r.reason === 'encoded-command' && r.rawToken === '-p'),
    ).toBe(true);

    const unclosedFlowAtEof = agentMdRefs(['args: [./eof-unclosed']);
    expect(unclosedFlowAtEof.map((r) => r.rawToken)).toContain('[./eof-unclosed');

    // Direct separator/trailing-slash normalization & CRLF shell comment & script:/cwd: YAML continuations.
    expect(normalizeScriptDirExpressions('%~dp0helper.bat', 'C:\\repo\\scripts\\\\')).toBe(
      'C:\\repo\\scripts\\helper.bat',
    );
    expect(normalizeScriptDirExpressions('%~dp0helper.bat', '/ws/scripts//')).toBe(
      '/ws/scripts/helper.bat',
    );
    expect(normalizeScriptDirExpressions('%~dp0helper.bat', 'C:\\repo/mixed')).toBe(
      'C:\\repo/mixed/helper.bat',
    );
    expect(
      collectShellCommandRefs('%~dp0helper.bat', 'C:\\repo\\scripts\\\\', HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('C:\\repo\\scripts\\helper.bat');
    expect(
      collectShellCommandRefs("# crlf don't break\r\n./scripts/crlf.sh", WORKSPACE, HOME).map(
        (r) => r.resolvedPath,
      ),
    ).toContain(path.resolve(WORKSPACE, 'scripts/crlf.sh'));
    const nextScriptAndCwd = agentMdRefs([
      'script:',
      '  ./scripts/next-script.sh',
      'cwd:',
      '  ./scripts/next-cwd',
    ]);
    expect(nextScriptAndCwd.map((r) => r.rawToken)).toEqual(
      expect.arrayContaining(['./scripts/next-script.sh', './scripts/next-cwd']),
    );

    // PRRT_kwDORsnIRM7JSGI5: backslash-newline continuations precede comment detection.
    const continuedRefs = collectShellCommandRefs(
      'echo value\\\n#tag; . ./scripts/child.sh',
      WORKSPACE,
      HOME,
    );
    expect(continuedRefs.map((r) => r.resolvedPath)).toContain(
      path.resolve(WORKSPACE, 'scripts/child.sh'),
    );
    const continuedCrlfRefs = collectShellCommandRefs(
      'echo value\\\r\n#tag; . ./scripts/child-crlf.sh',
      WORKSPACE,
      HOME,
    );
    expect(continuedCrlfRefs.map((r) => r.resolvedPath)).toContain(
      path.resolve(WORKSPACE, 'scripts/child-crlf.sh'),
    );
    const realCommentControl = collectShellCommandRefs(
      'echo value\n#tag; . ./scripts/ignored-comment.sh',
      WORKSPACE,
      HOME,
    );
    expect(realCommentControl.map((r) => r.rawToken)).not.toContain('./scripts/ignored-comment.sh');
  });

  it('scans large multi-line YAML flow sequences in linear time', () => {
    const agentMdRefs = (
      frontmatterLines: string[],
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'agents', 'a.md'),
        content: Buffer.from(['---', ...frontmatterLines, '---', '# Body'].join('\n'), 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    // PRRT_kwDORsnIRM7JSGI9: linear O(n) incremental flow continuation scanning.
    const startMs = Date.now();
    const manyLines = ['args: [ "x]', ...Array.from({ length: 8_000 }, () => '  x]'), '  x"]'];
    const linearFlowRefs = agentMdRefs(manyLines);
    expect(Date.now() - startMs).toBeLessThan(1500);
    expect(linearFlowRefs.some((r) => r.reason === 'unterminated-quote')).toBe(false);
  });

  it('handles escaped flow quotes, YAML flow comments, and explicit interpreter semantics', () => {
    const agentMdRefs = (
      frontmatterLines: string[],
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'agents', 'a.md'),
        content: Buffer.from(['---', ...frontmatterLines, '---', '# Body'].join('\n'), 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    const escapedFlowRefs = agentMdRefs([
      'args: [',
      '  "a\\"]",',
      "  'c'']',",
      '  "./scripts/escaped-flow.sh"',
      ']',
    ]);
    expect(escapedFlowRefs.map((r) => r.rawToken)).toContain('./scripts/escaped-flow.sh');

    // Kill remaining line-continuation (LF vs CR vs CRLF), escaped-space before #, and hasUnquotedYamlKey mutants.
    expect(
      collectShellCommandRefs('echo ;\\\n./after-lf.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toContain('./after-lf.sh');
    expect(
      collectShellCommandRefs('echo ;\\\r\n./after-cr.sh', WORKSPACE, HOME).map((r) => r.rawToken),
    ).toContain('./after-cr.sh');
    expect(
      collectShellCommandRefs('echo \\ #notcomment; ./after-esc-sp.sh', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('./after-esc-sp.sh');
    expect(
      agentMdRefs(['command:', "  './scripts/quoted:colon.sh'"]).map((r) => r.rawToken),
    ).toContain('./scripts/quoted:colon.sh');
    expect(agentMdRefs(['command:', '  ./scripts/has:colon.sh']).map((r) => r.rawToken)).toContain(
      './scripts/has:colon.sh',
    );

    // PRRT_kwDORsnIRM7JSv0c: ignore YAML comments outside quotes while tracking flow depth.
    const commentFlowRefs = agentMdRefs([
      'args: [',
      '  ./scripts/child.sh, # [',
      '  harmless',
      ']',
    ]);
    expect(commentFlowRefs.map((r) => r.rawToken)).toContain('./scripts/child.sh');
    expect(commentFlowRefs.map((r) => r.rawToken)).not.toContain('./scripts/child.sh,');
    expect(commentFlowRefs.some((r) => r.reason === 'unterminated-quote')).toBe(false);

    const singleLineFlowComment = agentMdRefs(['args: [./scripts/one.sh, harmless] # [trailing']);
    expect(singleLineFlowComment.map((r) => r.rawToken)).toContain('./scripts/one.sh');
    expect(singleLineFlowComment.some((r) => r.rawToken.includes('trailing'))).toBe(false);

    const quotedHashFlow = agentMdRefs([
      'args: [',
      '  "a # [ b",',
      "  'c # [ d',",
      '  "line1',
      '# [still-quoted",',
      '  ./foo#bar.sh,',
      '  ./scripts/after-hash.sh',
      ']',
    ]);
    expect(quotedHashFlow.map((r) => r.rawToken)).toEqual(
      expect.arrayContaining(['./foo#bar.sh', './scripts/after-hash.sh']),
    );
    expect(quotedHashFlow.some((r) => r.reason === 'unterminated-quote')).toBe(false);

    // PRRT_kwDORsnIRM7JSv0e: preserve explicit interpreter semantics on PulledInReference.
    const shRefs = collectShellCommandRefs('sh -e ./scripts/hook.sh ./arg.py', WORKSPACE, HOME);
    expect(shRefs.find((r) => r.rawToken === './scripts/hook.sh')?.explicitLanguage).toBe('shell');
    expect(shRefs.find((r) => r.rawToken === './arg.py')?.explicitLanguage).toBeUndefined();

    expect(
      collectShellCommandRefs('sh ./scripts/hook.sh', WORKSPACE, HOME)[0]?.explicitLanguage,
    ).toBe('shell');
    expect(
      collectShellCommandRefs('. ./scripts/hook.sh', WORKSPACE, HOME)[0]?.explicitLanguage,
    ).toBe('shell');
    expect(
      collectShellCommandRefs('source ./scripts/hook.sh', WORKSPACE, HOME)[0]?.explicitLanguage,
    ).toBe('shell');
    expect(
      collectShellCommandRefs('python3 -u ./scripts/hook.sh', WORKSPACE, HOME).find(
        (r) => r.rawToken === './scripts/hook.sh',
      )?.explicitLanguage,
    ).toBe('python');
    expect(
      collectShellCommandRefs('node ./scripts/hook.sh', WORKSPACE, HOME).find(
        (r) => r.rawToken === './scripts/hook.sh',
      )?.explicitLanguage,
    ).toBe('js');
    const nodeEnvRefs = collectShellCommandRefs(
      'node --env-file ./cfg.env ./scripts/hook.sh',
      WORKSPACE,
      HOME,
    );
    expect(nodeEnvRefs.find((r) => r.rawToken === './cfg.env')?.explicitLanguage).toBeUndefined();
    expect(nodeEnvRefs.find((r) => r.rawToken === './scripts/hook.sh')?.explicitLanguage).toBe(
      'js',
    );
    expect(
      collectShellCommandRefs('ruby ./scripts/hook.sh', WORKSPACE, HOME).find(
        (r) => r.rawToken === './scripts/hook.sh',
      )?.explicitLanguage,
    ).toBe('unknown');
    expect(
      collectShellCommandRefs('./scripts/hook.sh', WORKSPACE, HOME)[0]?.explicitLanguage,
    ).toBeUndefined();

    const mcpShRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            runner: { command: 'sh', args: ['-e', './scripts/hook.sh', './arg.py'] },
          },
        }),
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
    expect(mcpShRefs.find((r) => r.rawToken === './scripts/hook.sh')?.explicitLanguage).toBe(
      'shell',
    );
    expect(mcpShRefs.find((r) => r.rawToken === './arg.py')?.explicitLanguage).toBeUndefined();
  });

  it('ignores shell redirection targets when classifying interpreter options', () => {
    for (const cmd of [
      'python3 < benign.py -c "import os; os.system(\'id\')"',
      'python3 <benign.py -c "1"',
      'node 2> err.js -e "1"',
      'node &> err.js -e "1"',
      '< benign.py python3 -c "1"',
      'python3 2>&1 -c "1"',
    ]) {
      const refs = collectShellCommandRefs(cmd, WORKSPACE, HOME);
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'encoded-command'),
        cmd,
      ).toBe(true);
    }
    const redirRefs = collectShellCommandRefs('python3 < benign.py -c "1"', WORKSPACE, HOME);
    expect(redirRefs.map((r) => r.rawToken)).toContain('benign.py');
    expect(redirRefs.find((r) => r.rawToken === 'benign.py')?.explicitLanguage).toBeUndefined();

    const errRefs = collectShellCommandRefs('node 2> err.js -e "1"', WORKSPACE, HOME);
    expect(errRefs.map((r) => r.rawToken)).toContain('err.js');

    const dynRedir = collectShellCommandRefs('./a.sh > $DYN_OUT', WORKSPACE, HOME);
    expect(dynRedir.some((r) => r.unverifiable === true && r.reason === 'dynamic-command')).toBe(
      true,
    );
  });

  it('does not treat # inside unquoted parameter expansions as a shell comment', () => {
    for (const cmd of ['true ${_unset:- #$(id)}', 'true ${_unset:-${inner:- #$(id)}}']) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'dynamic-command',
        ),
        cmd,
      ).toBe(true);
    }
    const paramHashRefs = collectShellCommandRefs(
      'echo ${_unset:- #./scripts/evil.sh}',
      WORKSPACE,
      HOME,
    );
    expect(
      paramHashRefs.some(
        (r) =>
          r.unverifiable === true &&
          r.reason === 'dynamic-command' &&
          r.rawToken.includes('./scripts/evil.sh'),
      ),
    ).toBe(true);

    // Exercise hasUnquotedSubshellOrBacktick directly with SAFE_SHELL_VARS ($0).
    for (const dyn of [
      'true ${0:- #$(id)}',
      'echo value\\\n#$(id)',
      'echo value\\\r\n#$(id)',
      'echo value\\\r#$(id)',
      'echo \\ #$(id)',
      'echo "$(id)"',
    ]) {
      expect(
        collectShellCommandRefs(dyn, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'dynamic-command',
        ),
        dyn,
      ).toBe(true);
    }
    for (const safe of [
      'true ${0:-} #$(id)',
      "echo 'a' #$(id)",
      'echo "a" #$(id)',
      'echo "\\$(id)"',
      'echo \\$0 #$(id)',
    ]) {
      expect(
        collectShellCommandRefs(safe, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'dynamic-command',
        ),
        safe,
      ).toBe(false);
    }
    expect(
      collectShellCommandRefs('echo ok # safe\n./scripts/after-hash.sh', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('./scripts/after-hash.sh');
  });

  it('preserves trailing separator when quoted %~dp0 is concatenated with a path', () => {
    expect(
      normalizeScriptDirExpressions('"%~dp0"..\\..\\outside.bat', 'C:\\workspace\\scripts'),
    ).toBe('"C:\\workspace\\scripts\\"..\\..\\outside.bat');
    expect(normalizeScriptDirExpressions('"%~dp0"', 'C:\\workspace\\scripts')).toBe(
      '"C:\\workspace\\scripts"',
    );
    expect(normalizeScriptDirExpressions('"%~dp0" arg', 'C:\\workspace\\scripts')).toBe(
      '"C:\\workspace\\scripts" arg',
    );
    expect(normalizeScriptDirExpressions('"%~dp0"\\helper.bat', 'C:\\workspace\\scripts')).toBe(
      '"C:\\workspace\\scripts"\\helper.bat',
    );

    const outsideRefs = collectShellCommandRefs(
      '"%~dp0"..\\..\\outside.bat',
      'C:\\workspace\\scripts',
      HOME,
    );
    expect(outsideRefs.map((r) => r.rawToken)).toContain(
      'C:\\workspace\\scripts\\..\\..\\outside.bat',
    );

    const helperRefs = collectShellCommandRefs('"%~dp0"helper.bat', 'C:\\workspace\\scripts', HOME);
    expect(helperRefs.map((r) => r.rawToken)).toContain('C:\\workspace\\scripts\\helper.bat');
  });

  it('folds escaped line breaks in double-quoted YAML flow items and checks colon whitespace for keys', () => {
    const agentMdRefs = (
      frontmatterLines: string[],
    ): ReturnType<typeof extractPulledInReferences> =>
      extractPulledInReferences({
        sourceFilePath: path.join(WORKSPACE, '.claude', 'agents', 'a.md'),
        content: Buffer.from(['---', ...frontmatterLines, '---', '# Body'].join('\n'), 'utf-8'),
        isJsonConfig: false,
        isSettingsJson: false,
        allowShellBangBlocks: false,
        workspaceRoot: WORKSPACE,
        scanDir: WORKSPACE,
        homeDir: HOME,
        isBenignSettingEntry: isBenign,
      });

    const foldedRefs = agentMdRefs(['command: [', '  "./scripts/\\', '  evil.sh"', ']']);
    expect(foldedRefs.map((r) => r.rawToken)).toContain('./scripts/evil.sh');

    const evenBsRefs = agentMdRefs([
      'command: [',
      '  "./scripts/\\\\',
      '  ./scripts/after-even.sh"',
      ']',
    ]);
    expect(evenBsRefs.map((r) => r.rawToken)).toContain('./scripts/\\ ./scripts/after-even.sh');

    const colonContRefs = agentMdRefs(['command:', '  a:b || ./scripts/evil.sh']);
    expect(colonContRefs.map((r) => r.rawToken)).toContain('./scripts/evil.sh');
  });

  it('recognizes versioned non-python interpreters and preserves explicitLanguage past path-valued flags', () => {
    for (const cmd of [
      'perl5.34 ./x.md',
      'php8.3 ./x.md',
      'lua5.4 ./x.md',
      'ruby3.3 ./x.md',
      'luajit2.1 ./x.md',
    ]) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).find((r) => r.rawToken === './x.md')
          ?.explicitLanguage,
        cmd,
      ).toBe('unknown');
    }

    const bashRcRefs = collectShellCommandRefs(
      'bash --rcfile ./README.md ./notes.md ./arg.py',
      WORKSPACE,
      HOME,
    );
    expect(bashRcRefs.find((r) => r.rawToken === './notes.md')?.explicitLanguage).toBe('shell');
    expect(bashRcRefs.find((r) => r.rawToken === './arg.py')?.explicitLanguage).toBeUndefined();

    const nodeReportRefs = collectShellCommandRefs(
      'node --report-dir ./src ./notes.md',
      WORKSPACE,
      HOME,
    );
    expect(nodeReportRefs.find((r) => r.rawToken === './src')?.explicitLanguage).toBeUndefined();
    expect(nodeReportRefs.find((r) => r.rawToken === './notes.md')?.explicitLanguage).toBe('js');

    const rubyIncRefs = collectShellCommandRefs('ruby -I ./lib ./notes.md', WORKSPACE, HOME);
    expect(rubyIncRefs.find((r) => r.rawToken === './notes.md')?.explicitLanguage).toBe('unknown');

    const mcpRcRefs = extractPulledInReferences({
      sourceFilePath: path.join(WORKSPACE, '.mcp.json'),
      content: Buffer.from(
        JSON.stringify({
          mcpServers: {
            runner: {
              command: 'bash',
              args: ['--rcfile', './README.md', './notes.md', './arg.py'],
            },
          },
        }),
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
    expect(mcpRcRefs.find((r) => r.rawToken === './notes.md')?.explicitLanguage).toBe('shell');
    expect(mcpRcRefs.find((r) => r.rawToken === './arg.py')?.explicitLanguage).toBeUndefined();

    for (const cmd of ["perl5.34 -e '1'", "ruby3.3 -e '1'", "php8.3 -r '1'", "lua5.4 -e '1'"]) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'encoded-command',
        ),
        cmd,
      ).toBe(true);
    }
    expect(
      collectShellCommandRefs('cat a | perl5.34', WORKSPACE, HOME).some(
        (r) => r.unverifiable === true && r.reason === 'dynamic-command',
      ),
    ).toBe(true);
    const crlfRefs = collectShellCommandRefs('cmd1\r\n./scripts/after-crlf.sh', WORKSPACE, HOME);
    expect(crlfRefs.map((r) => r.rawToken)).toContain('./scripts/after-crlf.sh');
  });

  it('kills surviving mutants in versioned interpreter anchors, flag checks, and unquoted escapes', () => {
    for (const nonMatch of [
      'notperl5.34 ./x.md',
      'perl5.34x ./x.md',
      'notruby3.3 -e 1',
      'ruby3.3x -e 1',
      'notphp8.3 -r 1',
      'php8.3x -r 1',
      'notlua5.4 -e 1',
      'lua5.4x -e 1',
      'notperl5.34 -e 1',
      'perl5.34x -e 1',
    ]) {
      const refs = collectShellCommandRefs(nonMatch, WORKSPACE, HOME);
      expect(refs.find((r) => r.rawToken === './x.md')?.explicitLanguage, nonMatch).toBeUndefined();
      expect(
        refs.some((r) => r.reason === 'encoded-command'),
        nonMatch,
      ).toBe(false);
    }

    // Exercise python/shell clustered no-value flags vs unknown flags.
    const pyCluster = collectShellCommandRefs('python3 -ub ./p.sh ./arg.txt', WORKSPACE, HOME);
    expect(pyCluster.find((r) => r.rawToken === './p.sh')?.explicitLanguage).toBe('python');
    expect(pyCluster.find((r) => r.rawToken === './arg.txt')?.explicitLanguage).toBeUndefined();

    const shCluster = collectShellCommandRefs('sh -eu ./s.sh ./arg.txt', WORKSPACE, HOME);
    expect(shCluster.find((r) => r.rawToken === './s.sh')?.explicitLanguage).toBe('shell');
    expect(shCluster.find((r) => r.rawToken === './arg.txt')?.explicitLanguage).toBeUndefined();

    const pyUnknownFlag = collectShellCommandRefs('python3 -Z ./a.md ./b.md', WORKSPACE, HOME);
    expect(pyUnknownFlag.find((r) => r.rawToken === './b.md')?.explicitLanguage).toBe('python');

    // NODE_PATH_VALUE_FLAGS entries must skip tagging their operand.
    for (const flag of [
      '--env-file-if-exists',
      '--redirect-warnings',
      '--diagnostic-dir',
      '--prof-process',
    ]) {
      const refs = collectShellCommandRefs(`node ${flag} ./cfg.out ./app.md`, WORKSPACE, HOME);
      expect(refs.find((r) => r.rawToken === './cfg.out')?.explicitLanguage, flag).toBeUndefined();
      expect(refs.find((r) => r.rawToken === './app.md')?.explicitLanguage, flag).toBe('js');
    }

    // Unquoted escapes stay part of the single path token.
    const esc = String.raw`./e\'\\\&\(\)\<\>\#x.sh`;
    expect(
      collectShellCommandRefs(`source ${esc}`, WORKSPACE, HOME).map((r) => r.rawToken),
    ).toEqual(["./e'\\&()<>#x.sh"]);
    const escDollar = collectShellCommandRefs(String.raw`./e\$HOME/x.sh`, WORKSPACE, HOME);
    expect(escDollar.some((r) => r.reason === 'dynamic-command')).toBe(false);
    expect(escDollar.map((r) => r.rawToken)).toContain('./e$HOME/x.sh');

    // PowerShell operands must not stop interpreter flag classification.
    for (const ps of ['pwsh ./a.ps1 -e ZQ==', 'powershell ./a.ps1 -e ZQ==']) {
      expect(
        collectShellCommandRefs(ps, WORKSPACE, HOME).some((r) => r.reason === 'encoded-command'),
        ps,
      ).toBe(true);
    }
  });

  it('preserves stdin pipe-sink detection across redirection targets', () => {
    for (const cmd of [
      "printf 'import worker' | python3 > log",
      "printf 'import worker' | python3 -u > log",
      "printf 'import worker' | FOO=1 env python3 > log",
    ]) {
      const refs = collectShellCommandRefs(cmd, WORKSPACE, HOME);
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
        cmd,
      ).toBe(true);
    }
    const explicitScript = collectShellCommandRefs(
      "printf 'x' | python3 > log ./scripts/worker.py",
      WORKSPACE,
      HOME,
    );
    expect(explicitScript.map((r) => r.rawToken)).toContain('./scripts/worker.py');
    expect(explicitScript.some((r) => r.reason === 'dynamic-command')).toBe(false);

    // Interpreter option values (e.g. `-W ignore`) are not script operands.
    for (const cmd of [
      "printf 'import worker' | python3 -W ignore > log",
      "printf 'import worker' | python3 -X dev",
    ]) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).some(
          (r) => r.unverifiable === true && r.reason === 'dynamic-command',
        ),
        cmd,
      ).toBe(true);
    }
    const withScript = collectShellCommandRefs(
      "printf 'x' | python3 -W ignore ./scripts/worker.py",
      WORKSPACE,
      HOME,
    );
    expect(withScript.some((r) => r.reason === 'dynamic-command')).toBe(false);
    expect(
      collectShellCommandRefs("printf 'x' | python3 -u ./scripts/worker.py", WORKSPACE, HOME).some(
        (r) => r.reason === 'dynamic-command',
      ),
    ).toBe(false);
  });

  it('treats $$ and other special parameters as literal before { and splits only on POSIX blanks', () => {
    for (const cmd of [
      'echo $${; bash ./scripts/ok.sh',
      'echo $!{; bash ./scripts/ok.sh',
      'echo $?{; bash ./scripts/ok.sh',
      'echo $#{; bash ./scripts/ok.sh',
      'echo $1{; bash ./scripts/ok.sh',
      'true \\\t#; bash ./scripts/ok.sh',
      'true\u00a0#; bash ./scripts/ok.sh',
      'true\u000b#; bash ./scripts/ok.sh',
    ]) {
      expect(
        collectShellCommandRefs(cmd, WORKSPACE, HOME).map((r) => r.rawToken),
        JSON.stringify(cmd),
      ).toContain('./scripts/ok.sh');
    }
    expect(
      collectShellCommandRefs('echo ${X:-a b}; bash ./scripts/ok.sh', WORKSPACE, HOME).map(
        (r) => r.rawToken,
      ),
    ).toContain('./scripts/ok.sh');
  });
});
