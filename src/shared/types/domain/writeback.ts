export type WritebackTarget =
  | { type: 'local-file'; filePath: string }
  | { type: 'pull-request'; repoPath: string; branchName: string; prTitle: string }
  | { type: 'ado-work-item'; workItemId: string; project: string }
  | { type: 'mcp-system'; systemName: string; targetPath: string };

export type SessionOrigin = 'ado-work-item' | 'git-repo' | 'local-files';

export interface WritebackResult {
  readonly success: boolean;
  readonly targetType: WritebackTarget['type'];
  readonly location: string;
  readonly summary: string;
}

export interface WritebackPreview {
  readonly targetType: WritebackTarget['type'];
  readonly heading: string;
  readonly locationLabel: string;
  readonly primaryActionLabel: string;
  readonly contentPreview: string;
  readonly byteSize: number;
}

const MAX_BRANCH_SUFFIX_LENGTH = 60;
const DEFAULT_BRANCH_SUFFIX = 'talkterm-artifact';
const PREVIEW_MAX_CHARS = 400;

export function getDefaultWritebackType(origin: SessionOrigin): WritebackTarget['type'] {
  switch (origin) {
    case 'ado-work-item':
      return 'ado-work-item';
    case 'git-repo':
      return 'pull-request';
    case 'local-files':
      return 'local-file';
    /* c8 ignore start */
    default: {
      const _unreachable: never = origin;
      throw new Error('Unknown session origin');
    }
    /* c8 ignore stop */
  }
}

/**
 * Converts an arbitrary title into a safe lowercase kebab-case git branch suffix.
 * Strips non-alphanumeric characters (including `..` and slashes), collapses dashes,
 * caps at 60 characters, removes leading/trailing dashes, and falls back to `'talkterm-artifact'`.
 */
export function sanitizeBranchName(raw: string): string {
  const sanitized = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, MAX_BRANCH_SUFFIX_LENGTH)
    .replace(/-$/, '');
  return sanitized === '' ? DEFAULT_BRANCH_SUFFIX : sanitized;
}

/**
 * Builds UX-DR15 preview metadata for a writeback target, including UTF-8 byte size
 * and an excerpt capped at 400 characters (with a trailing ellipsis when truncated).
 */
export function buildWritebackPreview(target: WritebackTarget, content: string): WritebackPreview {
  const contentPreview =
    content.length > PREVIEW_MAX_CHARS ? `${content.slice(0, PREVIEW_MAX_CHARS - 1)}…` : content;
  const byteSize = new TextEncoder().encode(content).byteLength;

  switch (target.type) {
    case 'local-file':
      return {
        targetType: 'local-file',
        heading: 'Save to File',
        locationLabel: target.filePath,
        primaryActionLabel: 'Save to File',
        contentPreview,
        byteSize,
      };
    case 'pull-request':
      return {
        targetType: 'pull-request',
        heading: 'Open Pull Request',
        locationLabel: `${target.repoPath} (${target.branchName}) — ${target.prTitle}`,
        primaryActionLabel: 'Open Pull Request',
        contentPreview,
        byteSize,
      };
    case 'ado-work-item':
      return {
        targetType: 'ado-work-item',
        heading: 'Update Work Item',
        locationLabel: `${target.project} / #${target.workItemId}`,
        primaryActionLabel: 'Update Work Item',
        contentPreview,
        byteSize,
      };
    case 'mcp-system':
      return {
        targetType: 'mcp-system',
        heading: 'Send to Connected System',
        locationLabel: `${target.systemName} → ${target.targetPath}`,
        primaryActionLabel: 'Send to Connected System',
        contentPreview,
        byteSize,
      };
    /* c8 ignore start */
    default: {
      const _unreachable: never = target;
      throw new Error('Unknown writeback target');
    }
    /* c8 ignore stop */
  }
}
