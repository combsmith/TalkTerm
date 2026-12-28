import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  isExecutableScriptPath,
  normalizeScriptDirExpressions,
  SCRIPT_DIR_PLACEHOLDER,
  SPECIAL_SHELL_PARAM_CHAR,
  type PulledInReference,
  type ScriptLanguage,
} from './workspace-config-references';

export type ShellCommandRefCollector = (
  commandText: string,
  primaryBaseDir: string,
  homeDir: string,
  fallbackBaseDir?: string,
) => PulledInReference[];

export interface AnalyzeScriptOptions {
  readonly sourceFilePath: string;
  readonly formatFilePath?: string;
  readonly content: Buffer;
  readonly scanDir: string;
  readonly homeDir: string;
  readonly collectShellCommandRefs: ShellCommandRefCollector;
  readonly explicitLanguage?: ScriptLanguage;
}

const NON_SCRIPT_DATA_EXTENSIONS = new Set([
  '.json',
  '.md',
  '.mdc',
  '.yaml',
  '.yml',
  '.toml',
  '.env',
]);
const JS_TS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const SHELL_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1']);
const JS_PROBE_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.json',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
  '/index.jsx',
  '/index.ts',
  '/index.mts',
  '/index.cts',
  '/index.tsx',
];
const PY_PROBE_EXTENSIONS = ['.py', '/__init__.py'];

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((mod) => (mod.startsWith('node:') ? [mod, mod.slice(5)] : [mod])),
);

const PYTHON_STDLIB_MODULES = new Set([
  'abc',
  'argparse',
  'ast',
  'asyncio',
  'base64',
  'collections',
  'contextlib',
  'copy',
  'csv',
  'dataclasses',
  'datetime',
  'enum',
  'errno',
  'functools',
  'glob',
  'hashlib',
  'hmac',
  'io',
  'itertools',
  'json',
  'logging',
  'math',
  'os',
  'pathlib',
  're',
  'shlex',
  'shutil',
  'signal',
  'socket',
  'sqlite3',
  'stat',
  'string',
  'subprocess',
  'sys',
  'tempfile',
  'textwrap',
  'threading',
  'time',
  'traceback',
  'typing',
  'unittest',
  'urllib',
  'uuid',
]);

const STATIC_SHELL_ASSIGNMENT =
  /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"$`\\]*"|[^\s;|&()$]+)\s*$/;
const JS_STATIC_MODULE_PATTERNS = [
  /\bimport\s*(['"])([^'"\r\n]+)\1/g,
  /(?<!\.)\bfrom\s*(['"])([^'"\r\n]+)\1/g,
  /\b(?:require(?:\.resolve)?|import)\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g,
];
const JS_DYNAMIC_EXEC_PATTERN = /\b(?:eval|Function)\s*\(|\bvm\.runIn[A-Za-z]+\s*\(/;
const JS_CHILD_PROCESS_CALL_PATTERN =
  /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)\s*\(/g;
const JS_DYNAMIC_IMPORT_PATTERN = /\b(?:require(?:\.resolve)?|import)\s*\(\s*(?![\s'"])/;
const JS_PARTIAL_LITERAL_IMPORT_PATTERN =
  /\b(?:require(?:\.resolve)?|import)\s*\(\s*(['"])(?:(?!\1)[^\\\r\n]|\\.)*\1\s*(?![\s)])/;
const JS_PATH_CALL_PATTERN = /\bpath\.(join|resolve)\s*\(/g;
/** A module string continued over a line break (`'./wor\\<newline>ker.js'`). */
const JS_CONTINUED_MODULE_STRING_PATTERN =
  /(?:\bfrom|\bimport|\brequire(?:\.resolve)?)\s*(?:\(\s*)?(['"])(?:(?!\1)[^\\\r\n]|\\[^\r\n])*\\[\r\n]/;
/** Non-empty: an empty value would let the text after `$VAR` start a new word or comment. */
const SAFE_STATIC_SHELL_VALUE = /^[A-Za-z0-9_./~+:@%,=-]+$/;
/** Anything after which a later line may run conditionally, in a function, or not at all. */
const SHELL_CONDITIONAL_CONTEXT =
  /(?:^|[\s;&|!`])(?:if|while|until|for|select|case|function)(?!\w)|(?<!\$)[({]|<<|(?:(?:&&|\|)\s*$)/;
const JS_NEW_URL_PATTERN = /\bnew\s+URL\s*\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const PY_DYNAMIC_PATTERN = /\b(?:eval|exec|__import__|importlib\.import_module)\s*\(/;
const PY_MODULE_CHARS_PATTERN = /^[A-Za-z0-9_.]+$/;
const PY_IMPORT_LIST_CHARS_PATTERN = /^[A-Za-z0-9_.,\s]+$/;
const PY_PATHLIB_PATTERN = /Path\s*\(\s*__file__\s*\)\.parent\s*\/\s*(['"])([^'"]+)\1/g;
const PY_OS_PATH_PATTERN =
  /os\.path\.join\s*\(\s*os\.path\.dirname\s*\(\s*__file__\s*\)\s*,\s*(['"])([^'"]+)\1/g;
const PY_SUBPROCESS_FNS = new Set([
  'run',
  'Popen',
  'call',
  'check_call',
  'check_output',
  'getoutput',
  'getstatusoutput',
]);
const PY_OS_EXEC_FNS = new Set([
  'system',
  'popen',
  'execl',
  'execle',
  'execlp',
  'execlpe',
  'execv',
  'execve',
  'execvp',
  'execvpe',
  'spawnl',
  'spawnle',
  'spawnlp',
  'spawnlpe',
  'spawnv',
  'spawnve',
  'spawnvp',
  'spawnvpe',
  'posix_spawn',
  'posix_spawnp',
]);
const PY_UNSAFE_SUBPROCESS_KW = new Set(['cwd', 'executable', 'env', 'preexec_fn']);
const PY_KW_ARG_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)([\s\S]*)$/;
const PY_CALL_PATTERN = /\b(?:([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

function hasShebang(content: Buffer): boolean {
  return content.length >= 2 && content[0] === 0x23 && content[1] === 0x21;
}

export function isAnalyzableScript(
  filePath: string,
  content: Buffer,
  pulledInAsExecutable: boolean,
): boolean {
  if (isExecutableScriptPath(filePath) || hasShebang(content)) {
    return true;
  }
  const ext = path.extname(filePath).toLowerCase();
  return pulledInAsExecutable && !NON_SCRIPT_DATA_EXTENSIONS.has(ext);
}

function detectLanguage(filePath: string, text: string): 'js' | 'python' | 'shell' | 'unknown' {
  const ext = path.extname(filePath).toLowerCase();
  if (JS_TS_EXTENSIONS.has(ext)) {
    return 'js';
  }
  if (ext === '.py') {
    return 'python';
  }
  if (text.startsWith('#!')) {
    const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
    if (/\b(?:node|nodejs|tsx|ts-node|bun|deno)\b/i.test(firstLine)) {
      return 'js';
    }
    if (/\bpython[0-9.]*\b/i.test(firstLine)) {
      return 'python';
    }
    if (/\b(?:sh|bash|zsh|dash|ksh|ash|csh|tcsh|fish|pwsh|powershell)\b/i.test(firstLine)) {
      return 'shell';
    }
    return 'unknown';
  }
  return SHELL_EXTENSIONS.has(ext) || ext === '' ? 'shell' : 'unknown';
}

const JS_STRING_OR_COMMENT_PATTERN =
  /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;

function stripJsComments(source: string): string {
  return source.replace(
    JS_STRING_OR_COMMENT_PATTERN,
    (_m: string, literal: string | undefined): string => literal ?? ' ',
  );
}

const HASH_COMMENT_OR_STRING_PATTERN = /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|#[^\r\n]*/g;

function stripHashComments(line: string): string {
  return line.replace(
    HASH_COMMENT_OR_STRING_PATTERN,
    (_m: string, literal: string | undefined): string => literal ?? '',
  );
}

function splitLogicalShellLines(text: string): string[] {
  const lines: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let paramBraceDepth = 0;
  let atCommentBoundary = true;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      const next = text.charAt(i + 1);
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && text.charAt(i + 2) === '\n') {
        i += 2;
        continue;
      }
      current += ch + next;
      atCommentBoundary = false;
      i += 1;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atCommentBoundary = false;
      current += ch;
      continue;
    }
    if (ch === '$' && SPECIAL_SHELL_PARAM_CHAR.test(text.charAt(i + 1))) {
      atCommentBoundary = false;
      current += ch + text.charAt(i + 1);
      i += 1;
      continue;
    }
    if (ch === '$' && text.charAt(i + 1) === '{') {
      paramBraceDepth += 1;
      atCommentBoundary = false;
      current += '${';
      i += 1;
      continue;
    }
    if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth -= 1;
      atCommentBoundary = false;
      current += ch;
      continue;
    }
    if (ch === '#' && atCommentBoundary && paramBraceDepth === 0) {
      while (i + 1 < text.length && text.charAt(i + 1) !== '\n') {
        i += 1;
      }
      continue;
    }
    if (paramBraceDepth === 0 && ch === '\r' && text.charAt(i + 1) === '\n') {
      i += 1;
      lines.push(current);
      current = '';
      atCommentBoundary = true;
      continue;
    }
    if (paramBraceDepth === 0 && ch === '\n') {
      lines.push(current);
      current = '';
      atCommentBoundary = true;
      continue;
    }
    atCommentBoundary = /[ \t\n;|&()]/.test(ch);
    current += ch;
  }
  lines.push(current);
  return lines;
}

function pushUnique(out: PulledInReference[], seen: Set<string>, ref: PulledInReference): void {
  const key =
    ref.unverifiable === true
      ? `unverifiable:${ref.reason ?? 'unknown'}:${ref.rawToken}`
      : `ref:${ref.resolvedPath}:${String(ref.explicit)}:${ref.explicitLanguage ?? ''}`;
  if (!seen.has(key)) {
    seen.add(key);
    out.push(ref);
  }
}

function pushUnverifiable(
  out: PulledInReference[],
  seen: Set<string>,
  sourceFilePath: string,
  rawToken: string,
  reason: string,
): void {
  pushUnique(out, seen, {
    rawToken,
    resolvedPath: sourceFilePath,
    executesCommands: true,
    explicit: true,
    unverifiable: true,
    reason,
  });
}

function substituteStaticVars(line: string, vars: ReadonlyMap<string, string>): string {
  return line.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, a, b) => {
    const key = typeof a === 'string' ? a : typeof b === 'string' ? b : '';
    return vars.get(key) ?? m;
  });
}

/**
 * True when the script names `varName` (outside `$VAR` / `${VAR}` reads) only in one assignment.
 * Reassignment, `read`, `for`, `local`, `printf -v` and `${VAR:=x}` all name it again.
 */
function isNamedOnlyByItsAssignment(lines: readonly string[], varName: string): boolean {
  const bareExport = new RegExp(`^\\s*(?:export|readonly)\\s+${varName}\\s*$`);
  const naming = new RegExp(
    `(?<![$\\w{\\r])${varName}(?!\\w)|\\$\\{${varName}:?=|(?<!\\$)\\{${varName}(?!\\w)`,
    'g',
  );
  let count = 0;
  for (const line of lines) {
    if (!bareExport.test(line)) {
      count += line.match(naming)?.length ?? 0;
    }
  }
  return count === 1;
}

function analyzeShellScript(
  options: AnalyzeScriptOptions,
  text: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const scriptDir = path.dirname(options.sourceFilePath);
  const scriptDirPosix = scriptDir.replace(/\\/g, '/');
  const staticVars = new Map<string, string>();
  const logicalLines = splitLogicalShellLines(text);
  let mayBeConditional = false;

  for (const rawLine of logicalLines) {
    const line = normalizeScriptDirExpressions(rawLine, SCRIPT_DIR_PLACEHOLDER).trim();
    if (line === '') {
      continue;
    }
    const assignMatch = STATIC_SHELL_ASSIGNMENT.exec(line);
    if (assignMatch !== null) {
      const varName = assignMatch[1] ?? '';
      const rawVal = assignMatch[2] ?? '';
      const unquoted =
        rawVal.length >= 2 &&
        ((rawVal.startsWith("'") && rawVal.endsWith("'")) ||
          (rawVal.startsWith('"') && rawVal.endsWith('"')))
          ? rawVal.slice(1, -1)
          : rawVal;
      // An unsubstituted `$VAR` stays dynamic, so anything but one safe literal fails closed.
      if (
        !mayBeConditional &&
        SAFE_STATIC_SHELL_VALUE.test(unquoted) &&
        isNamedOnlyByItsAssignment(logicalLines, varName)
      ) {
        staticVars.set(varName, unquoted.replaceAll(SCRIPT_DIR_PLACEHOLDER, scriptDirPosix));
      }
      continue;
    }
    mayBeConditional ||= SHELL_CONDITIONAL_CONTEXT.test(line);
    const substituted = substituteStaticVars(line, staticVars).replaceAll(
      scriptDirPosix,
      SCRIPT_DIR_PLACEHOLDER,
    );
    for (const ref of options.collectShellCommandRefs(
      substituted,
      scriptDir,
      options.homeDir,
      options.scanDir,
    )) {
      pushUnique(out, seen, ref);
    }
  }
}

interface ScanBudget {
  remaining: number;
}

const SAFE_JS_ESCAPES = new Set(["'", '"', '\\', '/']);

function extractBalancedArgs(
  source: string,
  openParenIdx: number,
  budget?: ScanBudget,
  requireFullSpan = false,
): string[] | null {
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;
  let start = openParenIdx + 1;
  const args: string[] = [];

  for (let i = openParenIdx; i < source.length; i += 1) {
    if (budget !== undefined) {
      budget.remaining -= 1;
      if (budget.remaining < 0) {
        return null;
      }
    }
    const ch = source.charAt(i);
    if (quote !== null) {
      if (ch === '\\' && i + 1 < source.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        if (requireFullSpan && i !== source.length - 1) {
          return null;
        }
        const last = source.slice(start, i).trim();
        if (last !== '' || args.length > 0) {
          args.push(last);
        }
        return args;
      }
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}

function parseQuotedJsString(expr: string): string | null {
  const trimmed = expr.trim();
  if (trimmed.length < 2) {
    return null;
  }
  const quote = trimmed.charAt(0);
  if ((quote !== "'" && quote !== '"') || !trimmed.endsWith(quote)) {
    return null;
  }
  let inner = '';
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed.charAt(i);
    if (ch === '\\') {
      if (i + 1 >= trimmed.length - 1) {
        return null;
      }
      const next = trimmed.charAt(i + 1);
      if (!SAFE_JS_ESCAPES.has(next)) {
        return null;
      }
      inner += next;
      i += 1;
      continue;
    }
    if (ch === quote) {
      return null;
    }
    inner += ch;
  }
  return inner;
}

function parseJsStringArray(expr: string): string[] | null {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return null;
  }
  const parts = extractBalancedArgs(trimmed, 0, undefined, true);
  if (parts === null) {
    return null;
  }
  const result: string[] = [];
  for (const part of parts) {
    const parsed = parseQuotedJsString(part);
    if (parsed === null) {
      return null;
    }
    result.push(parsed);
  }
  return result;
}

function quoteShellToken(token: string): string {
  return token.includes("'")
    ? `"${token.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : `'${token}'`;
}

function isSafeJsProcessOptions(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.startsWith('{') &&
    trimmed.endsWith('}') &&
    extractBalancedArgs(trimmed, 0, undefined, true) !== null &&
    !/\b(?:cwd|shell|env|execPath|execArgv|argv0|uid|gid)\b|\.\.\.|\[|\\/.test(trimmed)
  );
}

function inspectJsChildProcessCalls(
  options: AnalyzeScriptOptions,
  stripped: string,
  scriptDir: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const budget: ScanBudget = { remaining: Math.max(stripped.length * 2, 4096) };
  JS_CHILD_PROCESS_CALL_PATTERN.lastIndex = 0;
  let match = JS_CHILD_PROCESS_CALL_PATTERN.exec(stripped);
  while (match !== null) {
    const fnName = match[1] ?? '';
    const openParenIdx = stripped.indexOf('(', match.index);
    const args = extractBalancedArgs(stripped, openParenIdx, budget);
    const rawArg0 = args?.[0];
    const literalArg0 = rawArg0 !== undefined ? parseQuotedJsString(rawArg0) : null;
    if (args === null || literalArg0 === null) {
      pushUnverifiable(
        out,
        seen,
        options.sourceFilePath,
        path.basename(options.sourceFilePath),
        'dynamic-load',
      );
      if (budget.remaining < 0) {
        break;
      }
      match = JS_CHILD_PROCESS_CALL_PATTERN.exec(stripped);
      continue;
    }
    if (fnName === 'fork') {
      const forkOpts = parseJsStringArray(args[1] ?? '') !== null ? args.slice(2) : args.slice(1);
      if (args.length >= 2 && !forkOpts.every(isSafeJsProcessOptions)) {
        pushUnverifiable(
          out,
          seen,
          options.sourceFilePath,
          path.basename(options.sourceFilePath),
          'dynamic-load',
        );
      }
      if (
        literalArg0.startsWith('./') ||
        literalArg0.startsWith('../') ||
        path.isAbsolute(literalArg0)
      ) {
        pushJsModuleRef(options.sourceFilePath, scriptDir, literalArg0, out, seen);
      } else {
        pushUnverifiable(out, seen, options.sourceFilePath, literalArg0, 'dynamic-load');
      }
    } else if (fnName === 'exec' || fnName === 'execSync') {
      if (args.length >= 2 && !args.slice(1).every(isSafeJsProcessOptions)) {
        pushUnverifiable(
          out,
          seen,
          options.sourceFilePath,
          path.basename(options.sourceFilePath),
          'dynamic-load',
        );
      }
      for (const ref of options.collectShellCommandRefs(
        literalArg0,
        scriptDir,
        options.homeDir,
        options.scanDir,
      )) {
        pushUnique(out, seen, ref);
      }
    } else {
      let cmdArgs: string[] = [];
      let unverifiable = false;
      if (args.length >= 2) {
        const arg1 = args[1] ?? '';
        const parsedArray = parseJsStringArray(arg1);
        if (parsedArray !== null) {
          cmdArgs = parsedArray;
          if (!args.slice(2).every(isSafeJsProcessOptions)) {
            unverifiable = true;
          }
        } else if (args.length === 2 && isSafeJsProcessOptions(arg1)) {
          cmdArgs = [];
        } else {
          unverifiable = true;
        }
      }
      if (unverifiable) {
        pushUnverifiable(
          out,
          seen,
          options.sourceFilePath,
          path.basename(options.sourceFilePath),
          'dynamic-load',
        );
      }
      const synthesized = [literalArg0, ...cmdArgs].map(quoteShellToken).join(' ');
      for (const ref of options.collectShellCommandRefs(
        synthesized,
        scriptDir,
        options.homeDir,
        options.scanDir,
      )) {
        pushUnique(out, seen, ref);
      }
    }
    match = JS_CHILD_PROCESS_CALL_PATTERN.exec(stripped);
  }
}

function inspectJsPathCalls(
  options: AnalyzeScriptOptions,
  stripped: string,
  scriptDir: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const budget: ScanBudget = { remaining: Math.max(stripped.length * 2, 4096) };
  JS_PATH_CALL_PATTERN.lastIndex = 0;
  let match = JS_PATH_CALL_PATTERN.exec(stripped);
  while (match !== null) {
    const method = match[1] ?? '';
    const openParenIdx = stripped.indexOf('(', match.index);
    const args = extractBalancedArgs(stripped, openParenIdx, budget);
    if (args === null) {
      pushUnverifiable(
        out,
        seen,
        options.sourceFilePath,
        path.basename(options.sourceFilePath),
        'dynamic-load',
      );
      if (budget.remaining < 0) {
        break;
      }
      match = JS_PATH_CALL_PATTERN.exec(stripped);
      continue;
    }
    if (args.length >= 1) {
      const first = (args[0] ?? '').trim();
      if (first === '__dirname' || first === 'import.meta.dirname') {
        const segments: string[] = [];
        let dynamic = false;
        for (const rawSeg of args.slice(1)) {
          const parsed = parseQuotedJsString(rawSeg);
          if (parsed === null) {
            dynamic = true;
            break;
          }
          segments.push(parsed);
        }
        if (dynamic) {
          pushUnverifiable(
            out,
            seen,
            options.sourceFilePath,
            path.basename(options.sourceFilePath),
            'dynamic-load',
          );
        } else if (segments.some((s) => s !== '')) {
          pushUnique(out, seen, {
            rawToken: segments.join('/'),
            resolvedPath:
              method === 'join'
                ? path.join(scriptDir, ...segments)
                : path.resolve(scriptDir, ...segments),
            executesCommands: true,
            explicit: true,
          });
        }
      } else if (args.some((a) => /\b__dirname\b|\bimport\.meta\.dirname\b/.test(a))) {
        pushUnverifiable(
          out,
          seen,
          options.sourceFilePath,
          path.basename(options.sourceFilePath),
          'dynamic-load',
        );
      }
    }
    match = JS_PATH_CALL_PATTERN.exec(stripped);
  }
}

/** Node picks a directory's entry from its manifest, so a manifest makes the target unverifiable. */
function pushJsModuleRef(
  sourceFilePath: string,
  scriptDir: string,
  spec: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const resolvedPath = path.resolve(scriptDir, spec);
  if (fs.existsSync(path.join(resolvedPath, 'package.json'))) {
    pushUnverifiable(out, seen, sourceFilePath, spec, 'dynamic-load');
  }
  pushUnique(out, seen, {
    rawToken: spec,
    resolvedPath,
    executesCommands: true,
    explicit: true,
    probeExtensions: JS_PROBE_EXTENSIONS,
  });
}

function analyzeJsScript(
  options: AnalyzeScriptOptions,
  text: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const scriptDir = path.dirname(options.sourceFilePath);
  const stripped = stripJsComments(text);

  if (
    JS_DYNAMIC_EXEC_PATTERN.test(stripped) ||
    JS_DYNAMIC_IMPORT_PATTERN.test(stripped) ||
    JS_PARTIAL_LITERAL_IMPORT_PATTERN.test(stripped) ||
    JS_CONTINUED_MODULE_STRING_PATTERN.test(stripped)
  ) {
    pushUnverifiable(
      out,
      seen,
      options.sourceFilePath,
      path.basename(options.sourceFilePath),
      'dynamic-load',
    );
  }
  inspectJsChildProcessCalls(options, stripped, scriptDir, out, seen);

  for (const pattern of JS_STATIC_MODULE_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(stripped);
    while (match !== null) {
      const spec = match[2] ?? '';
      if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
        match = pattern.exec(stripped);
        continue;
      }
      if (spec.includes('\\')) {
        pushUnverifiable(out, seen, options.sourceFilePath, spec, 'dynamic-load');
        match = pattern.exec(stripped);
        continue;
      }
      if (spec.startsWith('./') || spec.startsWith('../') || path.isAbsolute(spec)) {
        pushJsModuleRef(options.sourceFilePath, scriptDir, spec, out, seen);
      } else if (spec !== '') {
        pushUnverifiable(out, seen, options.sourceFilePath, spec, 'external-package');
      }
      match = pattern.exec(stripped);
    }
  }

  inspectJsPathCalls(options, stripped, scriptDir, out, seen);

  JS_NEW_URL_PATTERN.lastIndex = 0;
  let urlMatch = JS_NEW_URL_PATTERN.exec(stripped);
  while (urlMatch !== null) {
    const target = urlMatch[2] ?? '';
    if (target !== '') {
      pushUnique(out, seen, {
        rawToken: target,
        resolvedPath: path.resolve(scriptDir, target),
        executesCommands: true,
        explicit: true,
      });
    }
    urlMatch = JS_NEW_URL_PATTERN.exec(stripped);
  }
}

function findExistingPythonFile(modulePath: string): string | null {
  const fileCandidate = `${modulePath}.py`;
  if (fs.existsSync(fileCandidate)) {
    return fileCandidate;
  }
  const pkgCandidate = path.join(modulePath, '__init__.py');
  if (fs.existsSync(pkgCandidate)) {
    return pkgCandidate;
  }
  return null;
}

function resolveLocalPythonChain(
  baseDir: string,
  segments: readonly string[],
  importedNames: readonly string[],
): string[] {
  const found: string[] = [];
  for (let i = 1; i <= segments.length; i += 1) {
    const prefixFile = findExistingPythonFile(path.join(baseDir, ...segments.slice(0, i)));
    if (prefixFile !== null) {
      found.push(prefixFile);
    }
  }
  for (const name of importedNames) {
    const memberFile = findExistingPythonFile(path.join(baseDir, ...segments, name));
    if (memberFile !== null) {
      found.push(memberFile);
    }
  }
  return found;
}

function findLocalPythonBase(rootMod: string, scriptDir: string, scanDir: string): string | null {
  for (const base of [scriptDir, scanDir]) {
    if (findExistingPythonFile(path.join(base, rootMod)) !== null) {
      return base;
    }
  }
  return null;
}

function stripPythonAsAlias(clause: string): string {
  const tokens = clause.trim().split(/\s+/);
  const asIndex = tokens.indexOf('as');
  return (asIndex >= 0 ? tokens.slice(0, asIndex) : tokens).join('');
}

function parsePythonFromImport(
  line: string,
): { readonly dots: string; readonly mod: string; readonly imported: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('from ') && !trimmed.startsWith('from\t')) {
    return null;
  }
  const afterFrom = trimmed.slice(4).trimStart();
  const wsIdx = afterFrom.search(/\s/);
  if (wsIdx <= 0) {
    return null;
  }
  const spec = afterFrom.slice(0, wsIdx);
  const afterSpec = afterFrom.slice(wsIdx).trimStart();
  if (!afterSpec.startsWith('import ') && !afterSpec.startsWith('import\t')) {
    return null;
  }
  const imported = afterSpec.slice(6).trim();
  if (!PY_IMPORT_LIST_CHARS_PATTERN.test(imported.replaceAll('*', ' x '))) {
    return null;
  }
  let dotCount = 0;
  while (dotCount < spec.length && spec.charAt(dotCount) === '.') {
    dotCount += 1;
  }
  const dots = spec.slice(0, dotCount);
  const mod = spec.slice(dotCount);
  if (mod !== '' && !PY_MODULE_CHARS_PATTERN.test(mod)) {
    return null;
  }
  return { dots, mod, imported };
}

function parsePythonPlainImport(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('import ') && !trimmed.startsWith('import\t')) {
    return null;
  }
  const rest = trimmed.slice(6).trim();
  if (rest === '' || !PY_IMPORT_LIST_CHARS_PATTERN.test(rest)) {
    return null;
  }
  return rest;
}

function recordPythonChainRefs(
  baseDir: string,
  rawToken: string,
  segments: readonly string[],
  importedNames: readonly string[],
  probeMissingFullTarget: boolean,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  for (const filePath of resolveLocalPythonChain(baseDir, segments, importedNames)) {
    pushUnique(out, seen, {
      rawToken,
      resolvedPath: filePath,
      executesCommands: true,
      explicit: true,
    });
  }
  if (probeMissingFullTarget) {
    const fullTarget = path.join(baseDir, ...segments);
    if (findExistingPythonFile(fullTarget) === null) {
      pushUnique(out, seen, {
        rawToken,
        resolvedPath: fullTarget,
        executesCommands: true,
        explicit: true,
        probeExtensions: PY_PROBE_EXTENSIONS,
      });
    }
  }
}

function recordNonRelativePythonImport(
  mod: string,
  importedNames: readonly string[],
  scriptDir: string,
  options: AnalyzeScriptOptions,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const segments = mod.split('.').filter((s) => s !== '');
  const rootMod = segments[0] ?? '';
  if (rootMod === '') {
    return;
  }
  const localBase = findLocalPythonBase(rootMod, scriptDir, options.scanDir);
  if (localBase !== null) {
    recordPythonChainRefs(localBase, mod, segments, importedNames, segments.length > 1, out, seen);
  } else if (!PYTHON_STDLIB_MODULES.has(rootMod)) {
    pushUnverifiable(out, seen, options.sourceFilePath, mod, 'external-package');
  }
}

function parsePyStringSequence(expr: string): string[] | null {
  const trimmed = expr.trim();
  const isBracket = trimmed.startsWith('[') && trimmed.endsWith(']');
  const isParen = trimmed.startsWith('(') && trimmed.endsWith(')');
  if (!isBracket && !isParen) {
    return null;
  }
  const parts = extractBalancedArgs(trimmed, 0, undefined, true);
  if (parts === null) {
    return null;
  }
  const nonTrailing =
    parts.length > 0 && parts[parts.length - 1] === '' ? parts.slice(0, -1) : parts;
  if (nonTrailing.length === 0) {
    return null;
  }
  const result: string[] = [];
  for (const part of nonTrailing) {
    const parsed = parseQuotedJsString(part);
    if (parsed === null) {
      return null;
    }
    result.push(parsed);
  }
  return result;
}

function parsePyStringExpr(expr: string, budget?: ScanBudget): string | null {
  let current = expr.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    const parts = extractBalancedArgs(current, 0, budget, true);
    if (parts === null || parts.length !== 1) {
      return null;
    }
    current = (parts[0] ?? '').trim();
  }
  return parseQuotedJsString(current);
}

function readPythonAlias(tokens: readonly string[], fallback: string): string {
  const asIdx = tokens.indexOf('as');
  return asIdx >= 0 && tokens[asIdx + 1] !== undefined ? (tokens[asIdx + 1] ?? fallback) : fallback;
}

function trackPythonAlias(rawClause: string, targetModule: string, aliases: Set<string>): void {
  const tokens = rawClause.trim().split(/\s+/);
  if (tokens[0] === targetModule) {
    aliases.add(readPythonAlias(tokens, targetModule));
  }
}

function recordPythonFromFns(
  imported: string,
  knownFns: ReadonlySet<string>,
  targetFns: Map<string, string>,
): void {
  const parts = imported.split(',').map((p) => p.trim());
  if (parts.includes('*')) {
    for (const fn of knownFns) {
      targetFns.set(fn, fn);
    }
    return;
  }
  for (const part of parts) {
    const tokens = part.split(/\s+/);
    const orig = tokens[0] ?? '';
    if (knownFns.has(orig)) {
      targetFns.set(readPythonAlias(tokens, orig), orig);
    }
  }
}

function inspectPythonProcessCalls(
  options: AnalyzeScriptOptions,
  cleaned: string,
  scriptDir: string,
  subprocessAliases: ReadonlySet<string>,
  subprocessFns: ReadonlyMap<string, string>,
  osAliases: ReadonlySet<string>,
  osFns: ReadonlyMap<string, string>,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const markDynamic = (): void => {
    pushUnverifiable(
      out,
      seen,
      options.sourceFilePath,
      path.basename(options.sourceFilePath),
      'dynamic-load',
    );
  };
  const collectCmd = (cmdText: string): void => {
    for (const ref of options.collectShellCommandRefs(
      cmdText,
      scriptDir,
      options.homeDir,
      options.scanDir,
    )) {
      pushUnique(out, seen, ref);
    }
  };
  const budget: ScanBudget = { remaining: Math.max(cleaned.length * 2, 4096) };
  PY_CALL_PATTERN.lastIndex = 0;
  let match = PY_CALL_PATTERN.exec(cleaned);
  while (match !== null) {
    const receiver = match[1];
    const name = match[2] ?? '';
    let category: 'subprocess' | 'os' | null = null;
    let canonicalFn = name;
    if (receiver !== undefined) {
      if (subprocessAliases.has(receiver) && PY_SUBPROCESS_FNS.has(name)) {
        category = 'subprocess';
      } else if (osAliases.has(receiver) && PY_OS_EXEC_FNS.has(name)) {
        category = 'os';
      }
    } else if (subprocessFns.has(name)) {
      category = 'subprocess';
      canonicalFn = subprocessFns.get(name) ?? name;
    } else if (osFns.has(name)) {
      category = 'os';
      canonicalFn = osFns.get(name) ?? name;
    }
    if (category === null) {
      match = PY_CALL_PATTERN.exec(cleaned);
      continue;
    }
    const openParenIdx = cleaned.indexOf('(', match.index);
    const rawArgs = extractBalancedArgs(cleaned, openParenIdx, budget);
    if (rawArgs === null) {
      markDynamic();
      if (budget.remaining < 0) {
        break;
      }
      match = PY_CALL_PATTERN.exec(cleaned);
      continue;
    }
    const args =
      rawArgs.length > 0 && rawArgs[rawArgs.length - 1] === '' ? rawArgs.slice(0, -1) : rawArgs;
    const positional: string[] = [];
    const keywords = new Map<string, string>();
    let hasStar = false;
    for (const rawArg of args) {
      const trimmedArg = rawArg.trim();
      if (trimmedArg.startsWith('*')) {
        hasStar = true;
        continue;
      }
      const kwMatch = PY_KW_ARG_PATTERN.exec(trimmedArg);
      if (kwMatch !== null) {
        keywords.set(kwMatch[1] ?? '', (kwMatch[2] ?? '').trim());
      } else {
        positional.push(trimmedArg);
      }
    }
    if (hasStar) {
      markDynamic();
      match = PY_CALL_PATTERN.exec(cleaned);
      continue;
    }
    if (category === 'subprocess') {
      let unsafeKw = false;
      for (const [k, v] of keywords.entries()) {
        if (PY_UNSAFE_SUBPROCESS_KW.has(k) || (k === 'shell' && v !== 'True' && v !== 'False')) {
          unsafeKw = true;
        }
      }
      if (unsafeKw || positional.length > 1 || (positional.length > 0 && keywords.has('args'))) {
        markDynamic();
      }
      const isShellTrue = keywords.get('shell') === 'True';
      const isShellLike =
        isShellTrue || canonicalFn === 'getoutput' || canonicalFn === 'getstatusoutput';
      const cmdExpr = positional[0] ?? keywords.get('args');
      const cmdStr = cmdExpr !== undefined ? parsePyStringExpr(cmdExpr, budget) : null;
      if (budget.remaining < 0) {
        markDynamic();
        break;
      }
      if (cmdStr !== null) {
        collectCmd(isShellLike ? cmdStr : quoteShellToken(cmdStr));
      } else if (
        cmdExpr !== undefined &&
        canonicalFn !== 'getoutput' &&
        canonicalFn !== 'getstatusoutput'
      ) {
        const seq = parsePyStringSequence(cmdExpr);
        if (seq !== null) {
          if (isShellTrue) {
            if (seq.length > 1) {
              markDynamic();
            }
            collectCmd(seq[0] ?? '');
          } else {
            collectCmd(seq.map(quoteShellToken).join(' '));
          }
        } else {
          markDynamic();
        }
      } else {
        markDynamic();
      }
    } else if (canonicalFn === 'system' || canonicalFn === 'popen') {
      const cmdExpr = positional[0] ?? keywords.get('command') ?? keywords.get('cmd');
      const cmdStr = cmdExpr !== undefined ? parsePyStringExpr(cmdExpr, budget) : null;
      if (budget.remaining < 0) {
        markDynamic();
        break;
      }
      if (cmdStr !== null) {
        collectCmd(cmdStr);
      } else {
        markDynamic();
      }
    } else {
      const passesEnv = canonicalFn.endsWith('e') || canonicalFn.startsWith('posix_spawn');
      if (passesEnv || keywords.size > 0) {
        markDynamic();
      }
      const cmdOffset = canonicalFn.startsWith('spawn') ? 1 : 0;
      const progExpr = positional[cmdOffset];
      const prog = progExpr !== undefined ? parseQuotedJsString(progExpr) : null;
      if (prog === null) {
        markDynamic();
      } else if (canonicalFn.includes('v') || canonicalFn.startsWith('posix_spawn')) {
        const argvExpr = positional[cmdOffset + 1];
        const argv = argvExpr !== undefined ? parsePyStringSequence(argvExpr) : null;
        if (argv === null) {
          markDynamic();
        } else {
          collectCmd([prog, ...argv.slice(1)].map(quoteShellToken).join(' '));
        }
      } else {
        const variadicRaw = passesEnv
          ? positional.slice(cmdOffset + 1, -1)
          : positional.slice(cmdOffset + 1);
        const parsedVar: string[] = [];
        let ok = variadicRaw.length > 0;
        for (const item of variadicRaw) {
          const s = parseQuotedJsString(item);
          if (s === null) {
            ok = false;
            break;
          }
          parsedVar.push(s);
        }
        if (!ok) {
          markDynamic();
        } else {
          collectCmd([prog, ...parsedVar.slice(1)].map(quoteShellToken).join(' '));
        }
      }
    }
    match = PY_CALL_PATTERN.exec(cleaned);
  }
}

/**
 * Split Python source into simple statements, honouring strings, comments, brackets, `\\`
 * continuations, `;` and one-line suites (`if x: import y`). Returns null if a string never closes.
 */
function splitPythonStatements(text: string): string[] | null {
  const statements: string[] = [];
  let current = '';
  let depth = 0;
  let quote = '';
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '\\') {
      const width = text.startsWith('\r\n', i + 1) ? 3 : 2;
      current += quote === '' ? ' ' : '';
      i += width;
      continue;
    }
    if (quote !== '') {
      if (text.startsWith(quote, i)) {
        i += quote.length;
        quote = '';
        current += "''";
      } else if (quote.length === 1 && ch === '\n') {
        return null;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      continue;
    }
    if (ch === '#') {
      const eol = text.indexOf('\n', i);
      i = eol === -1 ? text.length : eol;
      continue;
    }
    if ('([{'.includes(ch)) {
      depth += 1;
    } else if (')]}'.includes(ch)) {
      depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && (ch === '\n' || ch === ';' || ch === ':')) {
      statements.push(current);
      current = '';
    } else {
      current += /\s/.test(ch) ? ' ' : ch;
    }
    i += 1;
  }
  statements.push(current);
  return quote === '' ? statements : null;
}

const PY_IMPORT_STATEMENT_PATTERN = /^(?:import|from)(?![A-Za-z0-9_])/;

function analyzePythonScript(
  options: AnalyzeScriptOptions,
  text: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const scriptDir = path.dirname(options.sourceFilePath);
  const cleanedLines = text.split(/\r?\n/).map((line) => stripHashComments(line));
  const cleaned = cleanedLines.join('\n');
  const subprocessAliases = new Set<string>(['subprocess']);
  const osAliases = new Set<string>(['os']);
  const subprocessFns = new Map<string, string>();
  const osFns = new Map<string, string>();

  if (PY_DYNAMIC_PATTERN.test(cleaned)) {
    pushUnverifiable(
      out,
      seen,
      options.sourceFilePath,
      path.basename(options.sourceFilePath),
      'dynamic-load',
    );
  }

  const markUnparsedImport = (token: string): void => {
    pushUnverifiable(out, seen, options.sourceFilePath, token, 'dynamic-load');
  };
  const statements = splitPythonStatements(text);
  if (statements === null) {
    markUnparsedImport(path.basename(options.sourceFilePath));
  }

  for (const rawStatement of statements ?? cleanedLines) {
    const statement = rawStatement.trim();
    if (!PY_IMPORT_STATEMENT_PATTERN.test(statement)) {
      continue;
    }
    const line = statement.replace(/[()]/g, ' ');
    const fromMatch = parsePythonFromImport(line);
    if (fromMatch !== null) {
      const { dots, mod, imported } = fromMatch;
      if (dots.length === 0 && mod === 'subprocess') {
        recordPythonFromFns(imported, PY_SUBPROCESS_FNS, subprocessFns);
      } else if (dots.length === 0 && mod === 'os') {
        recordPythonFromFns(imported, PY_OS_EXEC_FNS, osFns);
      }
      const importedNames = imported
        .split(',')
        .map((part) => stripPythonAsAlias(part))
        .filter((name) => name !== '' && name !== '*');
      if (dots.length > 0) {
        const upDirs = dots.length > 1 ? '../'.repeat(dots.length - 1) : './';
        const baseDir = path.resolve(scriptDir, upDirs);
        const initFile = path.join(baseDir, '__init__.py');
        if (fs.existsSync(initFile)) {
          pushUnique(out, seen, {
            rawToken: `${dots}${mod}`,
            resolvedPath: initFile,
            executesCommands: true,
            explicit: true,
          });
        }
        const segments = mod !== '' ? mod.split('.').filter((s) => s !== '') : [];
        if (segments.length > 0) {
          recordPythonChainRefs(baseDir, `${dots}${mod}`, segments, importedNames, true, out, seen);
        } else {
          for (const targetMod of importedNames) {
            const memberTarget = path.resolve(baseDir, targetMod);
            const existing = findExistingPythonFile(memberTarget);
            pushUnique(out, seen, {
              rawToken: `${dots}${targetMod}`,
              resolvedPath: existing ?? memberTarget,
              executesCommands: true,
              explicit: true,
              ...(existing === null ? { probeExtensions: PY_PROBE_EXTENSIONS } : {}),
            });
          }
        }
      } else {
        recordNonRelativePythonImport(mod, importedNames, scriptDir, options, out, seen);
      }
      continue;
    }

    const importList = parsePythonPlainImport(line);
    if (importList !== null) {
      for (const rawPart of importList.split(',')) {
        trackPythonAlias(rawPart, 'subprocess', subprocessAliases);
        trackPythonAlias(rawPart, 'os', osAliases);
        recordNonRelativePythonImport(
          stripPythonAsAlias(rawPart),
          [],
          scriptDir,
          options,
          out,
          seen,
        );
      }
    } else {
      markUnparsedImport(statement);
    }
  }

  inspectPythonProcessCalls(
    options,
    cleaned,
    scriptDir,
    subprocessAliases,
    subprocessFns,
    osAliases,
    osFns,
    out,
    seen,
  );

  for (const pattern of [PY_PATHLIB_PATTERN, PY_OS_PATH_PATTERN]) {
    pattern.lastIndex = 0;
    let match = pattern.exec(cleaned);
    while (match !== null) {
      const target = match[2] ?? '';
      if (target !== '') {
        pushUnique(out, seen, {
          rawToken: target,
          resolvedPath: path.resolve(scriptDir, target),
          executesCommands: true,
          explicit: true,
        });
      }
      match = pattern.exec(cleaned);
    }
  }
}

export function extractScriptLoadedReferences(options: AnalyzeScriptOptions): PulledInReference[] {
  const out: PulledInReference[] = [];
  const seen = new Set<string>();
  if (options.content.includes(0)) {
    pushUnverifiable(
      out,
      seen,
      options.sourceFilePath,
      path.basename(options.sourceFilePath),
      'binary-executable',
    );
    return out;
  }
  const text = options.content.toString('utf-8');
  const language =
    options.explicitLanguage ??
    detectLanguage(options.formatFilePath ?? options.sourceFilePath, text);
  if (language === 'js') {
    analyzeJsScript(options, text, out, seen);
  } else if (language === 'python') {
    analyzePythonScript(options, text, out, seen);
  } else if (language === 'shell') {
    analyzeShellScript(options, text, out, seen);
  } else {
    pushUnverifiable(
      out,
      seen,
      options.sourceFilePath,
      path.basename(options.sourceFilePath),
      'unsupported-script',
    );
  }
  return out;
}
