/**
 * Launches the packaged app from outside the repository and checks that it can load the modules
 * it needs at runtime. Running it in place would let Node find the repo's own node_modules.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron } from '@playwright/test';

const target = `TalkTerm-${process.platform}-${process.arch}`;
const packaged = path.resolve('out', target);
const executable =
  process.platform === 'darwin'
    ? path.join('TalkTerm.app', 'Contents', 'MacOS', 'TalkTerm')
    : process.platform === 'win32'
      ? 'TalkTerm.exe'
      : 'TalkTerm';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-package-')));
let app;
try {
  const copy = path.join(temp, target);
  fs.cpSync(packaged, copy, { recursive: true, verbatimSymlinks: true });
  app = await _electron.launch({
    executablePath: path.join(copy, executable),
    args: [`--user-data-dir=${path.join(temp, 'profile')}`],
    timeout: 60_000,
  });

  const { claudeBinary } = await app.evaluate(({ app: electronApp }) => {
    const nodePath = process.getBuiltinModule('node:path');
    const { createRequire } = process.getBuiltinModule('node:module');
    const load = createRequire(
      nodePath.join(electronApp.getAppPath(), '.vite', 'build', 'main.cjs'),
    );
    if (typeof load('sherpa-onnx-node').OnlineRecognizer !== 'function') {
      throw new Error('sherpa-onnx-node did not load');
    }
    if (typeof load('@anthropic-ai/claude-agent-sdk').query !== 'function') {
      throw new Error('claude-agent-sdk did not load');
    }
    const native = load.resolve(
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`,
    );
    return {
      claudeBinary: nodePath.join(
        nodePath.dirname(native),
        process.platform === 'win32' ? 'claude.exe' : 'claude',
      ),
    };
  });
  const version = execFileSync(claudeBinary, ['--version'], { encoding: 'utf-8', timeout: 60_000 });

  const window = await app.firstWindow();
  await window.getByText('Get Started').first().waitFor({ timeout: 30_000 });
  console.log(`Packaged app is runnable (${target}, agent ${version.trim()})`);
} finally {
  await app?.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
