import { execFile as nodeExecFile } from 'node:child_process';
import { constants, existsSync as nodeExistsSync } from 'node:fs';
import {
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  open as nodeOpen,
  readFile as nodeReadFile,
  realpath as nodeRealpath,
  rm as nodeRm,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  SessionOrigin,
  WritebackResult,
  WritebackTarget,
} from '../../shared/types/domain/writeback';
import { isWithin } from './workspace-files';

export interface ExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface ExecFileOptions {
  readonly cwd?: string;
  readonly timeout?: number;
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<ExecFileResult>;

export interface WritebackFileStats {
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

export interface WritebackFs {
  readonly existsSync: (targetPath: string) => boolean;
  readonly mkdir: (dirPath: string, options: { recursive: boolean }) => Promise<void>;
  readonly writeFile: (
    filePath: string,
    data: string | Uint8Array,
    encoding: 'utf-8',
  ) => Promise<void>;
  readonly readFile: (filePath: string) => Promise<Uint8Array>;
  readonly rm: (filePath: string) => Promise<void>;
  readonly realpath: (targetPath: string) => Promise<string>;
  readonly lstat: (targetPath: string) => Promise<WritebackFileStats>;
}

export interface WritebackServiceDeps {
  readonly execFile?: ExecFileRunner;
  readonly fs?: WritebackFs;
}

export interface SessionOriginHints {
  readonly adoWorkItemId?: string | null;
}

const PR_ARTIFACT_FILENAME = 'talkterm-output.md';
const DEFAULT_PR_TITLE = 'Add TalkTerm output';
const COMMAND_TIMEOUT_MS = 30_000;
const SAFE_BRANCH_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/;
const MCP_REQUIRED_SUMMARY =
  'Connected MCP integration is required to complete this writeback automatically. Save locally or copy the formatted preview instead.';

const execFileAsync = promisify(nodeExecFile);

const defaultExecFile: ExecFileRunner = async (file, args, options) => {
  const result = await execFileAsync(file, args, {
    ...options,
    encoding: 'utf-8',
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

const NO_FOLLOW_FLAG = (constants as Record<string, number | undefined>)['O_NOFOLLOW'] ?? 0;
const GIT_DIR_ERROR_SUMMARY = 'Files cannot be saved inside the .git directory.';

async function assertWritableRegularOrMissing(filePath: string): Promise<void> {
  let stats: WritebackFileStats;
  try {
    stats = await nodeLstat(filePath);
  } catch (err) {
    if (isMissingPath(err)) {
      return;
    }
    throw err;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error('Target path is not a regular file');
  }
}

async function writeFileNoFollow(
  filePath: string,
  data: string | Uint8Array,
  encoding: 'utf-8',
): Promise<void> {
  await assertWritableRegularOrMissing(filePath);
  const handle = await nodeOpen(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW_FLAG,
    0o644,
  );
  try {
    const handleStats = await handle.stat();
    if (!handleStats.isFile()) {
      throw new Error('Target path is not a regular file');
    }
    await handle.writeFile(data, encoding);
  } finally {
    await handle.close();
  }
}

const defaultFs: WritebackFs = {
  existsSync: nodeExistsSync,
  mkdir: async (dirPath, options) => {
    await nodeMkdir(dirPath, options);
  },
  writeFile: writeFileNoFollow,
  readFile: (filePath) => nodeReadFile(filePath),
  rm: (filePath) => nodeRm(filePath, { force: true }),
  realpath: nodeRealpath,
  lstat: nodeLstat,
};

function isMissingPath(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function containsGitSegment(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git');
}

async function canonicalizeWithFs(fs: WritebackFs, targetPath: string): Promise<string> {
  const absolute = path.resolve(targetPath);
  try {
    return await fs.realpath(absolute);
  } catch (err) {
    const parent = path.dirname(absolute);
    if (!isMissingPath(err) || parent === absolute) {
      throw err;
    }
    try {
      const stats = await fs.lstat(absolute);
      if (stats.isSymbolicLink()) {
        throw new Error('Symbolic links cannot be followed');
      }
    } catch (lstatErr) {
      if (!isMissingPath(lstatErr)) {
        throw lstatErr;
      }
    }
    return path.join(await canonicalizeWithFs(fs, parent), path.basename(absolute));
  }
}

function isSafeBranchName(branchName: string): boolean {
  return (
    SAFE_BRANCH_PATTERN.test(branchName) && !branchName.includes('//') && !branchName.endsWith('/')
  );
}

export function detectSessionOrigin(
  workspacePath: string,
  hints?: SessionOriginHints,
  deps?: Pick<WritebackServiceDeps, 'fs'>,
): SessionOrigin {
  const fs = deps?.fs ?? defaultFs;
  const adoId = hints?.adoWorkItemId;
  if (adoId !== undefined && adoId !== null && adoId.trim() !== '') {
    return 'ado-work-item';
  }
  if (fs.existsSync(path.join(workspacePath, '.git'))) {
    return 'git-repo';
  }
  return 'local-files';
}

async function executeLocalFileWriteback(
  workspacePath: string,
  filePath: string,
  content: string,
  fs: WritebackFs,
): Promise<WritebackResult> {
  if (filePath.trim() === '' || filePath.includes('\0')) {
    return {
      success: false,
      targetType: 'local-file',
      location: filePath,
      summary: 'Please choose a valid file path inside your project folder.',
    };
  }

  let canonicalRoot: string;
  let canonicalTarget: string;
  try {
    canonicalRoot = await fs.realpath(workspacePath);
    const candidate = path.resolve(canonicalRoot, filePath);
    canonicalTarget = await canonicalizeWithFs(fs, candidate);
  } catch {
    return {
      success: false,
      targetType: 'local-file',
      location: filePath,
      summary: 'Could not save the file because the project folder could not be accessed.',
    };
  }

  if (!isWithin(canonicalRoot, canonicalTarget) || canonicalTarget === canonicalRoot) {
    return {
      success: false,
      targetType: 'local-file',
      location: filePath,
      summary: 'Files can only be saved inside your project folder.',
    };
  }

  if (containsGitSegment(canonicalRoot, canonicalTarget)) {
    return {
      success: false,
      targetType: 'local-file',
      location: filePath,
      summary: GIT_DIR_ERROR_SUMMARY,
    };
  }

  try {
    const parentDir = path.dirname(canonicalTarget);
    await fs.mkdir(parentDir, { recursive: true });
    const verifiedDir = await canonicalizeWithFs(fs, parentDir);
    if (!isWithin(canonicalRoot, verifiedDir)) {
      return {
        success: false,
        targetType: 'local-file',
        location: filePath,
        summary: 'Files can only be saved inside your project folder.',
      };
    }
    if (containsGitSegment(canonicalRoot, verifiedDir)) {
      return {
        success: false,
        targetType: 'local-file',
        location: filePath,
        summary: GIT_DIR_ERROR_SUMMARY,
      };
    }
    await fs.writeFile(canonicalTarget, content, 'utf-8');
    return {
      success: true,
      targetType: 'local-file',
      location: canonicalTarget,
      summary: `Saved output to ${filePath}.`,
    };
  } catch {
    return {
      success: false,
      targetType: 'local-file',
      location: filePath,
      summary: 'Could not save the file. Please check folder permissions and available space.',
    };
  }
}

type PullRequestStep = 'checkout' | 'write' | 'add' | 'commit' | 'push' | 'pr';

const PR_STEP_ERRORS: Record<PullRequestStep, string> = {
  checkout:
    'Could not create the branch in your project folder. Check that it is a Git repository and the branch name is unused.',
  write: 'Could not write the output file inside your project folder.',
  add: 'Could not stage the output file for the pull request.',
  commit: 'Could not save the commit for your pull request.',
  push: 'Could not upload the new branch to your remote repository.',
  pr: 'Could not open the pull request automatically. Your branch may still need to be reviewed in GitHub.',
};

/** The file's current bytes, or null when it does not exist. */
async function readOriginal(fs: WritebackFs, filePath: string): Promise<Uint8Array | null> {
  try {
    return await fs.readFile(filePath);
  } catch (err) {
    if (isMissingPath(err)) {
      return null;
    }
    throw err;
  }
}

async function executePullRequestWriteback(
  workspacePath: string,
  branchName: string,
  prTitle: string,
  content: string,
  fs: WritebackFs,
  execFile: ExecFileRunner,
): Promise<WritebackResult> {
  if (!isSafeBranchName(branchName)) {
    return {
      success: false,
      targetType: 'pull-request',
      location: branchName,
      summary: 'That branch name cannot be used. Please use letters, numbers, dashes, or slashes.',
    };
  }

  let canonicalRoot: string;
  let canonicalArtifact: string;
  try {
    canonicalRoot = await fs.realpath(workspacePath);
    const candidate = path.resolve(canonicalRoot, PR_ARTIFACT_FILENAME);
    canonicalArtifact = await canonicalizeWithFs(fs, candidate);
  } catch {
    return {
      success: false,
      targetType: 'pull-request',
      location: branchName,
      summary: PR_STEP_ERRORS.write,
    };
  }

  if (!isWithin(canonicalRoot, canonicalArtifact) || canonicalArtifact === canonicalRoot) {
    return {
      success: false,
      targetType: 'pull-request',
      location: branchName,
      summary: 'Pull request output files must stay inside your project folder.',
    };
  }

  if (containsGitSegment(canonicalRoot, canonicalArtifact)) {
    return {
      success: false,
      targetType: 'pull-request',
      location: branchName,
      summary: 'Pull request output files cannot be saved inside the .git directory.',
    };
  }

  const title = prTitle.trim() === '' ? DEFAULT_PR_TITLE : prTitle.trim();
  const byteSize = new TextEncoder().encode(content).byteLength;
  const prBody = `Generated by TalkTerm.\n\nArtifact: ${PR_ARTIFACT_FILENAME} (${String(byteSize)} bytes)`;
  const options: ExecFileOptions = { cwd: canonicalRoot, timeout: COMMAND_TIMEOUT_MS };

  let currentStep: PullRequestStep = 'checkout';
  let priorRef: { readonly ref: string; readonly detached: boolean } | null = null;
  let branchCreated = false;
  let committed = false;
  let pushed = false;
  // undefined until the artifact path has been read, so cleanup never touches a file it did not see
  let original: Uint8Array | null | undefined;
  try {
    const revParse = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], options);
    const currentBranch = revParse.stdout.trim();
    if (currentBranch === 'HEAD') {
      const shaResult = await execFile('git', ['rev-parse', 'HEAD'], options);
      const sha = shaResult.stdout.trim();
      priorRef = sha === '' ? null : { ref: sha, detached: true };
    } else if (currentBranch !== '') {
      priorRef = { ref: currentBranch, detached: false };
    }
    await execFile('git', ['checkout', '-b', branchName], options);
    branchCreated = true;
    currentStep = 'write';
    original = await readOriginal(fs, canonicalArtifact);
    await fs.writeFile(canonicalArtifact, content, 'utf-8');
    currentStep = 'add';
    await execFile('git', ['add', '--', PR_ARTIFACT_FILENAME], options);
    currentStep = 'commit';
    await execFile('git', ['commit', `--message=${title}`, '--', PR_ARTIFACT_FILENAME], options);
    committed = true;
    currentStep = 'push';
    await execFile('git', ['push', '-u', 'origin', '--', branchName], options);
    pushed = true;
    currentStep = 'pr';
    const ghResult = await execFile(
      'gh',
      ['pr', 'create', `--title=${title}`, `--body=${prBody}`],
      options,
    );
    const lines = ghResult.stdout
      .trim()
      .split('\n')
      .map((line) => line.trim());
    const prUrl = lines.find((line) => /^https?:\/\//.test(line)) ?? lines.find((l) => l !== '');
    return {
      success: true,
      targetType: 'pull-request',
      location: prUrl ?? branchName,
      summary: `Opened pull request on branch ${branchName}.`,
    };
  } catch {
    return {
      success: false,
      targetType: 'pull-request',
      location: branchName,
      summary: PR_STEP_ERRORS[currentStep],
    };
  } finally {
    if (branchCreated) {
      // Until the commit lands, the artifact would follow the checkout onto the user's own branch.
      if (!committed && (currentStep === 'add' || currentStep === 'commit')) {
        try {
          await execFile('git', ['reset', '--quiet', '--', PR_ARTIFACT_FILENAME], options);
        } catch {
          // Best-effort unstage; do not mask the primary writeback result.
        }
      }
      if (!committed && original !== undefined) {
        try {
          await (original === null
            ? fs.rm(canonicalArtifact)
            : fs.writeFile(canonicalArtifact, original, 'utf-8'));
        } catch {
          // Best-effort undo; do not mask the primary writeback result.
        }
      }
      if (priorRef !== null && (priorRef.detached || priorRef.ref !== branchName)) {
        try {
          const restoreArgs = priorRef.detached
            ? ['checkout', '--detach', priorRef.ref]
            : ['checkout', priorRef.ref, '--'];
          await execFile('git', restoreArgs, options);
        } catch {
          // Best-effort restore; do not mask the primary writeback result.
        }
      }
      // The new branch took over any uncommitted version of the file; give the user theirs back.
      if (committed && original !== undefined && original !== null) {
        try {
          await fs.writeFile(canonicalArtifact, original, 'utf-8');
        } catch {
          // Best-effort restore; do not mask the primary writeback result.
        }
      }
      if (!pushed) {
        try {
          await execFile('git', ['branch', '-D', '--', branchName], options);
        } catch {
          // Best-effort cleanup; do not mask the primary writeback result.
        }
      }
    }
  }
}

export async function executeWriteback(
  workspacePath: string,
  target: WritebackTarget,
  content: string,
  deps?: WritebackServiceDeps,
): Promise<WritebackResult> {
  const fs = deps?.fs ?? defaultFs;
  const execFile = deps?.execFile ?? defaultExecFile;

  switch (target.type) {
    case 'local-file':
      return executeLocalFileWriteback(workspacePath, target.filePath, content, fs);
    case 'pull-request':
      return executePullRequestWriteback(
        workspacePath,
        target.branchName,
        target.prTitle,
        content,
        fs,
        execFile,
      );
    case 'ado-work-item':
      return {
        success: false,
        targetType: 'ado-work-item',
        location: `${target.project} / #${target.workItemId}`,
        summary: MCP_REQUIRED_SUMMARY,
      };
    case 'mcp-system':
      return {
        success: false,
        targetType: 'mcp-system',
        location: `${target.systemName} → ${target.targetPath}`,
        summary: MCP_REQUIRED_SUMMARY,
      };
    /* c8 ignore start */
    default: {
      const _unreachable: never = target;
      throw new Error('Unknown writeback target');
    }
    /* c8 ignore stop */
  }
}
