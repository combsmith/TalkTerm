# TalkTerm — Architecture Rules

Read this before adding, moving or importing between files under `src/`. Moved verbatim from the former `CLAUDE.md` (sections 2, 3, 7 and 10).

## 2. Clean Architecture — TalkTerm Layers

Dependencies point inward. Inner layers never import from outer layers.

```
src/
  shared/types/              DOMAIN LAYER (entities, value objects, domain events)
    ├── domain/              Aggregate roots, value objects, domain events
    ├── ports/               Repository and service interfaces (ports)
    └── ...                  Shared type definitions

  main/                      APPLICATION + INFRASTRUCTURE LAYER
    ├── agent/               Use case: agent session management
    │   ├── agent-backend.ts          Port (interface)
    │   ├── claude-sdk-backend.ts     Adapter (SDK implementation)
    │   └── agent-message-router.ts   Use case orchestration
    ├── storage/             Infrastructure: persistence adapters
    │   ├── sqlite-session-repository.ts   Implements SessionRepository
    │   ├── sqlite-audit-repository.ts     Implements AuditRepository
    │   └── electron-config-store.ts       Implements ConfigStore
    ├── security/            Infrastructure: credential management
    ├── ipc/                 Infrastructure: IPC handler adapters
    └── main.ts              Composition root (wires everything)

  renderer/                  PRESENTATION LAYER
    ├── components/          React UI components
    ├── hooks/               React hooks (consume preload bridge)
    ├── context/             State management (useReducer)
    └── speech/              STT/TTS abstraction implementations

  preload/                   GATEWAY (Electron contextBridge)
    └── preload.ts           Exposes main process ports to renderer
```

### Import Rules (Enforced)

- `shared/` imports **nothing** from `main/` or `renderer/`
- `main/` imports from `shared/` only — never from `renderer/`
- `renderer/` imports from `shared/` only — never from `main/`
- `preload/` imports from `shared/` only
- Only `claude-sdk-backend.ts` may import `@anthropic-ai/claude-agent-sdk`
- Only `web-speech-*.ts` files may use Web Speech API directly
- Only `src/main/storage/` files may import `better-sqlite3` or `electron-store`

---

## 3. DDD — TalkTerm Bounded Contexts

The org-level AGENTS.md defines general DDD principles. This section maps them to TalkTerm's specific bounded contexts.

| Context | Directory | Responsibility | Aggregate Root |
|---------|-----------|---------------|----------------|
| **Agent** | `main/agent/` | Session lifecycle, message routing, backend abstraction | `AgentSession` |
| **Storage** | `main/storage/` | Session persistence, audit trail, config | `Session` |
| **Security** | `main/security/` | API key lifecycle, admin privilege check | `ApiKeyState` |
| **Voice** | `renderer/speech/` | STT/TTS pipeline, barge-in state machine | `VoiceSession` |
| **Avatar** | `renderer/components/avatar/` | Animation state machine, persona mapping | `AvatarState` |
| **Overlay** | `renderer/components/overlay/` + `display/` | Action cards, output panels, display modes | `OverlayStack` |

### Anti-Corruption Layer

The Claude Agent SDK's message types are external — do not let them leak into domain code. Map SDK messages to domain events at the boundary (`claude-sdk-backend.ts`).

### Dependency Injection

**Manual constructor injection** in `main.ts` — no DI frameworks (TSyringe, InversifyJS, etc.). Manual wiring is simpler, fully type-safe, and sufficient for this project's ~7 components.

---

## 7. Architectural Boundaries (Hard Rules)

These are **non-negotiable** — any violation must be fixed before merge:

1. **Process boundary:** Main process NEVER imports from `src/renderer/`. Renderer NEVER imports from `src/main/`. Both import from `src/shared/types/` only.
2. **SDK isolation:** Only `claude-sdk-backend.ts` imports `@anthropic-ai/claude-agent-sdk`.
3. **Speech isolation:** Only `web-speech-stt.ts` and `web-speech-tts.ts` use Web Speech API.
4. **Storage isolation:** Only `src/main/storage/` imports `better-sqlite3` or `electron-store`.
5. **Error pipeline:** ALL errors route through the avatar conversation layer. No raw errors, stack traces, error codes, or API error text in the UI. Ever.
6. **Audit trail:** ALL agent actions logged. Logging is never skipped.
7. **State management:** `useReducer` via context for app state. No `useState` for complex state. Action names follow `domain:verb` pattern.
8. **No barrel files:** Import directly from source files. No `index.ts` re-exports.

---

## 10. File Organization Rules

- Feature-based organization in renderer: `avatar/`, `overlay/`, `voice/`, `session/`, `display/`, `setup/`
- Concern-based organization in main: `agent/`, `storage/`, `security/`, `ipc/`
- Shared types in `src/shared/types/` — the ONLY code importable by both processes
- Domain objects in `src/shared/types/domain/` — aggregate roots, value objects, events
- Port interfaces in `src/shared/types/ports/` — repository and service contracts
- Tests co-located next to source files with `.test.ts` suffix
- Integration tests in `test/integration/`
- E2E tests in `test/e2e/`
