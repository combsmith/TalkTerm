# TalkTerm

Desktop AI agent interface (Electron + React + TypeScript) that makes CLI-based agentic workflows
accessible to non-technical users through voice-enabled animated avatars, powered in-process by the
Claude Agent SDK.

## Architecture

TalkTerm follows Clean Architecture with strict process boundaries:

- **`src/shared/types/`** — Domain entities, value objects, domain events, and port interfaces
  (importable by both main and renderer processes).
- **`src/main/`** — Main process bounded contexts:
  - `agent/` — Agent backend abstraction, `ClaudeSdkBackend` anti-corruption layer, message router
  - `storage/` — SQLite persistence (`better-sqlite3` with `node:sqlite` fallback) and JSON config
    store (`electron-store`)
  - `security/` — Admin privilege check, `safeStorage` API key manager, and workspace trust scanner
  - `speech/` — Native streaming STT via `sherpa-onnx-node`
  - `ipc/` — Segregated IPC handlers (`agent:*`, `session:*`, `settings:*`, `audio:*`, etc.)
- **`src/preload/preload.ts`** — Narrow `contextBridge` exposing `window.electronAPI`.
- **`src/renderer/`** — React + Tailwind CSS UI featuring:
  - Animated avatar canvas (`@rive-app/react-canvas` with local WASM runtime and animated SVG fallback)
  - Web Speech API TTS and IPC-backed STT with barge-in support
  - Three-zone layout (`ActionPanel`, center avatar stage, `OutputPanel` display modes)
  - Structured question card stacks and confirm-plan approval overlays

See [AGENTS.md](AGENTS.md) and [`docs/`](docs/) for repository conventions and architecture rules.

## Prerequisites

- **Node.js:** `^22.22.2 || ^24.15.0` (Node 24 recommended)
- **npm:** bundled with Node.js
- **OS:** macOS, Windows, or Linux
- **Claude access:** Either an Anthropic API key (`sk-ant-api03-...`) or an active Claude Pro/Max
  subscription signed in via `claude login`

## First-Run Setup

1. Install dependencies and launch the app with `npm run dev`.
2. Verify administrator/elevated privileges on launch (required by the first-launch gate).
3. Choose **Claude Pro / Max Subscription** or enter an **Anthropic API Key** (stored encrypted via
   OS credential storage / Electron `safeStorage`).
4. Enter your profile name, choose a workspace folder (or skip to use a temporary workspace), and
   select your avatar persona.
5. Start talking or typing to your avatar — confirm-plan prompts appear before write or execute
   actions.

## Local Development Commands

- Install: `npm ci`
- Dev run: `npm run dev`
- Test: `npm test`
- Lint: `npm run lint`
- Typecheck: `npm run typecheck`
- Format check: `npm run format:check`
- Coverage: `npm run test:coverage`
- E2E (all specs in `test/e2e`, including Electron and live-Claude conversation tests): `npm run test:e2e`
- E2E (Electron suite): `npm run test:e2e:electron`
- Mutation testing: `npm run test:mutate`
- Package app: `npm run package`
- Build distributable: `npm run build`

> **Note:** On macOS/Linux CI without full lifecycle scripts, install with
> `npm ci --ignore-scripts && npm rebuild better-sqlite3`. Run `npm run build` before
> `npm run test:e2e` or `npm run test:e2e:electron` so `.vite/build/main.cjs` is generated. The
> default Playwright config runs all specs in `test/e2e` (live-Claude conversation tests require a
> signed-in Claude subscription unless skipped with `CI=true`). If running Playwright Chromium tests
> for the first time, run `npx playwright install chromium`.

## Required Environment Variables

TalkTerm requires **no** environment variables at build or dev time. Runtime Claude credentials are
configured through the in-app setup flow and encrypted via Electron `safeStorage`.

Optional environment variables:

- `ELECTRON_USER_DATA_DIR`: Overrides the directory used for SQLite database and config store paths
  during isolated E2E tests or local smoke runs (e.g., `/tmp/talkterm-dev-userdata`). It does not
  override Electron's `app.getPath('userData')`, which speech models still use.
- `ANTHROPIC_API_KEY`: Optional fallback API key when no key is stored in `safeStorage` and auth
  mode is `api-key` (e.g., `sk-ant-api03-...`). Never commit keys to the repository.
- `TALKTERM_DEBUG_SDK`: Set to `1` or `true` to enable verbose main-process Claude Agent SDK debug
  logs. Direct user prompts and environment variables/API keys are masked, but serialized system
  prompt content (including cross-session memory and workspace context) may still appear in console
  output — leave unset for sensitive sessions and review logs before sharing.
- `CI`: When set to `true`, skips live-Claude Electron E2E specs and prevents Playwright from
  reusing an existing dev server.

## License

TalkTerm is released under the [MIT License](LICENSE). See the LICENSE file for details.
