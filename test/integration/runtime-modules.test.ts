import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyRuntimeModules, runtimePackages } from '../../scripts/runtime-modules';

describe('runtime modules for packaging', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-runtime-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const install = (name: string): void => {
    const dir = path.join(root, 'project', 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  };

  it('selects the native packages for the target, using sherpa-onnx Windows naming', () => {
    expect(runtimePackages('win32', 'x64')).toEqual([
      '@anthropic-ai/claude-agent-sdk',
      '@anthropic-ai/claude-agent-sdk-win32-x64',
      'sherpa-onnx-node',
      'sherpa-onnx-win-x64',
    ]);
    expect(runtimePackages('darwin', 'arm64')).toContain('sherpa-onnx-darwin-arm64');
  });

  it('copies every runtime package into the build', async () => {
    const names = runtimePackages('darwin', 'arm64');
    names.forEach(install);
    const build = path.join(root, 'build');

    await copyRuntimeModules(path.join(root, 'project'), build, 'darwin', 'arm64');

    for (const name of names) {
      expect(fs.existsSync(path.join(build, 'node_modules', name, 'package.json')), name).toBe(
        true,
      );
    }
  });

  it('fails the build when a native package for the target is missing', async () => {
    runtimePackages('darwin', 'arm64').forEach(install);

    await expect(
      copyRuntimeModules(path.join(root, 'project'), path.join(root, 'build'), 'darwin', 'x64'),
    ).rejects.toThrow('"@anthropic-ai/claude-agent-sdk-darwin-x64" is not installed');
  });
});
