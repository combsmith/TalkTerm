import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { isExecutableScriptPath, type PulledInReference } from './workspace-config-references';

export type ShellCommandRefCollector = (
  commandText: string,
  primaryBaseDir: string,
  homeDir: string,
  fallbackBaseDir?: string,
) => PulledInReference[];

export interface AnalyzeScriptOptions {
  readonly sourceFilePath: string;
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
const JS_DYNAMIC_EXEC_PATTERN =
  /\b(?:eval|Function)\s*\(|\bvm\.runIn[A-Za-z]+\s*\(|\b(?:exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)\s*\(\s*(?![\s'"])/;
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
  const staticVars = new Map<string, string>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripHashComments(rawLine).trim();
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
      staticVars.set(varName, unquoted);
      continue;
    }
    const substituted = substituteStaticVars(line, staticVars);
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

function findLocalPythonModule(rootMod: string, scriptDir: string, scanDir: string): string | null {
  for (const base of [scriptDir, scanDir]) {
    const fileCandidate = path.join(base, `${rootMod}.py`);
    if (fs.existsSync(fileCandidate)) {
      return fileCandidate;
    }
    const pkgCandidate = path.join(base, rootMod, '__init__.py');
    if (fs.existsSync(pkgCandidate)) {
      return pkgCandidate;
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
      if (dots.length > 0) {
        const upDirs = dots.length > 1 ? '../'.repeat(dots.length - 1) : './';
        const targetMod =
          mod !== '' ? mod.replace(/\./g, '/') : stripPythonAsAlias(imported.split(',')[0] ?? '');
        if (targetMod !== '' && targetMod !== '*') {
          pushUnique(out, seen, {
            rawToken: `${dots}${mod}`,
            resolvedPath: path.resolve(scriptDir, upDirs, targetMod),
            executesCommands: true,
            explicit: true,
            probeExtensions: PY_PROBE_EXTENSIONS,
          });
        }
      } else {
        const rootMod = mod.split('.')[0] ?? '';
        const local = findLocalPythonModule(rootMod, scriptDir, options.scanDir);
        if (local !== null) {
          pushUnique(out, seen, {
            rawToken: mod,
            resolvedPath: local,
            executesCommands: true,
            explicit: true,
          });
        } else if (rootMod !== '' && !PYTHON_STDLIB_MODULES.has(rootMod)) {
          pushUnverifiable(out, seen, options.sourceFilePath, mod, 'external-package');
        }
      }
      continue;
    }

    const importList = parsePythonPlainImport(line);
    if (importList !== null) {
      for (const rawPart of importList.split(',')) {
        const mod = stripPythonAsAlias(rawPart);
        const rootMod = mod.split('.')[0] ?? '';
        if (rootMod === '') {
          continue;
        }
        const local = findLocalPythonModule(rootMod, scriptDir, options.scanDir);
        if (local !== null) {
          pushUnique(out, seen, {
            rawToken: mod,
            resolvedPath: local,
            executesCommands: true,
            explicit: true,
          });
        } else if (!PYTHON_STDLIB_MODULES.has(rootMod)) {
          pushUnverifiable(out, seen, options.sourceFilePath, mod, 'external-package');
        }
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
  const language = detectLanguage(options.sourceFilePath, text);
  if (language === 'js') {
    analyzeJsScript(options, text, out, seen);
  } else if (language === 'python') {
    analyzePythonScript(options, text, out, seen);
  } else {
    analyzeShellScript(options, text, out, seen);
  }
  return out;
}
