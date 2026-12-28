import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    readFile: vi.fn((targetPath: string) => Promise.reject(makeEnoentError(targetPath))),
    rm: vi.fn(() => Promise.resolve()),
    realpath: vi.fn((targetPath: string) => Promise.resolve(path.resolve(targetPath))),
    lstat: vi.fn((targetPath: string) => Promise.reject(makeEnoentError(targetPath))),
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

  it.each(['.git/config', '.GIT/hooks/pre-commit', 'sub/.git/config', 'sub\\.GiT\\config'])(
    'rejects paths containing a .git segment (%s)',
    async (filePath) => {
      const fs = makeMockFs();
      const result = await executeWriteback(
        '/workspace/project',
        { type: 'local-file', filePath },
        'malicious',
        { fs },
      );

      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.targetType).toBe('local-file');
      expect(result.location).toBe(filePath);
      expect(result.summary).toMatch(/\.git/i);
    },
  );

  it('allows filenames that merely include .git as a substring', async () => {
    const fs = makeMockFs();
    const gitignoreResult = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: '.gitignore' },
      'node_modules\n',
      { fs },
    );
    const subdirResult = await executeWriteback(
      '/workspace/project',
      { type: 'local-file', filePath: 'notes.git/readme.md' },
      'hello',
      { fs },
    );
    expect(gitignoreResult.success).toBe(true);
    expect(subdirResult.success).toBe(true);
  });

  it('rejects a directory symlink pointing into .git created between validation and mkdir', async () => {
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
          return Promise.resolve(path.resolve(root, '.git', 'hooks'));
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

    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.summary).toMatch(/\.git/i);
  });

  it('rejects dangling symlinks and dangling symlink parent directories via lstat', async () => {
    const root = path.resolve('/workspace/project');
    const danglingFile = path.resolve(root, 'dangling.md');
    const danglingDir = path.resolve(root, 'dangling-dir');
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === root) return Promise.resolve(resolved);
        return Promise.reject(makeEnoentError(resolved));
      }),
      lstat: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === danglingFile || resolved === danglingDir) {
          return Promise.resolve({
            isSymbolicLink: () => true,
            isFile: () => false,
          });
        }
        return Promise.reject(makeEnoentError(resolved));
      }),
    });

    const fileResult = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'dangling.md' },
      'nope',
      { fs },
    );
    expect(fileResult.success).toBe(false);
    expect(fs.writeFile).not.toHaveBeenCalled();

    const dirResult = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'dangling-dir/child.md' },
      'nope',
      { fs },
    );
    expect(dirResult.success).toBe(false);
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects when lstat fails with a non-missing error during canonicalization', async () => {
    const root = path.resolve('/workspace/project');
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === root) return Promise.resolve(resolved);
        return Promise.reject(makeEnoentError(resolved));
      }),
      lstat: vi.fn(() => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))),
    });

    const result = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'note.md' },
      'data',
      { fs },
    );
    expect(result.success).toBe(false);
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('continues canonicalization when lstat reports an existing non-symlink on ENOENT race', async () => {
    const root = path.resolve('/workspace/project');
    const fs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === root) return Promise.resolve(resolved);
        return Promise.reject(makeEnoentError(resolved));
      }),
      lstat: vi.fn(() =>
        Promise.resolve({
          isSymbolicLink: () => false,
          isFile: () => true,
        }),
      ),
    });

    const result = await executeWriteback(
      root,
      { type: 'local-file', filePath: 'race.md' },
      'data',
      { fs },
    );
    expect(result.success).toBe(true);
    expect(fs.writeFile).toHaveBeenCalledWith(path.resolve(root, 'race.md'), 'data', 'utf-8');
  });

  it('rejects writing onto an existing non-regular file (directory) with default fs', async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'talkterm-wb-dir-'));
    tempDirs.push(workspaceDir);
    await mkdir(path.join(workspaceDir, 'existing-dir'));

    const result = await executeWriteback(
      workspaceDir,
      { type: 'local-file', filePath: 'existing-dir' },
      'should fail',
    );
    expect(result.success).toBe(false);
    expect(result.summary).not.toMatch(/EISDIR|stack/i);
  });

  it('blocks symlinks and non-regular files even when O_NOFOLLOW is undefined (Windows)', async () => {
    const root = path.resolve('/workspace/project');
    const targetFile = path.resolve(root, 'out.md');
    const openMock = vi.fn();
    const lstatMock = vi.fn();
    const handleWrite = vi.fn(() => Promise.resolve());
    const handleClose = vi.fn(() => Promise.resolve());
    const handleStat = vi.fn();

    vi.resetModules();
    vi.doMock('node:fs', () => ({
      constants: {
        O_WRONLY: 1,
        O_CREAT: 64,
        O_TRUNC: 512,
      },
      existsSync: () => false,
    }));
    vi.doMock('node:fs/promises', () => ({
      lstat: lstatMock,
      mkdir: vi.fn(() => Promise.resolve()),
      open: openMock,
      realpath: vi.fn((targetPath: string) => Promise.resolve(path.resolve(targetPath))),
    }));

    try {
      const mod = await import('./writeback-service');

      // Case 1: target is a symlink (even if isFile() were true)
      lstatMock.mockResolvedValueOnce({
        isSymbolicLink: () => true,
        isFile: () => true,
      });
      const symlinkBlocked = await mod.executeWriteback(
        root,
        { type: 'local-file', filePath: 'out.md' },
        'data',
      );
      expect(symlinkBlocked.success).toBe(false);
      expect(openMock).not.toHaveBeenCalled();

      // Case 2: target is a non-regular file (e.g., FIFO)
      lstatMock.mockResolvedValueOnce({
        isSymbolicLink: () => false,
        isFile: () => false,
      });
      const fifoBlocked = await mod.executeWriteback(
        root,
        { type: 'local-file', filePath: 'out.md' },
        'data',
      );
      expect(fifoBlocked.success).toBe(false);
      expect(openMock).not.toHaveBeenCalled();

      // Case 3: lstat throws a non-missing error
      lstatMock.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      const eaccesBlocked = await mod.executeWriteback(
        root,
        { type: 'local-file', filePath: 'out.md' },
        'data',
      );
      expect(eaccesBlocked.success).toBe(false);
      expect(openMock).not.toHaveBeenCalled();

      // Case 4: handle.stat() reports non-regular file after open (TOCTOU swap)
      lstatMock.mockRejectedValueOnce(makeEnoentError(targetFile));
      handleStat.mockResolvedValueOnce({ isFile: () => false });
      openMock.mockResolvedValueOnce({
        stat: handleStat,
        writeFile: handleWrite,
        close: handleClose,
      });
      const swappedBlocked = await mod.executeWriteback(
        root,
        { type: 'local-file', filePath: 'out.md' },
        'data',
      );
      expect(swappedBlocked.success).toBe(false);
      expect(openMock).toHaveBeenCalledWith(targetFile, 1 | 64 | 512, 0o644);
      expect(handleWrite).not.toHaveBeenCalled();
      expect(handleClose).toHaveBeenCalledTimes(1);

      // Case 5: regular file succeeds with NO_FOLLOW_FLAG === 0
      lstatMock.mockResolvedValueOnce({
        isSymbolicLink: () => false,
        isFile: () => true,
      });
      handleStat.mockResolvedValueOnce({ isFile: () => true });
      openMock.mockResolvedValueOnce({
        stat: handleStat,
        writeFile: handleWrite,
        close: handleClose,
      });
      const ok = await mod.executeWriteback(
        root,
        { type: 'local-file', filePath: 'out.md' },
        'safe',
      );
      expect(ok.success).toBe(true);
      expect(handleWrite).toHaveBeenCalledWith('safe', 'utf-8');
      expect(handleClose).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('node:fs');
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });
});

describe('executeWriteback - pull-request', () => {
  it('runs git and gh via hardened execFile arg arrays, scopes commit, and restores prior branch', async () => {
    const root = path.resolve('/workspace/repo');
    const artifactPath = path.join(root, 'talkterm-output.md');
    const execFile = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: 'main\n', stderr: '' });
      }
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
      ['git', ['rev-parse', '--abbrev-ref', 'HEAD']],
      ['git', ['checkout', '-b', 'talkterm/onboarding-features']],
      ['git', ['add', '--', 'talkterm-output.md']],
      ['git', ['commit', '--message=Add onboarding features', '--', 'talkterm-output.md']],
      ['git', ['push', '-u', 'origin', '--', 'talkterm/onboarding-features']],
      [
        'gh',
        [
          'pr',
          'create',
          '--title=Add onboarding features',
          '--body=Generated by TalkTerm.\n\nArtifact: talkterm-output.md (26 bytes)',
        ],
      ],
      ['git', ['checkout', 'main', '--']],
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

  it('prevents option injection in commit message and pr title and restores detached HEAD', async () => {
    const root = path.resolve('/workspace/repo');
    const execFile = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return Promise.resolve({ stdout: 'HEAD\n', stderr: '' });
      }
      if (file === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return Promise.resolve({ stdout: 'abc123def456\n', stderr: '' });
      }
      if (file === 'gh') {
        return Promise.resolve({
          stdout: 'https://github.com/org/repo/pull/99\n',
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
        branchName: 'talkterm/detached-test',
        prTitle: '--exec=whoami',
      },
      'hi',
      { execFile, fs },
    );

    expect(result.success).toBe(true);
    expect(execFile.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['git', ['rev-parse', '--abbrev-ref', 'HEAD']],
      ['git', ['rev-parse', 'HEAD']],
      ['git', ['checkout', '-b', 'talkterm/detached-test']],
      ['git', ['add', '--', 'talkterm-output.md']],
      ['git', ['commit', '--message=--exec=whoami', '--', 'talkterm-output.md']],
      ['git', ['push', '-u', 'origin', '--', 'talkterm/detached-test']],
      [
        'gh',
        [
          'pr',
          'create',
          '--title=--exec=whoami',
          '--body=Generated by TalkTerm.\n\nArtifact: talkterm-output.md (2 bytes)',
        ],
      ],
      ['git', ['checkout', '--detach', 'abc123def456']],
    ]);
  });

  it('extracts the PR URL when gh prints extra lines around it, and falls back to branchName if absent', async () => {
    const root = path.resolve('/workspace/repo');
    const fs = makeMockFs();
    const execWithBanner = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: 'main\n', stderr: '' });
      }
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
      ['commit', '--message=Banner test', '--', 'talkterm-output.md'],
      expect.objectContaining({ cwd: root }),
    );

    const execHttpAndNonUrl = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: 'main\n', stderr: '' });
      }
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
      ['commit', '--message=Add TalkTerm output', '--', 'talkterm-output.md'],
      expect.objectContaining({ cwd: root }),
    );
    expect(execEmptyStdout).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['checkout', '--']),
      expect.anything(),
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

    const gitSymlinkFs = makeMockFs({
      realpath: vi.fn((targetPath: string) => {
        const resolved = path.resolve(targetPath);
        if (resolved === path.join(root, 'talkterm-output.md')) {
          return Promise.resolve(path.join(root, '.git', 'config'));
        }
        return Promise.resolve(resolved);
      }),
    });
    const gitResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/safe-branch',
        prTitle: 'Safe title',
      },
      'content',
      { execFile, fs: gitSymlinkFs },
    );
    expect(gitResult.success).toBe(false);
    expect(gitResult.summary).toMatch(/\.git/i);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('restores prior branch and deletes unpushed branch when a step fails before push, and keeps pushed branch on pr failure', async () => {
    const root = path.resolve('/workspace/repo');
    const fs = makeMockFs();
    const failingSteps: Array<{
      match: (file: string, args: readonly string[]) => boolean;
      pattern: RegExp;
      expectRestore: boolean;
      expectDelete: boolean;
    }> = [
      {
        match: (file, args) => file === 'git' && args[0] === 'rev-parse',
        pattern: /branch/i,
        expectRestore: false,
        expectDelete: false,
      },
      {
        match: (file, args) => file === 'git' && args[0] === 'checkout' && args[1] === '-b',
        pattern: /branch/i,
        expectRestore: false,
        expectDelete: false,
      },
      {
        match: (file, args) => file === 'git' && args[0] === 'add',
        pattern: /stage/i,
        expectRestore: true,
        expectDelete: true,
      },
      {
        match: (file, args) => file === 'git' && args[0] === 'commit',
        pattern: /commit|save/i,
        expectRestore: true,
        expectDelete: true,
      },
      {
        match: (file, args) => file === 'git' && args[0] === 'push',
        pattern: /push|upload/i,
        expectRestore: true,
        expectDelete: true,
      },
      {
        match: (file) => file === 'gh',
        pattern: /pull request/i,
        expectRestore: true,
        expectDelete: false,
      },
    ];

    for (const step of failingSteps) {
      const execFile = vi.fn<ExecFileRunner>((file, args) => {
        if (step.match(file, args)) {
          return Promise.reject(
            new Error('fatal: remote origin rejected\n    at Object.run (internal.js:99:1)'),
          );
        }
        if (file === 'git' && args[0] === 'rev-parse') {
          return Promise.resolve({ stdout: 'main\n', stderr: '' });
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

      const calls = execFile.mock.calls.map(([file, args]) => [file, args]);
      const restored = calls.some(
        ([file, args]) =>
          file === 'git' && Array.isArray(args) && args[0] === 'checkout' && args[1] === 'main',
      );
      const deleted = calls.some(
        ([file, args]) =>
          file === 'git' &&
          Array.isArray(args) &&
          args[0] === 'branch' &&
          args[1] === '-D' &&
          args[2] === '--' &&
          args[3] === 'talkterm/fail-test',
      );
      expect(restored).toBe(step.expectRestore);
      expect(deleted).toBe(step.expectDelete);
    }

    const writeFailFs = makeMockFs({
      writeFile: vi.fn(() => Promise.reject(new Error('disk full'))),
    });
    const writeFailExec = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: 'main\n', stderr: '' });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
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
        execFile: writeFailExec,
        fs: writeFailFs,
      },
    );
    expect(writeFailResult).toEqual({
      success: false,
      targetType: 'pull-request',
      location: 'talkterm/write-fail',
      summary: 'Could not write the output file inside your project folder.',
    });
    expect(writeFailExec.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['git', ['rev-parse', '--abbrev-ref', 'HEAD']],
      ['git', ['checkout', '-b', 'talkterm/write-fail']],
      ['git', ['checkout', 'main', '--']],
      ['git', ['branch', '-D', '--', 'talkterm/write-fail']],
    ]);
  });

  describe('in a real git repository', () => {
    let repo = '';
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
    const openPr = async (): Promise<boolean> => {
      const result = await executeWriteback(
        repo,
        { type: 'pull-request', repoPath: repo, branchName: 'talkterm/out', prTitle: 'Out' },
        'agent output',
      );
      return result.success;
    };
    const artifact = (): string => path.join(repo, 'talkterm-output.md');

    beforeEach(async () => {
      repo = await mkdtemp(path.join(os.tmpdir(), 'talkterm-pr-'));
      git('init', '--quiet', '--initial-branch=main');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.invalid');
      git('config', 'commit.gpgsign', 'false');
      git('config', 'core.autocrlf', 'false');
      git('commit', '--quiet', '--allow-empty', '--message=init');
    });

    afterEach(async () => {
      await rm(repo, { recursive: true, force: true });
    });

    it('leaves nothing staged or on disk when the commit fails', async () => {
      git('config', 'commit.gpgsign', 'true');
      git('config', 'gpg.program', 'talkterm-no-such-gpg');

      expect(await openPr()).toBe(false);
      expect(git('status', '--porcelain')).toBe('');
      expect(git('branch', '--format=%(refname:short)').trim()).toBe('main');
    });

    it.each([['the commit fails'], ['the push fails']])(
      "keeps the user's own uncommitted copy when %s",
      async (when) => {
        await writeFile(artifact(), 'my notes');
        if (when === 'the commit fails') {
          git('config', 'commit.gpgsign', 'true');
          git('config', 'gpg.program', 'talkterm-no-such-gpg');
        }

        // No `origin` remote exists, so the push always fails.
        expect(await openPr()).toBe(false);
        expect(await readFile(artifact(), 'utf-8')).toBe('my notes');
        expect(git('status', '--porcelain')).toBe('?? talkterm-output.md\n');
        expect(git('branch', '--show-current').trim()).toBe('main');
      },
    );
  });

  it('never writes, removes or restores a file it could not read first', async () => {
    const root = path.resolve('/workspace/repo');
    const fs = makeMockFs({ readFile: vi.fn(() => Promise.reject(new Error('EACCES'))) });
    const execFile = vi.fn<ExecFileRunner>(() => Promise.resolve({ stdout: 'main\n', stderr: '' }));

    const result = await executeWriteback(
      root,
      { type: 'pull-request', repoPath: root, branchName: 'talkterm/x', prTitle: 'X' },
      'content',
      { execFile, fs },
    );

    expect(result.success).toBe(false);
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });

  it('handles cleanup failures, empty detached SHA, and matching priorRef safely in finally', async () => {
    const root = path.resolve('/workspace/repo');
    const fs = makeMockFs();

    // Restore and branch -D both throw, primary commit error is still returned
    const cleanupFailExec = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: 'main\n', stderr: '' });
      }
      if (
        file === 'git' &&
        (args[0] === 'commit' ||
          (args[0] === 'checkout' && args[1] === 'main') ||
          args[0] === 'branch')
      ) {
        return Promise.reject(new Error('cleanup failure'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    const cleanupFailResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/cleanup-fail',
        prTitle: 'Cleanup fail',
      },
      'content',
      { execFile: cleanupFailExec, fs },
    );
    expect(cleanupFailResult.success).toBe(false);
    expect(cleanupFailResult.summary).toMatch(/commit/i);

    // Detached HEAD with empty SHA skips checkout restore
    const emptyShaExec = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return Promise.resolve({ stdout: 'HEAD\n', stderr: '' });
      }
      if (file === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return Promise.resolve({ stdout: '   \n', stderr: '' });
      }
      if (file === 'gh') {
        return Promise.resolve({ stdout: 'https://github.com/org/repo/pull/1\n', stderr: '' });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    const emptyShaResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/empty-sha',
        prTitle: 'Empty SHA',
      },
      'ok',
      { execFile: emptyShaExec, fs },
    );
    expect(emptyShaResult.success).toBe(true);
    expect(emptyShaExec.mock.calls.filter(([, args]) => args[0] === 'checkout')).toHaveLength(1);

    // Already on same branch name skips checkout restore
    const sameBranchExec = vi.fn<ExecFileRunner>((file, args) => {
      if (file === 'git' && args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: 'talkterm/same\n', stderr: '' });
      }
      if (file === 'gh') {
        return Promise.resolve({ stdout: 'https://github.com/org/repo/pull/2\n', stderr: '' });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });
    const sameBranchResult = await executeWriteback(
      root,
      {
        type: 'pull-request',
        repoPath: root,
        branchName: 'talkterm/same',
        prTitle: 'Same branch',
      },
      'ok',
      { execFile: sameBranchExec, fs },
    );
    expect(sameBranchResult.success).toBe(true);
    expect(sameBranchExec.mock.calls.filter(([, args]) => args[0] === 'checkout')).toHaveLength(1);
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
