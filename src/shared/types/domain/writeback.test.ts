import { describe, expect, it } from 'vitest';
import { buildWritebackPreview, getDefaultWritebackType, sanitizeBranchName } from './writeback';

describe('getDefaultWritebackType', () => {
  it('defaults to ado-work-item for ADO origin', () => {
    expect(getDefaultWritebackType('ado-work-item')).toBe('ado-work-item');
  });

  it('defaults to pull-request for git repo origin', () => {
    expect(getDefaultWritebackType('git-repo')).toBe('pull-request');
  });

  it('defaults to local-file for local files origin', () => {
    expect(getDefaultWritebackType('local-files')).toBe('local-file');
  });
});

describe('sanitizeBranchName', () => {
  it('converts mixed-case titles with spaces and punctuation to lowercase kebab-case', () => {
    expect(sanitizeBranchName('Onboarding Features: Draft #1!')).toBe(
      'onboarding-features-draft-1',
    );
  });

  it('strips path traversal sequences and collapses consecutive dashes', () => {
    expect(sanitizeBranchName('../../../etc//passwd--test')).toBe('etc-passwd-test');
  });

  it('strips leading and trailing dashes after sanitizing', () => {
    expect(sanitizeBranchName('---hello world---')).toBe('hello-world');
  });

  it('truncates to 60 characters and strips any trailing dash created by truncation', () => {
    const longTitle = `${'a'.repeat(59)} beta`;
    const result = sanitizeBranchName(longTitle);
    expect(result).toBe('a'.repeat(59));
    expect(result.length).toBeLessThanOrEqual(60);

    const exactLong = 'b'.repeat(80);
    expect(sanitizeBranchName(exactLong)).toBe('b'.repeat(60));
  });

  it('does not waste the 60-character limit on leading dashes', () => {
    const padded = `!!!${'c'.repeat(60)}`;
    expect(sanitizeBranchName(padded)).toBe('c'.repeat(60));
  });

  it('falls back to talkterm-artifact when input is empty or contains no alphanumeric characters', () => {
    expect(sanitizeBranchName('')).toBe('talkterm-artifact');
    expect(sanitizeBranchName('   ')).toBe('talkterm-artifact');
    expect(sanitizeBranchName('...///!!!')).toBe('talkterm-artifact');
  });
});

describe('buildWritebackPreview', () => {
  it('formats preview metadata for local-file targets', () => {
    const preview = buildWritebackPreview(
      { type: 'local-file', filePath: 'docs/summary.md' },
      'Hello 🌍',
    );
    expect(preview).toEqual({
      targetType: 'local-file',
      heading: 'Save to File',
      locationLabel: 'docs/summary.md',
      primaryActionLabel: 'Save to File',
      contentPreview: 'Hello 🌍',
      byteSize: 10,
    });
  });

  it('formats preview metadata for pull-request targets', () => {
    const preview = buildWritebackPreview(
      {
        type: 'pull-request',
        repoPath: '/workspace/repo',
        branchName: 'talkterm/onboarding-notes',
        prTitle: 'Add onboarding notes',
      },
      'Draft notes',
    );
    expect(preview).toEqual({
      targetType: 'pull-request',
      heading: 'Open Pull Request',
      locationLabel: '/workspace/repo (talkterm/onboarding-notes) — Add onboarding notes',
      primaryActionLabel: 'Open Pull Request',
      contentPreview: 'Draft notes',
      byteSize: 11,
    });
  });

  it('formats preview metadata for ado-work-item targets', () => {
    const preview = buildWritebackPreview(
      { type: 'ado-work-item', workItemId: '4210', project: 'Platform' },
      'Updated AC',
    );
    expect(preview).toEqual({
      targetType: 'ado-work-item',
      heading: 'Update Work Item',
      locationLabel: 'Platform / #4210',
      primaryActionLabel: 'Update Work Item',
      contentPreview: 'Updated AC',
      byteSize: 10,
    });
  });

  it('formats preview metadata for mcp-system targets', () => {
    const preview = buildWritebackPreview(
      { type: 'mcp-system', systemName: 'Confluence', targetPath: '/spaces/ENG/page-1' },
      'Spec body',
    );
    expect(preview).toEqual({
      targetType: 'mcp-system',
      heading: 'Send to Connected System',
      locationLabel: 'Confluence → /spaces/ENG/page-1',
      primaryActionLabel: 'Send to Connected System',
      contentPreview: 'Spec body',
      byteSize: 9,
    });
  });

  it('keeps content at exactly 400 characters intact and truncates longer content to 400 chars with ellipsis', () => {
    const exactContent = 'x'.repeat(400);
    const exactPreview = buildWritebackPreview(
      { type: 'local-file', filePath: 'exact.md' },
      exactContent,
    );
    expect(exactPreview.contentPreview).toBe(exactContent);
    expect(exactPreview.contentPreview.length).toBe(400);
    expect(exactPreview.byteSize).toBe(400);

    const longContent = 'y'.repeat(450);
    const longPreview = buildWritebackPreview(
      { type: 'local-file', filePath: 'long.md' },
      longContent,
    );
    expect(longPreview.contentPreview.length).toBe(400);
    expect(longPreview.contentPreview).toBe(`${'y'.repeat(399)}…`);
    expect(longPreview.byteSize).toBe(450);
  });
});
