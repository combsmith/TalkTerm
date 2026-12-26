import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectSessionOrigin,
  executeWriteback,
  type ExecFileRunner,
  type WritebackFs,
} from './writeback-service';

function makeMockFs(overrides: Partial<WritebackFs> = {}): WritebackFs {
  return {
    existsSync: vi.fn(() => false),
    mkdir: vi.fn(() => Promise.resolve()),
    writeFile: vi.fn(() => Promise.resolve()),
    realpath: vi.fn((targetPath: string) => Promise.resolve(path.resolve(targetPath))),
    ...overrides,
  };
}

function makeEnoentError(filePath: string): NodeJS.ErrnoException {
  const err = new Error(
    `ENOENT: no such file or directory, lstat '${filePath}'`,
  ) as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  return err;
}

describe('detectSessionOrigin', () => {
  it('returns ado-work-item when adoWorkItemId hint is non-empty', () => {
    const fs = makeMockFs({ existsSync: vi.fn(() => true) });
    expect(detectSessionOrigin('/workspace', { adoWorkItemId: '12345' }, { fs })).toBe(
      'ado-work-item',
    );
  });

  it('ignores blank or null adoWorkItemId hints and checks for .git directory', () => {
    const fsWithGit = makeMockFs({ existsSync: vi.fn(() => true) });
    expect(detectSessionOrigin('/workspace', { adoWorkItemId: '   ' }, { fs: fsWithGit })).toBe(
      'git-repo',
    );
    expect(detectSessionOrigin('/workspace', { adoWorkItemId: null }, { fs: fsWithGit })).toBe(
      'git-repo',
    );
    expect(fsWithGit.existsSync).toHaveBeenCalledWith(path.join('/workspace', '.git'));
  });

  it('returns local-files when no ADO hint and no .git directory exist', () => {
    const fs = makeMockFs({ existsSync: vi.fn(() => false) });
    expect(detectSessionOrigin('/workspace', undefined, { fs })).toBe('local-files');
    expect(detectSessionOrigin('/workspace-nonexistent-default-fs')).toBe('local-files');
  });
});

describe('executeWriteback - local-file', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('creates parent directories and writes UTF-8 content inside the workspace', async () => {
    const root = '/workspace/project';
    const expectedPath = path.resolve(root, 'notes/output.md');
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === path.resolve(root)) return Promise.resolve(resolved);
        return Promise.reject(makeEnoentError(resolved));
      }),
    });

    const result = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'notes/output.md' },
      '# Hello',
      { fs },
    );

    expect(fs.mkdir).toHaveBeenCalledWith(path.dirname(expectedPath), { recursive: true });
    expect(fs.writeFile).toHaveBeenCalledWith(expectedPath, '# Hello', 'utf-8');
    expect(result).toEqual({
      success: true,
      targetType: 'local-file',
      location: expectedPath,
      summary: 'Saved output to notes/output.md.',
    });
  });

  it('rejects relative path traversal outside the workspace', async () => {
    const fs = makeMockFs();
    const result = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: '../outside.md' },
      'secret',
      { fs },
    );

    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.targetType).toBe('local-file');
    expect(result.location).toBe('../outside.md');
    expect(result.summary).toMatch(/inside your project folder/i);
  });

  it('rejects empty paths, null bytes, and the workspace root directory itself', async () => {
    const fs = makeMockFs();

    const emptyResult = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: '   ' },
      'data',
      { fs },
    );
    expect(emptyResult).toEqual({
      success: false,
      targetType: 'local-file',
      location: '   ',
      summary: 'Please choose a valid file path inside your project folder.',
    });

    const nullByteResult = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: 'good\0bad.md' },
      'data',
      { fs },
    );
    expect(nullByteResult.success).toBe(false);
    expect(nullByteResult.targetType).toBe('local-file');
    expect(nullByteResult.summary).toMatch(/valid file path/i);

    const rootResult = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: '.' },
      'data',
      { fs },
    );
    expect(rootResult).toEqual({
      success: false,
      targetType: 'local-file',
      location: '.',
      summary: 'Files can only be saved inside your project folder.',
    });
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects symlink escapes pointing outside the workspace', async () => {
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === path.resolve('/workspace/project/linked/out.md')) {
          return Promise.resolve('/outside/out.md');
        }
        return Promise.resolve(resolved);
      }),
    });

    const result = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: 'linked/out.md' },
      'data',
      { fs },
    );

    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.summary).toMatch(/inside your project folder/i);
  });

  it('rejects when realpath fails with an unexpected error', async () => {
    const fs = makeMockFs({
      realpath: vi.fn(() => Promise.reject(new Error('EACCES: permission denied'))),
    });

    const result = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: 'note.md' },
      'data',
      { fs },
    );

    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      targetType: 'local-file',
      location: 'note.md',
      summary: 'Could not save the file because the project folder could not be accessed.',
    });
    expect(result.summary).not.toMatch(/EACCES/);
    expect(result.summary).not.toMatch(/permission denied/i);
  });

  it('walks up past ENOTDIR paths when canonicalizing and rejects when null is thrown', async () => {
    const root = path.resolve('/workspace/project');
    const enotdirErr = Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === root) return Promise.resolve(resolved);
        return Promise.reject(enotdirErr);
      }),
    });

    const okResult = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'file.txt/child.md' },
      'data',
      { fs },
    );
    expect(okResult.success).toBe(true);

    const nullErrFs = makeMockFs({
      realpath: vi.fn(() => Promise.reject(new Error('generic failure'))),
    });
    const failResult = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'child.md' },
      'data',
      { fs: nullErrFs },
    );
    expect(failResult.success).toBe(false);
  });

  it('rejects when missing ENOENT traversal reaches filesystem root', async () => {
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === path.resolve('/workspace/project')) {
          return Promise.resolve(resolved);
        }
        return Promise.reject(makeEnoentError(resolved));
      }),
    });

    const result = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: '/nonexistent/deep/file.md' },
      'data',
      { fs },
    );

    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
  });

  it('writes real files using default fs and blocks real dangling symlink escapes', async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'talkterm-wb-ws-'));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'talkterm-wb-out-'));
    tempDirs.push(workspaceDir, outsideDir);

    const writeOk = await executeWriteback(
      workspaceDir,
      { type: 'local-file', filePath: 'nested/saved.md' },
      'Real file content',
    );
    expect(writeOk.success).toBe(true);
    const saved = await readFile(path.join(workspaceDir, 'nested/saved.md'), 'utf-8');
    expect(saved).toBe('Real file content');

    const danglingLink = path.join(workspaceDir, 'escape-link.md');
    await symlink(path.join(outsideDir, 'new-file.md'), danglingLink);

    const writeBlocked = await executeWriteback(
      workspaceDir,
      { type: 'local-file', filePath: 'escape-link.md' },
      'Should not escape',
    );
    expect(writeBlocked.success).toBe(false);
    expect(writeBlocked.summary).not.toMatch(/ELOOP|ENOENT|stack/i);
  });

  it('rejects a directory symlink created between validation and mkdir write', async () => {
    const root = path.resolve('/workspace/project');
    const targetDir = path.resolve(root, 'sub');
    const targetFile = path.resolve(targetDir, 'out.md');
    let afterMkdir = false;
    const fs = makeMockFs({
      mkdir: vi.fn(() => {
        afterMkdir = true;
        return Promise.resolve();
      }),
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (afterMkdir && (resolved === targetDir || resolved === targetFile)) {
          return Promise.resolve('/outside/sub');
        }
        return Promise.resolve(resolved);
      }),
    });

    const result = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'sub/out.md' },
      'data',
      { fs },
    );

    expect(fs.mkdir).toHaveBeenCalledTimes(1);
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      targetType: 'local-file',
      location: 'sub/out.md',
      summary: 'Files can only be saved inside your project folder.',
    });
  });

  it('returns a friendly error when writeFile fails without leaking raw error text', async () => {
    const fs = makeMockFs({
      writeFile: vi.fn(() =>
        Promise.reject(new Error('ENOSPC: no space left on device\n at writeFile')),
      ),
    });

    const result = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: 'out.md' },
      'data',
      { fs },
    );

    expect(result).toEqual({
      success: false,
      targetType: 'local-file',
      location: 'out.md',
      summary: 'Could not save the file. Please check folder permissions and available space.',
    });
    expect(result.summary).not.toMatch(/ENOSPC|space left|at writeFile/i);
  });
});

describe('executeWriteback - pull-request', () => {
  it('runs git and gh via execFile arg arrays and returns the created PR URL', async () => {
    const root = path.resolve('/workspace/repo');
    const artifactPath = path.join(root, 'talkterm-output.md');
    const execFile = vi.fn<ExecFileRunner>((file) => {
      if (file === 'gh') {
        return Promise.resolve({
          stdout: 'https://github.com/org/repo/pull/42\n',
          stderr: '',
        });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    const fs = makeMockFs();

    const result = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/onboarding-features',
        prTitle: 'Add onboarding features',
      },
      '# Onboarding\nDetails here.',
      { execFile, fs },
    );

    expect(execFile.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['git', ['checkout', '-b', 'talkterm/onboarding-features']],
      ['git', ['add', '--', 'talkterm-output.md']],
      ['git', ['commit', '-m', 'Add onboarding features']],
      ['git', ['push', '-u', 'origin', 'talkterm/onboarding-features']],
      [
        'gh',
        [
          'pr',
          'create',
          '--title',
          'Add onboarding features',
          '--body',
          'Generated by TalkTerm.\n\nArtifact: talkterm-output.md (26 bytes)',
        ],
      ],
    ]);
    for (const [, , options] of execFile.mock.calls) {
      expect(options.cwd).toBe(root);
    }
    expect(fs.writeFile).toHaveBeenCalledWith(artifactPath, '# Onboarding\nDetails here.', 'utf-8');
    expect(result).toEqual({
      success: true,
      targetType: 'pull-request',
      location: 'https://github.com/org/repo/pull/42',
      summary: 'Opened pull request on branch talkterm/onboarding-features.',
    });
  });

  it('extracts the PR URL when gh prints extra lines around it, and falls back to branchName if absent', async () => {
    const root = path.resolve('/workspace/repo');
    const fs = makeMockFs();
    const execWithBanner = vi.fn<ExecFileRunner>((file) => {
      if (file === 'gh') {
        return Promise.resolve({
          stdout: 'Creating pull request...\n  https://github.com/org/repo/pull/7  \n',
          stderr: '',
        });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });

    const withUrl = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/banner-test',
        prTitle: '  Banner test  ',
      },
      'ok',
      { execFile: execWithBanner, fs },
    );
    expect(withUrl.location).toBe('https://github.com/org/repo/pull/7');
    expect(execWithBanner).toHaveBeenCalledWith(
      'git',
      ['commit', '-m', 'Banner test'],
      expect.objectContaining({ cwd: root }),
    );

    const execHttpAndNonUrl = vi.fn<ExecFileRunner>((file) => {
      if (file === 'gh') {
        return Promise.resolve({
          stdout: 'Opening...\nhttp://localhost/pr/9\n',
          stderr: '',
        });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    const withHttpUrl = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/http-test',
        prTitle: 'HTTP test',
      },
      'ok',
      { execFile: execHttpAndNonUrl, fs },
    );
    expect(withHttpUrl.location).toBe('http://localhost/pr/9');

    const execEmptyStdout = vi.fn<ExecFileRunner>(() =>
      Promise.resolve({ stdout: '   ', stderr: '' }),
    );
    const withoutUrl = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/no-url',
        prTitle: '   ',
      },
      'ok',
      { execFile: execEmptyStdout, fs },
    );
    expect(withoutUrl.success).toBe(true);
    expect(withoutUrl.location).toBe('talkterm/no-url');
    expect(execEmptyStdout).toHaveBeenCalledWith(
      'git',
      ['commit', '-m', 'Add TalkTerm output'],
      expect.objectContaining({ cwd: root }),
    );
  });

  it('rejects unsafe branch names before invoking git or writing files', async () => {
    const execFile = vi.fn<ExecFileRunner>(() => Promise.resolve({ stdout: '', stderr: '' }));
    const fs = makeMockFs();
    const unsafeNames = [
      '',
      '-dash-start',
      'bad..name',
      'bad//slash',
      'bad name',
      'bad;rm -rf /',
      'bad@{1}',
      'branch.lock',
      'trailing/',
      'trailing.',
    ];

    for (const branchName of unsafeNames) {
      const result = await executeWriteback(
        '/workspace/repo',
        {
          type: 'pull-request',
          repoPath: '/workspace/repo',
          branchName,
          prTitle: 'Test',
        },
        'content',
        { execFile, fs },
      );
      expect(result).toEqual({
        success: false,
        targetType: 'pull-request',
        location: branchName,
        summary:
          'That branch name cannot be used. Please use letters, numbers, dashes, or slashes.',
      });
    }
    expect(execFile).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects pull-request writeback when talkterm-output.md resolves outside the workspace or realpath fails', async () => {
    const root = path.resolve('/workspace/repo');
    const execFile = vi.fn<ExecFileRunner>(() => Promise.resolve({ stdout: '', stderr: '' }));
    const symlinkFs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === path.join(root, 'talkterm-output.md')) {
          return Promise.resolve('/outside/hijack.md');
        }
        return Promise.resolve(resolved);
      }),
    });

    const symlinkResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/safe-branch',
        prTitle: 'Safe title',
      },
      'content',
      { execFile, fs: symlinkFs },
    );

    expect(symlinkResult).toEqual({
      success: false,
      targetType: 'pull-request',
      location: 'talkterm/safe-branch',
      summary: 'Pull request output files must stay inside your project folder.',
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(symlinkFs.writeFile).not.toHaveBeenCalled();

    const failingFs = makeMockFs({
      realpath: vi.fn(() => Promise.reject(new Error('EACCES: denied'))),
    });

    const accessResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/safe-branch',
        prTitle: 'Safe title',
      },
      'content',
      { execFile, fs: failingFs },
    );

    expect(accessResult).toEqual({
      success: false,
      targetType: 'pull-request',
      location: 'talkterm/safe-branch',
      summary: 'Could not write the output file inside your project folder.',
    });
    expect(accessResult.summary).not.toMatch(/EACCES|denied/i);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('returns a friendly non-technical failure message without leaking stderr or stack traces', async () => {
    const root = path.resolve('/workspace/repo');
    const fs = makeMockFs();
    const failingSteps: Array<{
      match: (file: string, args: readonly string[]) => boolean;
      pattern: RegExp;
    }> = [
      { match: (file, args) => file === 'git' && args[0] === 'checkout', pattern: /branch/i },
      { match: (file, args) => file === 'git' && args[0] === 'add', pattern: /stage/i },
      { match: (file, args) => file === 'git' && args[0] === 'commit', pattern: /commit|save/i },
      { match: (file, args) => file === 'git' && args[0] === 'push', pattern: /push|upload/i },
      { match: (file) => file === 'gh', pattern: /pull request/i },
    ];

    for (const step of failingSteps) {
      const execFile = vi.fn<ExecFileRunner>((file, args) => {
        if (step.match(file, args)) {
          return Promise.reject(
            new Error('fatal: remote origin rejected\n    at Object.run (internal.js:99:1)'),
          );
        }
        return Promise.resolve({ stdout: '', stderr: '' });
      });

      const result = await executeWriteback(
        root,
        {
          type: 'pull-request',
          repoPath: root,
          branchName: 'talkterm/fail-test',
          prTitle: 'Fail test',
        },
        'content',
        { execFile, fs },
      );

      expect(result.success).toBe(false);
      expect(result.targetType).toBe('pull-request');
      expect(result.location).toBe('talkterm/fail-test');
      expect(result.summary).toMatch(step.pattern);
      expect(result.summary).not.toMatch(/fatal:|internal\.js|stack|remote origin/i);
    }

    const writeFailFs = makeMockFs({
      writeFile: vi.fn(() => Promise.reject(new Error('disk full'))),
    });
    const writeFailResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/write-fail',
        prTitle: 'Write fail',
      },
      'content',
      {
        execFile: vi.fn<ExecFileRunner>(() => Promise.resolve({ stdout: '', stderr: '' })),
        fs: writeFailFs,
      },
    );
    expect(writeFailResult).toEqual({
      success: false,
      targetType: 'pull-request',
      location: 'talkterm/write-fail',
      summary: 'Could not write the output file inside your project folder.',
    });
  });
});

describe('executeWriteback - external MCP targets', () => {
  it('returns disclosed non-mutating failure for ado-work-item', async () => {
    const fs = makeMockFs();
    const execFile = vi.fn<ExecFileRunner>(() => Promise.resolve({ stdout: '', stderr: '' }));

    const result = await executeWriteback(
      '/workspace',
      { type: 'ado-work-item', workItemId: '987', project: 'Core' },
      'summary',
      { fs, execFile },
    );

    expect(result).toEqual({
      success: false,
      targetType: 'ado-work-item',
      location: 'Core / #987',
      summary:
        'Connected MCP integration is required to complete this writeback automatically. Save locally or copy the formatted preview instead.',
    });
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it('returns disclosed non-mutating failure for mcp-system', async () => {
    const fs = makeMockFs();
    const execFile = vi.fn<ExecFileRunner>(() => Promise.resolve({ stdout: '', stderr: '' }));

    const result = await executeWriteback(
      '/workspace',
      { type: 'mcp-system', systemName: 'Jira', targetPath: '/browse/TT-12' },
      'summary',
      { fs, execFile },
    );

    expect(result).toEqual({
      success: false,
      targetType: 'mcp-system',
      location: 'Jira → /browse/TT-12',
      summary:
        'Connected MCP integration is required to complete this writeback automatically. Save locally or copy the formatted preview instead.',
    });
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });
});
