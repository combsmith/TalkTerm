import path from 'node:path';

export type ScriptLanguage = 'js' | 'python' | 'shell' | 'unknown';

export interface PulledInReference {
  readonly resolvedPath: string;
  readonly rawToken: string;
  readonly executesCommands: boolean;
  readonly explicit: boolean;
  readonly unverifiable?: boolean;
  readonly reason?: string;
  readonly probeExtensions?: readonly string[];
  readonly fallbackBaseDir?: string;
  readonly explicitLanguage?: ScriptLanguage;
}

export interface ExtractReferencesOptions {
  readonly sourceFilePath: string;
  readonly content: Buffer;
  readonly isJsonConfig: boolean;
  readonly isSettingsJson: boolean;
  readonly allowShellBangBlocks: boolean;
  readonly workspaceRoot: string;
  readonly scanDir: string;
  readonly homeDir: string;
  readonly isBenignSettingEntry: (key: string, value: unknown) => boolean;
}

const SCRIPT_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.py',
  '.ps1',
  '.bat',
  '.cmd',
]);

const KNOWN_FILE_EXTENSIONS = new Set([
  ...SCRIPT_EXTENSIONS,
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.md',
  '.mdc',
  '.env',
]);

const IGNORED_COMMAND_BINARIES = new Set([
  '/bin/sh',
  '/bin/bash',
  '/bin/zsh',
  '/usr/bin/env',
  'cmd.exe',
]);

const OPAQUE_RUNNERS = new Set([
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'bunx',
  'uv',
  'uvx',
  'pip',
  'pip3',
  'pipx',
  'poetry',
  'pipenv',
  'pdm',
  'hatch',
  'rye',
  'pixi',
  'conda',
  'mamba',
  'deno',
  'make',
  'cargo',
  'go',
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
  'docker',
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
  'curl',
  'wget',
  'ssh',
  'scp',
  'nc',
  'ncat',
  'socat',
]);

const REDIRECT_OP_TAIL = /^[<>|]+(?:&(?:[-0-9]+)?)?/;
const SHELL_OPERATORS = new Set([';', '|', '&', '(', ')', '\n']);
const PROJECT_VAR_PREFIXES = ['${CLAUDE_PROJECT_DIR}', '$CLAUDE_PROJECT_DIR', '{project-root}'];
const HOME_VAR_PREFIXES = ['${HOME}', '$HOME'];
const SAFE_SHELL_VARS = new Set([
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '@',
  '*',
  '#',
  '?',
  '$',
]);
const KNOWN_DYNAMIC_TOKENS = new Set(['eval', 'iex', 'invoke-expression', 'xargs']);
const URL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const MARKDOWN_AT_IMPORT_PATTERN =
  /(?:^|[\s([{])@((?:~\/|\/|\.{1,2}\/|[A-Za-z0-9_.-]+\/|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})[^\s)\]}"'`<>]*)/g;
const PROJECT_PATH_PATTERN =
  /(?:\{project-root\}|\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR)[\\/]([^\s)\]}"'`<>]+)/g;
const SHELL_BANG_BLOCK_PATTERN = /!`([^`\r\n]+)`/g;
const FENCED_CODE_PATTERN = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_PATTERN = /`[^`\r\n]*`/g;
const FRONTMATTER_PATTERN = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SHELL_SUBCOMMAND_FLAG = /^-(?:[a-zA-Z]*c|command)$/i;
const WINDOWS_SUBCOMMAND_FLAG = /^\/[ck]$/i;
const UNAMBIGUOUS_ENCODED_FLAG = /^-(?:ec|enc|encodedcommand)$/i;
const SHELL_SUBCOMMAND_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'csh',
  'tcsh',
  'fish',
  'cmd',
  'pwsh',
  'powershell',
]);
const CONCATENATING_SUBCOMMAND_SHELLS = new Set(['cmd', 'pwsh', 'powershell']);
const JS_RUNTIME_BINARIES = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node']);
const BUN_OPAQUE_SUBCOMMANDS = new Set(['run', 'x', 'exec', 'dlx', 'create']);
const PYTHON_BINARY_PATTERN = /^(?:python[0-9.]*|py|pypy[0-9.]*)$/;
const VERSIONED_OTHER_INTERPRETERS = /^(?:ruby|perl|php|lua|luajit)[0-9.]*$/;
const RUBY_BINARY_PATTERN = /^ruby[0-9.]*$/;
const PERL_BINARY_PATTERN = /^perl[0-9.]*$/;
const PHP_BINARY_PATTERN = /^php[0-9.]*$/;
const LUA_BINARY_PATTERN = /^lua(?:jit)?[0-9.]*$/;
const SHELL_NO_VALUE_FLAG = /^(?:-[abCefhmnuvx]+|--(?:login|noprofile|norc|posix))$/;
const PYTHON_NO_VALUE_FLAG = /^-[bBdEiIOqRsSuvx]+$/;
const EXECUTABLE_EXT_PATTERN = /\.(?:exe|cmd|bat|com|ps1)$/i;
const NODE_LONG_EVAL_FLAG =
  /^--(?:eval|print|input-type|require|import|loader|experimental-loader)(?:=|$)/i;
const NODE_PATH_VALUE_FLAGS = new Set([
  '--env-file',
  '--env-file-if-exists',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--report-dir',
  '--prof-process',
  '-c',
  '--conditions',
]);
const RUBY_LONG_EVAL_FLAG = /^--(?:eval|require)(?:=|$)/;
const PWSH_ENCODED_FLAG = /^-(?:e|ec|enc[a-z]*)$/i;
const DANGEROUS_ENV_KEYS = new Set([
  'node_options',
  'pythonpath',
  'pythonstartup',
  'rubyopt',
  'perl5opt',
  'ld_preload',
  'ld_library_path',
  'dyld_insert_libraries',
  'dyld_library_path',
  'path',
]);
const SHELL_ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPERS = new Set([
  'env',
  'command',
  'builtin',
  'exec',
  'nohup',
  'nice',
  'time',
  'sudo',
  'doas',
  'caffeinate',
  'setsid',
  'stdbuf',
  'timeout',
  'busybox',
  'toybox',
]);
const ENV_UNVERIFIABLE_FLAG = /^(?:-S|--split-string|-C|--chdir)(?:=|$)/;
const SHELL_VAR_PATTERN = /\$(?:\{([A-Za-z0-9_@#?*$-]+)(?::[^}]*)?\}|([A-Za-z0-9_@#?*$]+))/g;
const SCRIPT_DIR_PATTERNS = [
  /\$\(\s*dirname\s+"?\$0"?\s*\)/g,
  /\$\(\s*dirname\s+"?\$\{BASH_SOURCE(?:\[0\])?\}"?\s*\)/g,
  /\$\{0%\/\*\}/g,
  /\$\{BASH_SOURCE(?:\[0\])?%\/\*\}/g,
  /\$PSScriptRoot/gi,
];
const EXECUTABLE_YAML_KEYS = new Set(['hooks', 'mcpservers', 'command', 'args', 'script', 'cwd']);

const DOUBLE_QUOTED_ESCAPES = new Set(['"', '\\', '$']);
const UNQUOTED_ESCAPES = new Set([
  '"',
  "'",
  '\\',
  ' ',
  '$',
  ';',
  '|',
  '&',
  '(',
  ')',
  '<',
  '>',
  '#',
  '\t',
]);
export const SPECIAL_SHELL_PARAM_CHAR = /^[$!?#*@\-0-9]$/;
const SHELL_BLANK = /^[ \t]$/;
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(['-u', '--unset']),
  nice: new Set(['-n']),
  exec: new Set(['-a']),
  timeout: new Set(['-k', '-s']),
};
export const SCRIPT_DIR_PLACEHOLDER = '__TALKTERM_SCRIPT_DIR__';
const POSITIONAL_VAR_PATTERN =
  /\$(?:\{(?:[0-9]+|[@*])(?::?[-=+?][^}]*|#[^}]*|%[^}]*|\/[^}]*)?\}|[0-9@*])/;
const PARAMETER_DEFAULT_PATTERN = /\$\{[A-Za-z0-9_@#?*$]+:?[-=+]([^}]*)\}/g;
const SHELL_SUBCOMMAND_PLACEHOLDERS = new Set(['-', '_', '--', 'sh', 'bash', 'zsh']);

interface ShellWord {
  readonly text: string;
  readonly hasQuotes: boolean;
  readonly isAssignment: boolean;
  readonly expandableText: string;
  readonly isCommandPosition: boolean;
  readonly precededByPipe: boolean;
  readonly isRedirectTarget: boolean;
}

interface TokenizeResult {
  readonly tokens: ShellWord[];
  readonly unterminatedQuote: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isExecutableScriptPath(filePath: string): boolean {
  return SCRIPT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function normalizeExecutableBase(token: string): string {
  return path.posix
    .basename(token.replace(/\\/g, '/'))
    .toLowerCase()
    .replace(EXECUTABLE_EXT_PATTERN, '');
}

function hasShortFlag(arg: string, letters: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) {
    return false;
  }
  for (let i = 1; i < arg.length; i += 1) {
    const ch = arg.charAt(i);
    if (letters.includes(ch)) {
      return true;
    }
    if (!/[A-Za-z]/.test(ch)) {
      return false;
    }
  }
  return false;
}

function classifyInterpreterArg(
  binaryBase: string,
  argText: string,
): 'encoded-command' | 'opaque-runner' | null {
  if (binaryBase === 'bun' && BUN_OPAQUE_SUBCOMMANDS.has(argText.toLowerCase())) {
    return 'opaque-runner';
  }
  if (PYTHON_BINARY_PATTERN.test(binaryBase)) {
    return argText === '-' || hasShortFlag(argText, 'cm') ? 'encoded-command' : null;
  }
  if (JS_RUNTIME_BINARIES.has(binaryBase)) {
    return argText === '-' || hasShortFlag(argText, 'epr') || NODE_LONG_EVAL_FLAG.test(argText)
      ? 'encoded-command'
      : null;
  }
  if (RUBY_BINARY_PATTERN.test(binaryBase)) {
    return argText === '-' || hasShortFlag(argText, 'er') || RUBY_LONG_EVAL_FLAG.test(argText)
      ? 'encoded-command'
      : null;
  }
  if (PERL_BINARY_PATTERN.test(binaryBase)) {
    return argText === '-' || hasShortFlag(argText, 'eEmM') ? 'encoded-command' : null;
  }
  if (PHP_BINARY_PATTERN.test(binaryBase)) {
    return argText === '-r' || argText === '--run' ? 'encoded-command' : null;
  }
  if (LUA_BINARY_PATTERN.test(binaryBase)) {
    return argText === '-' || /^-[eEl]/.test(argText) ? 'encoded-command' : null;
  }
  if (binaryBase === 'pwsh' || binaryBase === 'powershell') {
    return argText === '-' || PWSH_ENCODED_FLAG.test(argText) ? 'encoded-command' : null;
  }
  if (SHELL_SUBCOMMAND_BINARIES.has(binaryBase) && argText === '-') {
    return 'encoded-command';
  }
  return null;
}

function interpreterLanguageForBinary(binaryBase: string): ScriptLanguage | null {
  if (SHELL_SUBCOMMAND_BINARIES.has(binaryBase) || binaryBase === 'source' || binaryBase === '.') {
    return 'shell';
  }
  if (PYTHON_BINARY_PATTERN.test(binaryBase)) {
    return 'python';
  }
  if (JS_RUNTIME_BINARIES.has(binaryBase)) {
    return 'js';
  }
  if (VERSIONED_OTHER_INTERPRETERS.test(binaryBase)) {
    return 'unknown';
  }
  return null;
}

function isKnownNoValueInterpreterFlag(binaryBase: string, token: string): boolean {
  if (SHELL_SUBCOMMAND_BINARIES.has(binaryBase)) {
    return SHELL_NO_VALUE_FLAG.test(token);
  }
  if (PYTHON_BINARY_PATTERN.test(binaryBase)) {
    return PYTHON_NO_VALUE_FLAG.test(token);
  }
  return false;
}

function isPotentialFlagValue(binaryBase: string, prevToken: string): boolean {
  return (
    prevToken !== '--' &&
    prevToken.startsWith('-') &&
    !prevToken.includes('=') &&
    !isKnownNoValueInterpreterFlag(binaryBase, prevToken)
  );
}

function isNonScriptFlagOperand(binaryBase: string, prevToken: string): boolean {
  return JS_RUNTIME_BINARIES.has(binaryBase) && NODE_PATH_VALUE_FLAGS.has(prevToken.toLowerCase());
}

function isInterpreterScriptOperand(binaryBase: string, token: string, prevToken: string): boolean {
  if (token.startsWith('-') || binaryBase === 'pwsh' || binaryBase === 'powershell') {
    return false;
  }
  if (isPotentialFlagValue(binaryBase, prevToken)) {
    return false;
  }
  return isExecutableScriptPath(token);
}

function isPipeSinkInterpreter(binaryBase: string): boolean {
  return (
    SHELL_SUBCOMMAND_BINARIES.has(binaryBase) ||
    PYTHON_BINARY_PATTERN.test(binaryBase) ||
    JS_RUNTIME_BINARIES.has(binaryBase) ||
    VERSIONED_OTHER_INTERPRETERS.test(binaryBase)
  );
}

function quoteShellWord(token: string): string {
  return token.includes("'")
    ? `"${token.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : `'${token}'`;
}

function isShellSubcommandFlag(token: string): boolean {
  return SHELL_SUBCOMMAND_FLAG.test(token) || WINDOWS_SUBCOMMAND_FLAG.test(token);
}

function trimTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function normalizeScriptDirExpressions(input: string, scriptDir: string): string {
  let result = input;
  for (const pattern of SCRIPT_DIR_PATTERNS) {
    result = result.replace(pattern, scriptDir);
  }
  const sep = scriptDir.includes('\\') && !scriptDir.includes('/') ? '\\' : '/';
  const trimmedDir = trimTrailingChars(scriptDir, '\\/');
  result = result.replace(
    /%~dp0(?!(?:[\\/\s;|&()<>]|$)|["'](?:[\\/\s;|&()<>]|$))/gi,
    `${trimmedDir}${sep}`,
  );
  result = result.replace(/%~dp0/gi, scriptDir);
  return result;
}

function tokenizeShellWords(input: string): TokenizeResult {
  const tokens: ShellWord[] = [];
  let current = '';
  let expandable = '';
  let quote: "'" | '"' | null = null;
  let hasQuotes = false;
  let isAssignment = false;
  let sawUnquotedEquals = false;
  let isCommandPosition = true;
  let precededByPipe = false;
  let nextIsRedirectTarget = false;
  let paramBraceDepth = 0;
  let hasContent = false;

  const resetWord = (): void => {
    current = '';
    expandable = '';
    hasQuotes = false;
    isAssignment = false;
    sawUnquotedEquals = false;
    hasContent = false;
  };

  const flush = (): void => {
    if (hasContent) {
      tokens.push({
        text: current,
        hasQuotes,
        isAssignment,
        expandableText: expandable,
        isCommandPosition: nextIsRedirectTarget ? false : isCommandPosition,
        precededByPipe: nextIsRedirectTarget ? false : precededByPipe,
        isRedirectTarget: nextIsRedirectTarget,
      });
      if (!nextIsRedirectTarget) {
        isCommandPosition = false;
        precededByPipe = false;
      }
      nextIsRedirectTarget = false;
      resetWord();
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        const next = input.charAt(i + 1);
        if (DOUBLE_QUOTED_ESCAPES.has(next)) {
          current += next;
          if (next !== '$') {
            expandable += next;
          }
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
        if (quote === '"') {
          expandable += ch;
        }
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      const next = input.charAt(i + 1);
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && input.charAt(i + 2) === '\n') {
        i += 2;
        continue;
      }
      if (UNQUOTED_ESCAPES.has(next)) {
        current += next;
        if (next !== '$') {
          expandable += next;
        }
        hasContent = true;
        i += 1;
        continue;
      }
    }
    if (ch === '#' && !hasContent && paramBraceDepth === 0) {
      while (i + 1 < input.length && input.charAt(i + 1) !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasQuotes = true;
      hasContent = true;
      continue;
    }
    if (ch === '$' && SPECIAL_SHELL_PARAM_CHAR.test(input.charAt(i + 1))) {
      current += ch + input.charAt(i + 1);
      expandable += ch + input.charAt(i + 1);
      hasContent = true;
      i += 1;
      continue;
    }
    if (ch === '$' && input.charAt(i + 1) === '{') {
      paramBraceDepth += 1;
      current += '${';
      expandable += '${';
      hasContent = true;
      i += 1;
      continue;
    }
    if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth -= 1;
      current += ch;
      expandable += ch;
      hasContent = true;
      continue;
    }
    if (
      paramBraceDepth === 0 &&
      (ch === '<' || ch === '>' || (ch === '&' && input.charAt(i + 1) === '>'))
    ) {
      if (ch !== '&' && !hasQuotes && /^[0-9]+$/.test(current)) {
        resetWord();
      } else {
        flush();
      }
      const start = ch === '&' ? i + 1 : i;
      const tail = REDIRECT_OP_TAIL.exec(input.slice(start))?.[0] ?? '>';
      i = start + tail.length - 1;
      nextIsRedirectTarget = !/&[-0-9]+$/.test(tail);
      continue;
    }
    if (paramBraceDepth === 0 && SHELL_OPERATORS.has(ch)) {
      flush();
      isCommandPosition = true;
      precededByPipe = ch === '|';
      nextIsRedirectTarget = false;
      continue;
    }
    if (paramBraceDepth === 0 && SHELL_BLANK.test(ch)) {
      flush();
      continue;
    }
    if (paramBraceDepth === 0 && ch === '\r' && input.charAt(i + 1) === '\n') {
      flush();
      isCommandPosition = true;
      precededByPipe = false;
      nextIsRedirectTarget = false;
      i += 1;
      continue;
    }
    if (ch === '=' && !sawUnquotedEquals) {
      sawUnquotedEquals = true;
      isAssignment = !hasQuotes && current !== '';
    }
    current += ch;
    expandable += ch;
    hasContent = true;
  }
  flush();
  return { tokens, unterminatedQuote: quote !== null };
}

function unwrapAssignmentOrFlagValue(token: string): string {
  const eqIndex = token.indexOf('=');
  if (eqIndex > 0 && eqIndex < token.length - 1) {
    return token.slice(eqIndex + 1);
  }
  return token;
}

function expandTokenPath(
  rawToken: string,
  baseDir: string,
  homeDir: string,
  projectBaseDir: string = baseDir,
): { resolvedPath: string; explicit: boolean; fromProjectVar?: boolean } | null {
  if (rawToken === '' || URL_PATTERN.test(rawToken)) {
    return null;
  }
  for (const prefix of PROJECT_VAR_PREFIXES) {
    if (rawToken === prefix) {
      return { resolvedPath: path.resolve(projectBaseDir), explicit: true, fromProjectVar: true };
    }
    if (rawToken.startsWith(`${prefix}/`) || rawToken.startsWith(`${prefix}\\`)) {
      return {
        resolvedPath: path.resolve(projectBaseDir, rawToken.slice(prefix.length + 1)),
        explicit: true,
        fromProjectVar: true,
      };
    }
  }
  for (const prefix of HOME_VAR_PREFIXES) {
    if (rawToken.startsWith(`${prefix}/`) || rawToken.startsWith(`${prefix}\\`)) {
      return {
        resolvedPath: path.resolve(homeDir, rawToken.slice(prefix.length + 1)),
        explicit: true,
      };
    }
  }
  if (rawToken.startsWith('~/') || rawToken.startsWith('~\\')) {
    return { resolvedPath: path.resolve(homeDir, rawToken.slice(2)), explicit: true };
  }
  if (
    rawToken.startsWith('./') ||
    rawToken.startsWith('../') ||
    rawToken.startsWith('.\\') ||
    rawToken.startsWith('..\\') ||
    path.isAbsolute(rawToken) ||
    WINDOWS_DRIVE_PATTERN.test(rawToken)
  ) {
    return { resolvedPath: path.resolve(baseDir, rawToken), explicit: true };
  }
  if (rawToken.startsWith('-') || rawToken.startsWith('@')) {
    return null;
  }
  const hasSeparator = rawToken.includes('/') || rawToken.includes('\\');
  const ext = path.extname(rawToken).toLowerCase();
  if (hasSeparator || KNOWN_FILE_EXTENSIONS.has(ext)) {
    return { resolvedPath: path.resolve(baseDir, rawToken), explicit: false };
  }
  return null;
}

function pushUniqueRef(out: PulledInReference[], seen: Set<string>, ref: PulledInReference): void {
  const key =
    ref.unverifiable === true
      ? `unverifiable:${ref.reason ?? 'unknown'}:${ref.rawToken}`
      : `ref:${ref.resolvedPath}:${String(ref.explicit)}:${String(ref.executesCommands)}:${ref.explicitLanguage ?? ''}`;
  if (!seen.has(key)) {
    seen.add(key);
    out.push(ref);
  }
}

function hasUnknownDynamicShellVar(text: string): boolean {
  SHELL_VAR_PATTERN.lastIndex = 0;
  let match = SHELL_VAR_PATTERN.exec(text);
  while (match !== null) {
    const varName = match[1] ?? match[2] ?? '';
    if (varName !== 'CLAUDE_PROJECT_DIR' && varName !== 'HOME' && !SAFE_SHELL_VARS.has(varName)) {
      return true;
    }
    match = SHELL_VAR_PATTERN.exec(text);
  }
  return false;
}

function pushUnverifiable(
  out: PulledInReference[],
  seen: Set<string>,
  baseDir: string,
  rawToken: string,
  reason: string,
): void {
  pushUniqueRef(out, seen, {
    rawToken,
    resolvedPath: path.resolve(baseDir, rawToken),
    executesCommands: true,
    explicit: true,
    unverifiable: true,
    reason,
  });
}

function hasUnquotedSubshellOrBacktick(input: string): boolean {
  let quote: "'" | '"' | null = null;
  let paramBraceDepth = 0;
  let atCommentBoundary = true;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === '`' || (ch === '$' && input.charAt(i + 1) === '(')) {
        return true;
      }
      if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      const next = input.charAt(i + 1);
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && input.charAt(i + 2) === '\n') {
        i += 2;
        continue;
      }
      atCommentBoundary = false;
      i += 1;
      continue;
    }
    if (ch === '#' && atCommentBoundary && paramBraceDepth === 0) {
      while (i + 1 < input.length && input.charAt(i + 1) !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atCommentBoundary = false;
      continue;
    }
    if (ch === '`' || (ch === '$' && input.charAt(i + 1) === '(')) {
      return true;
    }
    if (ch === '$' && SPECIAL_SHELL_PARAM_CHAR.test(input.charAt(i + 1))) {
      atCommentBoundary = false;
      i += 1;
      continue;
    }
    if (ch === '$' && input.charAt(i + 1) === '{') {
      paramBraceDepth += 1;
      atCommentBoundary = false;
      i += 1;
      continue;
    }
    if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth -= 1;
      atCommentBoundary = false;
      continue;
    }
    atCommentBoundary = /[ \t\n;|&()<>]/.test(ch);
  }
  return false;
}

function extractParameterDefaultValues(expandableText: string): string[] {
  const defaults: string[] = [];
  PARAMETER_DEFAULT_PATTERN.lastIndex = 0;
  let match = PARAMETER_DEFAULT_PATTERN.exec(expandableText);
  while (match !== null) {
    const val = match[1]?.trim() ?? '';
    if (val !== '') {
      defaults.push(val);
    }
    match = PARAMETER_DEFAULT_PATTERN.exec(expandableText);
  }
  return defaults;
}

function hasNonRedirectInterpreterOperand(
  tokens: readonly ShellWord[],
  startIdx: number,
  binaryBase: string,
): boolean {
  let prev = '';
  for (let j = startIdx; j < tokens.length; j += 1) {
    const next = tokens[j];
    if (next === undefined || next.isCommandPosition) {
      break;
    }
    if (next.isRedirectTarget) {
      continue;
    }
    if (!next.text.startsWith('-') && !isPotentialFlagValue(binaryBase, prev)) {
      return true;
    }
    prev = next.text;
  }
  return false;
}

function collectCommandReferencesInternal(
  rawCommandText: string,
  primaryBaseDir: string,
  homeDir: string,
  out: PulledInReference[],
  seen: Set<string>,
  fallbackBaseDir: string | undefined,
  recursionDepth: number,
): void {
  const primaryUsesBackslash = primaryBaseDir.includes('\\') && !primaryBaseDir.includes('/');
  const trimmedPrimary = trimTrailingChars(primaryBaseDir, '\\/');
  const restoreScriptDir = (value: string): string =>
    (primaryUsesBackslash
      ? value.replaceAll(`${SCRIPT_DIR_PLACEHOLDER}/`, `${trimmedPrimary}\\`)
      : value
    ).replaceAll(SCRIPT_DIR_PLACEHOLDER, primaryBaseDir);
  if (recursionDepth > 4) {
    pushUnverifiable(
      out,
      seen,
      primaryBaseDir,
      restoreScriptDir(rawCommandText).slice(0, 60),
      'dynamic-command',
    );
    return;
  }
  const normalized = normalizeScriptDirExpressions(rawCommandText, SCRIPT_DIR_PLACEHOLDER);
  if (hasUnquotedSubshellOrBacktick(normalized)) {
    pushUnverifiable(
      out,
      seen,
      primaryBaseDir,
      restoreScriptDir(normalized).slice(0, 60),
      'dynamic-command',
    );
  }
  const { tokens, unterminatedQuote } = tokenizeShellWords(normalized);
  if (unterminatedQuote) {
    pushUnverifiable(
      out,
      seen,
      primaryBaseDir,
      restoreScriptDir(normalized).slice(0, 60),
      'unterminated-quote',
    );
  }

  const projectDir = fallbackBaseDir ?? primaryBaseDir;
  const recordExpandedToken = (token: string, explicitLanguage?: ScriptLanguage): boolean => {
    const expanded = expandTokenPath(token, primaryBaseDir, homeDir, projectDir);
    if (expanded !== null) {
      pushUniqueRef(out, seen, {
        rawToken: token,
        resolvedPath: expanded.resolvedPath,
        executesCommands: true,
        explicit: expanded.explicit,
        ...(fallbackBaseDir !== undefined && expanded.fromProjectVar !== true
          ? { fallbackBaseDir }
          : {}),
        ...(explicitLanguage !== undefined ? { explicitLanguage } : {}),
      });
      return true;
    }
    return false;
  };
  let expectCommand = true;
  let pipePending = false;
  let activeCommandBase: string | null = null;
  let pastInterpreterOptions = false;
  let sawInterpreterScript = false;
  let inWrapper: string | null = null;
  let skipWrapperOptArg = false;
  let skipWrapperPositional = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const word = tokens[i];
    if (word === undefined) {
      continue;
    }
    if (word.isCommandPosition) {
      expectCommand = true;
      pipePending = word.precededByPipe;
      activeCommandBase = null;
      pastInterpreterOptions = false;
      sawInterpreterScript = false;
      inWrapper = null;
      skipWrapperOptArg = false;
      skipWrapperPositional = false;
    }
    const prevText = i > 0 ? (tokens[i - 1]?.text ?? '') : '';
    const wordText = restoreScriptDir(word.text);
    const candidate = unwrapAssignmentOrFlagValue(wordText);
    const lowerCandidate = candidate.toLowerCase();
    const baseLowerNoExt = normalizeExecutableBase(candidate);

    if (word.isRedirectTarget) {
      if (hasUnknownDynamicShellVar(word.expandableText)) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
      } else {
        recordExpandedToken(candidate);
      }
      continue;
    }

    if (UNAMBIGUOUS_ENCODED_FLAG.test(wordText)) {
      pushUnverifiable(out, seen, primaryBaseDir, wordText, 'encoded-command');
      continue;
    }
    if (!expectCommand && activeCommandBase !== null && !pastInterpreterOptions) {
      const argReason = classifyInterpreterArg(activeCommandBase, wordText);
      if (argReason !== null) {
        pushUnverifiable(out, seen, primaryBaseDir, wordText, argReason);
        continue;
      }
      if (isInterpreterScriptOperand(activeCommandBase, wordText, prevText)) {
        pastInterpreterOptions = true;
      }
    }
    if (skipWrapperOptArg) {
      skipWrapperOptArg = false;
      if (hasUnknownDynamicShellVar(word.expandableText)) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
      }
      continue;
    }
    if (expectCommand && word.isAssignment && SHELL_ENV_ASSIGNMENT.test(wordText)) {
      if (hasUnknownDynamicShellVar(word.expandableText)) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
        continue;
      }
      recordExpandedToken(candidate);
      continue;
    }
    if (expectCommand && inWrapper !== null && wordText.startsWith('-')) {
      if (inWrapper === 'env' && ENV_UNVERIFIABLE_FLAG.test(wordText)) {
        pushUnverifiable(out, seen, primaryBaseDir, wordText, 'dynamic-command');
        continue;
      }
      if (WRAPPER_VALUE_FLAGS[inWrapper]?.has(wordText) === true) {
        skipWrapperOptArg = true;
      }
      continue;
    }
    if (expectCommand && skipWrapperPositional && !wordText.startsWith('-')) {
      skipWrapperPositional = false;
      if (hasUnknownDynamicShellVar(word.expandableText)) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
      }
      continue;
    }
    const wasExpectingCommand = expectCommand;
    if (expectCommand) {
      if (KNOWN_DYNAMIC_TOKENS.has(lowerCandidate)) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
        expectCommand = false;
        pipePending = false;
        inWrapper = null;
        activeCommandBase = baseLowerNoExt;
        continue;
      }
      if (OPAQUE_RUNNERS.has(baseLowerNoExt)) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'opaque-runner');
        expectCommand = false;
        pipePending = false;
        inWrapper = null;
        activeCommandBase = baseLowerNoExt;
        continue;
      }
      if (COMMAND_WRAPPERS.has(baseLowerNoExt)) {
        inWrapper = baseLowerNoExt;
        if (baseLowerNoExt === 'timeout') {
          skipWrapperPositional = true;
        }
        continue;
      }
      if (
        pipePending &&
        isPipeSinkInterpreter(baseLowerNoExt) &&
        !hasNonRedirectInterpreterOperand(tokens, i + 1, baseLowerNoExt)
      ) {
        pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
      }
      expectCommand = false;
      pipePending = false;
      inWrapper = null;
      activeCommandBase = baseLowerNoExt;
    }
    if (hasUnknownDynamicShellVar(word.expandableText)) {
      pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
      continue;
    }
    if (wasExpectingCommand && POSITIONAL_VAR_PATTERN.test(word.expandableText)) {
      pushUnverifiable(out, seen, primaryBaseDir, candidate, 'dynamic-command');
    }
    const paramDefaults = extractParameterDefaultValues(word.expandableText);
    for (const defaultVal of paramDefaults) {
      if (wasExpectingCommand) {
        collectCommandReferencesInternal(
          defaultVal,
          primaryBaseDir,
          homeDir,
          out,
          seen,
          fallbackBaseDir,
          recursionDepth + 1,
        );
      } else if (hasUnknownDynamicShellVar(defaultVal)) {
        pushUnverifiable(
          out,
          seen,
          primaryBaseDir,
          restoreScriptDir(defaultVal),
          'dynamic-command',
        );
      } else {
        recordExpandedToken(restoreScriptDir(defaultVal));
      }
    }
    if (
      (activeCommandBase === null ||
        activeCommandBase === normalizeExecutableBase(prevText) ||
        SHELL_SUBCOMMAND_BINARIES.has(activeCommandBase)) &&
      isShellSubcommandFlag(prevText)
    ) {
      collectCommandReferencesInternal(
        word.text,
        primaryBaseDir,
        homeDir,
        out,
        seen,
        fallbackBaseDir,
        recursionDepth + 1,
      );
      if (
        !word.hasQuotes &&
        activeCommandBase !== null &&
        CONCATENATING_SUBCOMMAND_SHELLS.has(activeCommandBase)
      ) {
        expectCommand = true;
        pipePending = false;
        activeCommandBase = null;
        inWrapper = null;
      } else if (
        word.hasQuotes &&
        tokenizeShellWords(word.text).tokens.some((t) =>
          POSITIONAL_VAR_PATTERN.test(t.expandableText),
        )
      ) {
        pushUnverifiable(out, seen, primaryBaseDir, wordText, 'dynamic-command');
        expectCommand = true;
        pipePending = false;
        activeCommandBase = null;
        inWrapper = null;
        const nextWord = tokens[i + 1];
        const afterNext = tokens[i + 2];
        if (
          nextWord !== undefined &&
          afterNext !== undefined &&
          !afterNext.isCommandPosition &&
          SHELL_SUBCOMMAND_PLACEHOLDERS.has(nextWord.text)
        ) {
          i += 1;
        }
      }
      continue;
    }
    if (IGNORED_COMMAND_BINARIES.has(lowerCandidate)) {
      continue;
    }
    if (
      candidate.startsWith('${') &&
      candidate.endsWith('}') &&
      candidate !== '${CLAUDE_PROJECT_DIR}'
    ) {
      continue;
    }

    const cmdLang =
      !wasExpectingCommand &&
      !sawInterpreterScript &&
      activeCommandBase !== null &&
      !wordText.startsWith('-') &&
      !isNonScriptFlagOperand(activeCommandBase, prevText)
        ? interpreterLanguageForBinary(activeCommandBase)
        : null;
    if (
      recordExpandedToken(candidate, cmdLang ?? undefined) &&
      cmdLang !== null &&
      !isPotentialFlagValue(activeCommandBase ?? '', prevText)
    ) {
      sawInterpreterScript = true;
    }
  }
}

export function collectShellCommandRefs(
  commandText: string,
  primaryBaseDir: string,
  homeDir: string,
  fallbackBaseDir?: string,
): PulledInReference[] {
  const out: PulledInReference[] = [];
  const seen = new Set<string>();
  collectCommandReferencesInternal(
    commandText,
    primaryBaseDir,
    homeDir,
    out,
    seen,
    fallbackBaseDir,
    0,
  );
  return out;
}

interface JsonStackFrame {
  readonly value: unknown;
  readonly key: string;
  readonly inMcpServer: boolean;
  readonly inMcpArgs: boolean;
  readonly inEnvMap: boolean;
  readonly mcpCommand: string;
  readonly prevArg: string;
  readonly pastInterpreterOptions: boolean;
  readonly isInterpreterScriptArg: boolean;
}

function handleMcpStringLeaf(
  frame: JsonStackFrame,
  options: ExtractReferencesOptions,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const text = (frame.value as string).trim();
  if (text === '') {
    return;
  }
  const mcpCmdBase = frame.mcpCommand !== '' ? normalizeExecutableBase(frame.mcpCommand) : '';
  if (UNAMBIGUOUS_ENCODED_FLAG.test(text)) {
    pushUnverifiable(out, seen, options.scanDir, text, 'encoded-command');
    return;
  }
  if (frame.inMcpArgs && !frame.pastInterpreterOptions && mcpCmdBase !== '') {
    const argReason = classifyInterpreterArg(mcpCmdBase, text);
    if (argReason !== null) {
      pushUnverifiable(out, seen, options.scanDir, text, argReason);
      return;
    }
  }
  if (
    frame.inMcpArgs &&
    (mcpCmdBase === '' || SHELL_SUBCOMMAND_BINARIES.has(mcpCmdBase)) &&
    isShellSubcommandFlag(frame.prevArg)
  ) {
    collectCommandReferencesInternal(
      text,
      options.scanDir,
      options.homeDir,
      out,
      seen,
      undefined,
      0,
    );
    return;
  }
  const candidate = frame.inMcpArgs ? unwrapAssignmentOrFlagValue(text) : text;
  if (hasUnknownDynamicShellVar(candidate)) {
    pushUnverifiable(out, seen, options.scanDir, candidate, 'dynamic-command');
    return;
  }
  if (IGNORED_COMMAND_BINARIES.has(candidate.toLowerCase())) {
    return;
  }
  const baseNormalized = normalizeExecutableBase(candidate);
  if ((frame.key === 'command' || frame.inMcpArgs) && OPAQUE_RUNNERS.has(baseNormalized)) {
    pushUnverifiable(out, seen, options.scanDir, candidate, 'opaque-runner');
    return;
  }
  const expanded = expandTokenPath(candidate, options.scanDir, options.homeDir);
  if (expanded !== null) {
    const explicitLanguage =
      frame.isInterpreterScriptArg && mcpCmdBase !== ''
        ? interpreterLanguageForBinary(mcpCmdBase)
        : null;
    pushUniqueRef(out, seen, {
      rawToken: candidate,
      resolvedPath: expanded.resolvedPath,
      executesCommands: true,
      explicit: expanded.explicit,
      ...(explicitLanguage !== null ? { explicitLanguage } : {}),
    });
    return;
  }
  if (!frame.inMcpArgs && frame.key !== 'cwd') {
    collectCommandReferencesInternal(
      text,
      options.scanDir,
      options.homeDir,
      out,
      seen,
      undefined,
      0,
    );
  }
}

function extractJsonReferences(
  options: ExtractReferencesOptions,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(options.content.toString('utf-8'));
  } catch {
    return;
  }
  const stack: JsonStackFrame[] = [];
  if (options.isSettingsJson && isRecord(parsed)) {
    const entries = Object.entries(parsed);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const pair = entries[i];
      if (pair !== undefined && !options.isBenignSettingEntry(pair[0], pair[1])) {
        stack.push({
          value: pair[1],
          key: pair[0],
          inMcpServer: pair[0] === 'mcpServers',
          inMcpArgs: false,
          inEnvMap: pair[0] === 'env',
          mcpCommand: '',
          prevArg: '',
          pastInterpreterOptions: false,
          isInterpreterScriptArg: false,
        });
      }
    }
  } else {
    stack.push({
      value: parsed,
      key: '',
      inMcpServer: false,
      inMcpArgs: false,
      inEnvMap: false,
      mcpCommand: '',
      prevArg: '',
      pastInterpreterOptions: false,
      isInterpreterScriptArg: false,
    });
  }

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) {
      break;
    }
    if (typeof frame.value === 'string') {
      if (
        frame.inEnvMap &&
        frame.value.trim() !== '' &&
        DANGEROUS_ENV_KEYS.has(frame.key.toLowerCase())
      ) {
        pushUnverifiable(out, seen, options.scanDir, frame.key, 'dangerous-env');
      }
      if (
        frame.inMcpServer &&
        (frame.key === 'command' || frame.key === 'cwd' || frame.inMcpArgs)
      ) {
        handleMcpStringLeaf(frame, options, out, seen);
      } else {
        collectCommandReferencesInternal(
          frame.value,
          options.scanDir,
          options.homeDir,
          out,
          seen,
          undefined,
          0,
        );
      }
      continue;
    }
    if (Array.isArray(frame.value)) {
      const isArgs = frame.inMcpServer && frame.key === 'args';
      const mcpBase = normalizeExecutableBase(frame.mcpCommand);
      const pastFlags: boolean[] = [];
      const scriptArgFlags: boolean[] = [];
      let pastOptions = false;
      let pastScriptArg = false;
      for (let i = 0; i < frame.value.length; i += 1) {
        pastFlags.push(pastOptions);
        let isScriptArg = false;
        if (isArgs && typeof frame.value[i] === 'string') {
          const item = (frame.value[i] as string).trim();
          const prev =
            i > 0 && typeof frame.value[i - 1] === 'string'
              ? (frame.value[i - 1] as string).trim()
              : '';
          if (
            !pastScriptArg &&
            !pastOptions &&
            !item.startsWith('-') &&
            !isNonScriptFlagOperand(mcpBase, prev) &&
            expandTokenPath(unwrapAssignmentOrFlagValue(item), options.scanDir, options.homeDir) !==
              null
          ) {
            isScriptArg = true;
            if (!isPotentialFlagValue(mcpBase, prev)) {
              pastScriptArg = true;
            }
          }
          if (isInterpreterScriptOperand(mcpBase, item, prev)) {
            pastOptions = true;
          }
        }
        scriptArgFlags.push(isScriptArg);
      }
      for (let i = frame.value.length - 1; i >= 0; i -= 1) {
        const prev =
          i > 0 && typeof frame.value[i - 1] === 'string' ? (frame.value[i - 1] as string) : '';
        stack.push({
          value: frame.value[i],
          key: frame.key,
          inMcpServer: frame.inMcpServer,
          inMcpArgs: isArgs,
          inEnvMap: frame.inEnvMap,
          mcpCommand: frame.mcpCommand,
          prevArg: prev,
          pastInterpreterOptions: pastFlags[i] ?? false,
          isInterpreterScriptArg: scriptArgFlags[i] ?? false,
        });
      }
      continue;
    }
    if (isRecord(frame.value)) {
      const nextMcpCommand =
        frame.inMcpServer && typeof frame.value['command'] === 'string'
          ? frame.value['command'].trim()
          : frame.mcpCommand;
      if (
        frame.inMcpServer &&
        typeof frame.value['command'] === 'string' &&
        Array.isArray(frame.value['args']) &&
        SHELL_SUBCOMMAND_BINARIES.has(normalizeExecutableBase(nextMcpCommand)) &&
        frame.value['args'].some(
          (entry) => typeof entry === 'string' && isShellSubcommandFlag(entry.trim()),
        )
      ) {
        const stringArgs = frame.value['args'].filter(
          (entry): entry is string => typeof entry === 'string',
        );
        const synthesized = [nextMcpCommand, ...stringArgs].map(quoteShellWord).join(' ');
        collectCommandReferencesInternal(
          synthesized,
          options.scanDir,
          options.homeDir,
          out,
          seen,
          undefined,
          0,
        );
      }
      const entries = Object.entries(frame.value);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const pair = entries[i];
        if (pair !== undefined) {
          stack.push({
            value: pair[1],
            key: pair[0],
            inMcpServer: frame.inMcpServer || pair[0] === 'mcpServers',
            inMcpArgs: false,
            inEnvMap: frame.inEnvMap || pair[0] === 'env',
            mcpCommand: nextMcpCommand,
            prevArg: '',
            pastInterpreterOptions: false,
            isInterpreterScriptArg: false,
          });
        }
      }
    }
  }
}

interface YamlFrontmatterInfo {
  readonly hasExecutableHooks: boolean;
  readonly commandValues: string[];
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isEmptyYamlValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '{}' || trimmed === '[]' || trimmed === 'null' || trimmed === '~';
}

function parseYamlFlowSequence(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    const value = current.trim();
    if (value !== '') {
      items.push(value);
    }
    current = '';
  };

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner.charAt(i);
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        current += ch + inner.charAt(i + 1);
        i += 1;
        continue;
      }
      if (quote === "'" && ch === "'" && inner.charAt(i + 1) === "'") {
        current += "''";
        i += 1;
        continue;
      }
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      flush();
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    return null;
  }
  flush();
  return items;
}

const SCALAR_CONTINUATION_YAML_KEYS = new Set(['command', 'args', 'script', 'cwd']);

function hasUnquotedYamlKey(line: string): boolean {
  const trimmed = line.trim();
  const candidate = trimmed.startsWith('- ') ? trimmed.slice(2).trim() : trimmed;
  if (
    candidate === '' ||
    candidate.startsWith('[') ||
    candidate.startsWith(']') ||
    candidate.startsWith('"') ||
    candidate.startsWith("'") ||
    URL_PATTERN.test(candidate) ||
    WINDOWS_DRIVE_PATTERN.test(candidate)
  ) {
    return false;
  }
  const colonIdx = candidate.indexOf(':');
  return (
    colonIdx > 0 &&
    (colonIdx === candidate.length - 1 || /\s/.test(candidate.charAt(colonIdx + 1))) &&
    /^[A-Za-z0-9_.-]+$/.test(candidate.slice(0, colonIdx).trim())
  );
}

function hasOddTrailingBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text.charAt(i) === '\\'; i -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

function advanceYamlFlowState(
  state: { flowQuote: "'" | '"' | null; flowDepth: number },
  chunk: string,
): string {
  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk.charAt(i);
    if (state.flowQuote !== null) {
      if (state.flowQuote === '"' && ch === '\\' && i + 1 < chunk.length) {
        i += 1;
        continue;
      }
      if (state.flowQuote === "'" && ch === "'" && chunk.charAt(i + 1) === "'") {
        i += 1;
        continue;
      }
      if (ch === state.flowQuote) {
        state.flowQuote = null;
      }
      continue;
    }
    if (ch === '#' && i > 0 && /\s/.test(chunk.charAt(i - 1))) {
      return chunk.slice(0, i).trimEnd();
    }
    if (ch === '"' || ch === "'") {
      state.flowQuote = ch;
    } else if (ch === '[') {
      state.flowDepth += 1;
    } else if (ch === ']') {
      state.flowDepth = Math.max(0, state.flowDepth - 1);
    }
  }
  return chunk;
}

function extractYamlFrontmatterInfo(yamlText: string): YamlFrontmatterInfo {
  let hasExecutableHooks = false;
  const commandValues: string[] = [];
  let activeTopKey = '';
  const blockState = {
    inExecBlock: false,
    blockIndent: -1,
    argsListIndent: -1,
    flowKey: '',
    flowIndent: -1,
    flowBuffer: '',
    flowQuote: null as "'" | '"' | null,
    flowDepth: 0,
    scalarKey: '',
    scalarIndent: -1,
    scalarParts: [] as string[],
  };
  let lastCommandScalar = '';
  let pendingArgsItems: string[] = [];

  const formatYamlArg = (item: string): string =>
    unquoteYamlScalar(item) !== item || !/\s/.test(item) ? item : JSON.stringify(item);

  const emitFlowItems = (key: string, items: string[]): void => {
    const formattedArgs = items.map(formatYamlArg).join(' ');
    commandValues.push(formattedArgs);
    if (key === 'args' && lastCommandScalar !== '' && formattedArgs !== '') {
      commandValues.push(`${lastCommandScalar} ${formattedArgs}`);
    }
  };

  const flushArgsList = (): void => {
    if (blockState.argsListIndent >= 0 && lastCommandScalar !== '' && pendingArgsItems.length > 0) {
      commandValues.push(`${lastCommandScalar} ${pendingArgsItems.join(' ')}`);
    }
    blockState.argsListIndent = -1;
    pendingArgsItems = [];
  };

  const flushPendingScalar = (): void => {
    if (blockState.scalarIndent >= 0 && blockState.scalarParts.length > 0) {
      const joined = blockState.scalarParts.join(' ');
      const scalar = unquoteYamlScalar(joined);
      if (blockState.scalarKey === 'command') {
        lastCommandScalar = scalar;
      } else if (blockState.scalarKey === 'args' && lastCommandScalar !== '') {
        commandValues.push(`${lastCommandScalar} ${formatYamlArg(joined)}`);
      }
      commandValues.push(scalar);
    }
    blockState.scalarKey = '';
    blockState.scalarIndent = -1;
    blockState.scalarParts = [];
  };

  const handleExecKey = (
    key: string,
    rest: string,
  ): 'exec' | 'args-or-scalar' | 'scalar' | 'flow' | 'none' => {
    if (!EXECUTABLE_YAML_KEYS.has(key) || rest === '' || isEmptyYamlValue(rest)) {
      if (rest === '' && SCALAR_CONTINUATION_YAML_KEYS.has(key)) {
        if (key === 'command') {
          lastCommandScalar = '';
        }
        return key === 'args' ? 'args-or-scalar' : 'scalar';
      }
      if (key === 'command') {
        lastCommandScalar = '';
      }
      return 'none';
    }
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      if (key === 'command') {
        lastCommandScalar = '';
      }
      return 'exec';
    }
    if (rest.startsWith('[')) {
      return 'flow';
    }
    const scalar = unquoteYamlScalar(rest);
    if (key === 'command') {
      lastCommandScalar = scalar;
    } else if (key === 'args' && lastCommandScalar !== '') {
      commandValues.push(`${lastCommandScalar} ${formatYamlArg(rest)}`);
    }
    commandValues.push(scalar);
    return 'none';
  };

  const resetFlowState = (): void => {
    blockState.flowKey = '';
    blockState.flowIndent = -1;
    blockState.flowBuffer = '';
    blockState.flowQuote = null;
    blockState.flowDepth = 0;
  };

  const tryFinishFlow = (): void => {
    if (blockState.flowQuote === null && blockState.flowDepth === 0) {
      const items = parseYamlFlowSequence(blockState.flowBuffer);
      if (items !== null) {
        emitFlowItems(blockState.flowKey, items);
      } else {
        commandValues.push(unquoteYamlScalar(blockState.flowBuffer));
      }
      resetFlowState();
    }
  };

  const applyBlockMode = (
    mode: 'exec' | 'args-or-scalar' | 'scalar' | 'flow' | 'none',
    key: string,
    rest: string,
    currentIndent: number,
  ): void => {
    if (mode === 'exec') {
      blockState.inExecBlock = true;
      blockState.blockIndent = currentIndent;
    } else if (mode === 'args-or-scalar') {
      blockState.argsListIndent = currentIndent;
      pendingArgsItems = [];
      blockState.scalarKey = key;
      blockState.scalarIndent = currentIndent;
      blockState.scalarParts = [];
    } else if (mode === 'scalar') {
      blockState.scalarKey = key;
      blockState.scalarIndent = currentIndent;
      blockState.scalarParts = [];
    } else if (mode === 'flow') {
      blockState.flowKey = key;
      blockState.flowIndent = currentIndent;
      blockState.flowQuote = null;
      blockState.flowDepth = 0;
      blockState.flowBuffer = advanceYamlFlowState(blockState, rest);
      tryFinishFlow();
    }
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || (blockState.flowQuote === null && trimmed.startsWith('#'))) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (blockState.inExecBlock) {
      if (indent > blockState.blockIndent) {
        commandValues.push(trimmed);
        continue;
      }
      blockState.inExecBlock = false;
      blockState.blockIndent = -1;
    }
    if (blockState.flowKey !== '') {
      if (
        blockState.flowQuote === null &&
        indent <= blockState.flowIndent &&
        !trimmed.startsWith(']') &&
        hasUnquotedYamlKey(trimmed)
      ) {
        commandValues.push(unquoteYamlScalar(blockState.flowBuffer));
        resetFlowState();
      } else {
        const foldEscapedBreak =
          blockState.flowQuote === '"' && hasOddTrailingBackslashes(blockState.flowBuffer);
        const stripped = advanceYamlFlowState(blockState, trimmed);
        if (foldEscapedBreak) {
          blockState.flowBuffer = `${blockState.flowBuffer.slice(0, -1)}${stripped}`;
        } else if (stripped !== '') {
          blockState.flowBuffer = `${blockState.flowBuffer} ${stripped}`;
        }
        tryFinishFlow();
        continue;
      }
    }
    if (blockState.scalarIndent >= 0) {
      if (
        indent > blockState.scalarIndent &&
        !trimmed.startsWith('- ') &&
        !hasUnquotedYamlKey(trimmed)
      ) {
        blockState.scalarParts.push(trimmed);
        continue;
      }
      flushPendingScalar();
    }
    if (blockState.argsListIndent >= 0 && indent <= blockState.argsListIndent) {
      flushArgsList();
    }

    if (indent === 0) {
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx > 0) {
        const key = unquoteYamlScalar(rawLine.slice(0, colonIdx)).toLowerCase();
        const rest = rawLine.slice(colonIdx + 1).trim();
        activeTopKey = key;
        if (key !== 'command' && key !== 'args') {
          lastCommandScalar = '';
        }
        if ((key === 'hooks' || key === 'mcpservers') && !isEmptyYamlValue(rest)) {
          hasExecutableHooks = true;
        }
        applyBlockMode(handleExecKey(key, rest), key, rest, indent);
      }
      continue;
    }

    if (!EXECUTABLE_YAML_KEYS.has(activeTopKey)) {
      continue;
    }
    const listItem = trimmed.startsWith('- ') ? trimmed.slice(2).trim() : trimmed;
    const colonIdx = listItem.indexOf(':');
    if (colonIdx > 0) {
      flushArgsList();
      const nestedKey = unquoteYamlScalar(listItem.slice(0, colonIdx)).toLowerCase();
      const rest = listItem.slice(colonIdx + 1).trim();
      applyBlockMode(handleExecKey(nestedKey, rest), nestedKey, rest, indent);
    } else if (trimmed.startsWith('- ')) {
      if (blockState.argsListIndent >= 0) {
        pendingArgsItems.push(formatYamlArg(listItem));
      }
      commandValues.push(unquoteYamlScalar(listItem));
    }
  }
  if (blockState.flowKey !== '') {
    commandValues.push(unquoteYamlScalar(blockState.flowBuffer));
  }
  flushPendingScalar();
  flushArgsList();

  return { hasExecutableHooks, commandValues };
}

export function hasExecutableFrontmatter(content: Buffer): boolean {
  const match = FRONTMATTER_PATTERN.exec(content.toString('utf-8'));
  if (match === null) {
    return false;
  }
  return extractYamlFrontmatterInfo(match[1] ?? '').hasExecutableHooks;
}

function extractMarkdownReferences(
  options: ExtractReferencesOptions,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const rawText = options.content.toString('utf-8');
  const ext = path.extname(options.sourceFilePath).toLowerCase();
  const isYamlFile = ext === '.yaml' || ext === '.yml';

  if (isYamlFile) {
    const info = extractYamlFrontmatterInfo(rawText);
    for (const cmd of info.commandValues) {
      collectCommandReferencesInternal(
        cmd,
        options.scanDir,
        options.homeDir,
        out,
        seen,
        undefined,
        0,
      );
    }
  } else {
    const fmMatch = FRONTMATTER_PATTERN.exec(rawText);
    if (fmMatch !== null) {
      const info = extractYamlFrontmatterInfo(fmMatch[1] ?? '');
      for (const cmd of info.commandValues) {
        collectCommandReferencesInternal(
          cmd,
          options.scanDir,
          options.homeDir,
          out,
          seen,
          undefined,
          0,
        );
      }
    }
  }

  if (options.allowShellBangBlocks) {
    SHELL_BANG_BLOCK_PATTERN.lastIndex = 0;
    let bangMatch = SHELL_BANG_BLOCK_PATTERN.exec(rawText);
    while (bangMatch !== null) {
      collectCommandReferencesInternal(
        bangMatch[1] ?? '',
        options.scanDir,
        options.homeDir,
        out,
        seen,
        undefined,
        0,
      );
      bangMatch = SHELL_BANG_BLOCK_PATTERN.exec(rawText);
    }
  }

  const sanitizedText = rawText
    .replace(FENCED_CODE_PATTERN, '\n')
    .replace(INLINE_CODE_PATTERN, ' ');
  const sourceDir = path.dirname(options.sourceFilePath);

  MARKDOWN_AT_IMPORT_PATTERN.lastIndex = 0;
  let importMatch = MARKDOWN_AT_IMPORT_PATTERN.exec(sanitizedText);
  while (importMatch !== null) {
    const rawTarget = trimTrailingChars(importMatch[1] ?? '', '.,;:!?');
    if (rawTarget.length > 0 && !URL_PATTERN.test(rawTarget)) {
      const explicit =
        rawTarget.startsWith('./') ||
        rawTarget.startsWith('../') ||
        rawTarget.startsWith('~/') ||
        path.isAbsolute(rawTarget);
      const resolvedPath = rawTarget.startsWith('~/')
        ? path.resolve(options.homeDir, rawTarget.slice(2))
        : path.resolve(sourceDir, rawTarget);
      pushUniqueRef(out, seen, {
        rawToken: rawTarget,
        resolvedPath,
        executesCommands: isExecutableScriptPath(rawTarget),
        explicit,
      });
    }
    importMatch = MARKDOWN_AT_IMPORT_PATTERN.exec(sanitizedText);
  }

  PROJECT_PATH_PATTERN.lastIndex = 0;
  let projectMatch = PROJECT_PATH_PATTERN.exec(sanitizedText);
  while (projectMatch !== null) {
    const fullMatch = trimTrailingChars(projectMatch[0], '.,;:!?*');
    const rawRel = trimTrailingChars(projectMatch[1] ?? '', '.,;:!?*');
    if (rawRel.length > 0 && !/[*?{}<>]/.test(rawRel)) {
      const resolvedPath = path.resolve(options.scanDir, rawRel);
      const executesCommands = isExecutableScriptPath(rawRel);
      pushUniqueRef(out, seen, {
        rawToken: fullMatch,
        resolvedPath,
        executesCommands,
        explicit: executesCommands,
      });
    }
    projectMatch = PROJECT_PATH_PATTERN.exec(sanitizedText);
  }
}

export function extractPulledInReferences(options: ExtractReferencesOptions): PulledInReference[] {
  const out: PulledInReference[] = [];
  const seen = new Set<string>();
  if (options.isJsonConfig) {
    extractJsonReferences(options, out, seen);
    return out;
  }
  extractMarkdownReferences(options, out, seen);
  return out;
}
