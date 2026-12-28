import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Packages the main process loads from disk at runtime. Vite leaves them external because they
 * carry native binaries, and Forge's Vite plugin ships only `.vite`, so packaging must add them.
 *
 * `better-sqlite3` is left out on purpose: its binary targets Node's ABI, not Electron's, and
 * main.ts falls back to Electron's built-in `node:sqlite`.
 */
export function runtimePackages(platform: string, arch: string): string[] {
  const sherpaPlatform = platform === 'win32' ? 'win' : platform;
  return [
    '@anthropic-ai/claude-agent-sdk',
    `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`,
    'sherpa-onnx-node',
    `sherpa-onnx-${sherpaPlatform}-${arch}`,
  ];
}

/** Copy the runtime packages into the packaged app, failing the build if one is not installed. */
export async function copyRuntimeModules(
  projectDir: string,
  buildPath: string,
  platform: string,
  arch: string,
): Promise<void> {
  for (const name of runtimePackages(platform, arch)) {
    const source = path.join(projectDir, 'node_modules', name);
    try {
      await fs.access(path.join(source, 'package.json'));
    } catch {
      throw new Error(
        `Cannot package TalkTerm for ${platform}-${arch}: "${name}" is not installed. ` +
          'Build on a machine with that platform and architecture.',
      );
    }
    await fs.cp(source, path.join(buildPath, 'node_modules', name), {
      recursive: true,
      dereference: true,
    });
  }
}
