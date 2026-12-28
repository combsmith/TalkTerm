import type { ForgeConfig } from '@electron-forge/shared-types';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { MakerZIP } from '@electron-forge/maker-zip';
import { copyRuntimeModules } from './scripts/runtime-modules';

const config: ForgeConfig = {
  packagerConfig: {
    name: 'TalkTerm',
    appBundleId: 'com.combsmith.talkterm',
    appCategoryType: 'public.app-category.productivity',
    // Ship the BMAD agent definitions (analyst persona + config) alongside the app so the
    // backend can load them from process.resourcesPath regardless of the launch directory.
    extraResource: ['_bmad'],
  },
  // Only MakerZIP is currently installed in devDependencies. Platform-native installers
  // should be added here for CI release builds once maker dependencies and code-signing
  // secrets are configured:
  //   - macOS: @electron-forge/maker-dmg (requires Developer ID cert + notarization)
  //   - Windows: @electron-forge/maker-squirrel (requires Authenticode signing cert)
  //   - Linux: @electron-forge/maker-deb
  makers: [new MakerZIP({}, ['darwin', 'linux', 'win32'])],
  hooks: {
    packageAfterCopy: async (_config, buildPath, _electronVersion, platform, arch) => {
      await copyRuntimeModules(import.meta.dirname, buildPath, platform, arch);
    },
  },
  plugins: [
    new VitePlugin({
      build: [
        {
          entry: 'src/main/main.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/preload/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
  ],
};

export default config;
