import path from 'node:path';

export interface PulledInReference {
  readonly resolvedPath: string;
  readonly rawToken: string;
  readonly executesCommands: boolean;
  readonly explicit: boolean;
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
  '.ts',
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

const PROJECT_VAR_PREFIXES = ['${CLAUDE_PROJECT_DIR}', '$CLAUDE_PROJECT_DIR', '{project-root}'];
const HOME_VAR_PREFIXES = ['${HOME}', '$HOME'];
const URL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const MARKDOWN_AT_IMPORT_PATTERN =
  /(?:^|[\s([{])@((?:~\/|\/|\.{1,2}\/|[A-Za-z0-9_.-]+\/|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})[^\s)\]}"'`<>]*)/g;
const PROJECT_PATH_PATTERN =
  /(?:\{project-root\}|\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR)[\\/]([^\s)\]}"'`<>]+)/g;
const SHELL_BANG_BLOCK_PATTERN = /!`([^`\r\n]+)`/g;
const FENCED_CODE_PATTERN = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_PATTERN = /`[^`\r\n]*`/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isExecutableScriptPath(filePath: string): boolean {
  return SCRIPT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function trimTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

function splitCommandTokens(input: string): string[] {
  const matches = input.match(/'[^']*'|"[^"]*"|[^\s;|&()<>]+/g);
  if (matches === null) {
    return [];
  }
  return matches.map((token) =>
    token.length >= 2 &&
    ((token.startsWith("'") && token.endsWith("'")) ||
      (token.startsWith('"') && token.endsWith('"')))
      ? token.slice(1, -1)
      : token,
  );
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
  scanDir: string,
  homeDir: string,
): { resolvedPath: string; explicit: boolean } | null {
  if (rawToken === '' || URL_PATTERN.test(rawToken)) {
    return null;
  }
  for (const prefix of PROJECT_VAR_PREFIXES) {
    if (rawToken === prefix) {
      return { resolvedPath: path.resolve(scanDir), explicit: true };
    }
    if (rawToken.startsWith(`${prefix}/`) || rawToken.startsWith(`${prefix}\\`)) {
      return {
        resolvedPath: path.resolve(scanDir, rawToken.slice(prefix.length + 1)),
        explicit: true,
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
    return { resolvedPath: path.resolve(scanDir, rawToken), explicit: true };
  }
  if (rawToken.startsWith('-') || rawToken.startsWith('@')) {
    return null;
  }
  const hasSeparator = rawToken.includes('/') || rawToken.includes('\\');
  const ext = path.extname(rawToken).toLowerCase();
  if (hasSeparator || KNOWN_FILE_EXTENSIONS.has(ext)) {
    return { resolvedPath: path.resolve(scanDir, rawToken), explicit: false };
  }
  return null;
}

function collectCommandReferences(
  commandText: string,
  scanDir: string,
  homeDir: string,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  for (const rawPart of splitCommandTokens(commandText)) {
    const candidate = unwrapAssignmentOrFlagValue(rawPart);
    if (IGNORED_COMMAND_BINARIES.has(candidate.toLowerCase())) {
      continue;
    }
    const expanded = expandTokenPath(candidate, scanDir, homeDir);
    if (expanded === null) {
      continue;
    }
    const key = `cmd:${expanded.resolvedPath}:${String(expanded.explicit)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        rawToken: candidate,
        resolvedPath: expanded.resolvedPath,
        executesCommands: true,
        explicit: expanded.explicit,
      });
    }
  }
}

function collectStringLeaves(root: unknown, leaves: string[]): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === 'string') {
      leaves.push(value);
      continue;
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push(value[i]);
      }
      continue;
    }
    if (isRecord(value)) {
      const entries = Object.values(value);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        stack.push(entries[i]);
      }
    }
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
  const leaves: string[] = [];
  if (options.isSettingsJson && isRecord(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      if (!options.isBenignSettingEntry(key, value)) {
        collectStringLeaves(value, leaves);
      }
    }
  } else {
    collectStringLeaves(parsed, leaves);
  }
  for (const leaf of leaves) {
    collectCommandReferences(leaf, options.scanDir, options.homeDir, out, seen);
  }
}

function extractMarkdownReferences(
  options: ExtractReferencesOptions,
  out: PulledInReference[],
  seen: Set<string>,
): void {
  const rawText = options.content.toString('utf-8');
  if (options.allowShellBangBlocks) {
    SHELL_BANG_BLOCK_PATTERN.lastIndex = 0;
    let bangMatch = SHELL_BANG_BLOCK_PATTERN.exec(rawText);
    while (bangMatch !== null) {
      collectCommandReferences(bangMatch[1] ?? '', options.scanDir, options.homeDir, out, seen);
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
      const key = `md:${resolvedPath}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          rawToken: rawTarget,
          resolvedPath,
          executesCommands: isExecutableScriptPath(rawTarget),
          explicit,
        });
      }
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
      const key = `proj:${resolvedPath}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          rawToken: fullMatch,
          resolvedPath,
          executesCommands,
          explicit: executesCommands,
        });
      }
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
