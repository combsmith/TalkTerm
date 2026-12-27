import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  isExecutableScriptPath,
  normalizeScriptDirExpressions,
  SCRIPT_DIR_PLACEHOLDER,
  type PulledInReference,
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
const JS_TS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts']);
const JS_PROBE_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.json',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
  '/index.ts',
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
const JS_PATH_JOIN_PATTERN =
  /\bpath\.(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname)\s*,\s*(['"])([^'"]+)\1/g;
const JS_NEW_URL_PATTERN = /\bnew\s+URL\s*\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const PY_DYNAMIC_PATTERN = /\b(?:eval|exec|__import__|importlib\.import_module)\s*\(/;
const PY_MODULE_CHARS_PATTERN = /^[A-Za-z0-9_.]+$/;
const PY_IMPORT_LIST_CHARS_PATTERN = /^[A-Za-z0-9_.,\s]+$/;
const PY_PATHLIB_PATTERN = /Path\s*\(\s*__file__\s*\)\.parent\s*\/\s*(['"])([^'"]+)\1/g;
const PY_OS_PATH_PATTERN =
  /os\.path\.join\s*\(\s*os\.path\.dirname\s*\(\s*__file__\s*\)\s*,\s*(['"])([^'"]+)\1/g;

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

function detectLanguage(filePath: string, text: string): 'js' | 'python' | 'shell' {
  const ext = path.extname(filePath).toLowerCase();
  if (JS_TS_EXTENSIONS.has(ext)) {
    return 'js';
  }
  if (ext === '.py') {
    return 'python';
  }
  if (text.startsWith('#!')) {
    const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
    if (/\b(?:node|tsx|ts-node|bun|deno)\b/i.test(firstLine)) {
      return 'js';
    }
    if (/\bpython(?:3)?\b/i.test(firstLine)) {
      return 'python';
    }
  }
  return 'shell';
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

const SHELL_TOKEN_OR_COMMENT_PATTERN =
  /("(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S])|(?:^|[\s;|&()])#[^\r\n]*/g;

function stripShellComments(line: string): string {
  return line.replace(
    SHELL_TOKEN_OR_COMMENT_PATTERN,
    (match: string, token: string | undefined): string => {
      if (token !== undefined) {
        return token;
      }
      const first = match.charAt(0);
      return first === '#' ? '' : first;
    },
  );
}

function pushUnique(out: PulledInReference[], seen: Set<string>, ref: PulledInReference): void {
  const key =
    ref.unverifiable === true
      ? `unverifiable:${ref.reason ?? 'unknown'}:${ref.rawToken}`
      : `ref:${ref.resolvedPath}:${String(ref.explicit)}`;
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

function analyzeShellScript(
  options: AnalyzeScriptOptions,
  text: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const scriptDir = path.dirname(options.sourceFilePath);
  const scriptDirPosix = scriptDir.replace(/\\/g, '/');
  const staticVars = new Map<string, string>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = normalizeScriptDirExpressions(
      stripShellComments(rawLine),
      SCRIPT_DIR_PLACEHOLDER,
    ).trim();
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
      staticVars.set(varName, unquoted.replaceAll(SCRIPT_DIR_PLACEHOLDER, scriptDirPosix));
      continue;
    }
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
  const parts = extractBalancedArgs(trimmed, 0);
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
      if (
        args.length >= 2 &&
        (/\bcwd\b/.test(args.slice(1).join(',')) ||
          (parseJsStringArray(args[1] ?? '') === null && !(args[1] ?? '').trim().startsWith('{')))
      ) {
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
        pushUnique(out, seen, {
          rawToken: literalArg0,
          resolvedPath: path.resolve(scriptDir, literalArg0),
          executesCommands: true,
          explicit: true,
          probeExtensions: JS_PROBE_EXTENSIONS,
        });
      } else {
        pushUnverifiable(out, seen, options.sourceFilePath, literalArg0, 'dynamic-load');
      }
    } else if (fnName === 'exec' || fnName === 'execSync') {
      if (
        args.length >= 2 &&
        (!(args[1] ?? '').trim().startsWith('{') || /\bcwd\b/.test(args.slice(1).join(',')))
      ) {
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
        } else if (args.length === 2 && arg1.trim().startsWith('{') && !/\bcwd\b/.test(arg1)) {
          cmdArgs = [];
        } else {
          unverifiable = true;
        }
      }
      if (
        args.length >= 3 &&
        (!(args[2] ?? '').trim().startsWith('{') || /\bcwd\b/.test(args.slice(2).join(',')))
      ) {
        unverifiable = true;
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

function analyzeJsScript(
  options: AnalyzeScriptOptions,
  text: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const scriptDir = path.dirname(options.sourceFilePath);
  const stripped = stripJsComments(text);

  if (JS_DYNAMIC_EXEC_PATTERN.test(stripped) || JS_DYNAMIC_IMPORT_PATTERN.test(stripped)) {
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
      if (spec.startsWith('./') || spec.startsWith('../') || path.isAbsolute(spec)) {
        pushUnique(out, seen, {
          rawToken: spec,
          resolvedPath: path.resolve(scriptDir, spec),
          executesCommands: true,
          explicit: true,
          probeExtensions: JS_PROBE_EXTENSIONS,
        });
      } else if (spec !== '') {
        pushUnverifiable(out, seen, options.sourceFilePath, spec, 'external-package');
      }
      match = pattern.exec(stripped);
    }
  }

  for (const pattern of [JS_PATH_JOIN_PATTERN, JS_NEW_URL_PATTERN]) {
    pattern.lastIndex = 0;
    let match = pattern.exec(stripped);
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
      match = pattern.exec(stripped);
    }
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
  if (imported === '') {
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

function analyzePythonScript(
  options: AnalyzeScriptOptions,
  text: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const scriptDir = path.dirname(options.sourceFilePath);
  const cleanedLines = text.split(/\r?\n/).map((line) => stripHashComments(line));
  const cleaned = cleanedLines.join('\n');

  if (PY_DYNAMIC_PATTERN.test(cleaned)) {
    pushUnverifiable(
      out,
      seen,
      options.sourceFilePath,
      path.basename(options.sourceFilePath),
      'dynamic-load',
    );
  }

  for (const line of cleanedLines) {
    const fromMatch = parsePythonFromImport(line);
    if (fromMatch !== null) {
      const { dots, mod, imported } = fromMatch;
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
        recordNonRelativePythonImport(
          stripPythonAsAlias(rawPart),
          [],
          scriptDir,
          options,
          out,
          seen,
        );
      }
    }
  }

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
  const language = detectLanguage(options.formatFilePath ?? options.sourceFilePath, text);
  if (language === 'js') {
    analyzeJsScript(options, text, out, seen);
  } else if (language === 'python') {
    analyzePythonScript(options, text, out, seen);
  } else {
    analyzeShellScript(options, text, out, seen);
  }
  return out;
}
