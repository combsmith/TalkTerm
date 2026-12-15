# TalkTerm — Code Quality Tooling and Naming

Read this before changing lint, format, type-check or pre-commit configuration, or naming a new file, type, IPC channel, table or event. Moved verbatim from the former `CLAUDE.md` (sections 4, 5 and 6).

## 4. Pre-Commit — TalkTerm Configuration

The org-level AGENTS.md defines general pre-commit requirements. TalkTerm uses **Husky v9 + lint-staged v15**:

**Pre-commit hook** (`.husky/pre-commit`):
```bash
#!/usr/bin/env sh
npx lint-staged && npx tsc --noEmit && npx vitest related --run
```

**lint-staged configuration** (in `package.json`; the current command includes `--no-warn-ignored` so staged ESLint-ignored files do not trip `--max-warnings 0`):
```json
{
  "lint-staged": {
    "*.{ts,tsx}": ["eslint --fix --max-warnings 0 --no-warn-ignored", "prettier --write"],
    "*.{css,json,md}": ["prettier --write"]
  }
}
```

---

## 5. Code Quality Tooling

### ESLint (Flat Config) — Key Rules

| Rule | Why |
|------|-----|
| `@typescript-eslint/no-floating-promises` | The #1 async bug — forgotten `await` |
| `@typescript-eslint/strict-boolean-expressions` | Prevents truthy/falsy surprises with `""`, `0`, `null` |
| `@typescript-eslint/explicit-function-return-type` | Documents intent, catches type widening |
| `@typescript-eslint/no-unused-vars` | Dead code removal (with `_` prefix exceptions) |
| `import-x/order` | Consistent import ordering: builtin → external → internal → parent → sibling |
| React hooks rules | Enforce rules of hooks and exhaustive deps |

### Prettier
```json
{ "semi": true, "singleQuote": true, "trailingComma": "all", "printWidth": 100, "tabWidth": 2 }
```

### TypeScript
- `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `noImplicitOverride: true`

---

## 6. Naming Conventions

| Category | Convention | Example |
|----------|-----------|---------|
| Variables / functions | camelCase | `sessionId`, `startSession()` |
| Types / interfaces | PascalCase | `AgentBackend`, `SessionConfig` |
| React components | PascalCase | `AvatarCanvas`, `ActionCard` |
| Constants / enums | UPPER_SNAKE_CASE | `MAX_TURNS`, `AvatarState.SPEAKING` |
| General source files | kebab-case | `agent-backend.ts`, `session-store.ts` |
| React component files | PascalCase | `AvatarCanvas.tsx`, `ActionCard.tsx` |
| Test files | Co-located, `.test.ts` | `agent-backend.test.ts` next to source |
| IPC channels | `namespace:verb` | `agent:message`, `session:resume` |
| SQLite tables | snake_case, plural | `sessions`, `audit_entries` |
| SQLite columns | snake_case | `session_id`, `created_at` |
| Rive state inputs | camelCase | `isListening`, `isThinking` |
| Domain events | `context:past-tense` | `session:created`, `agent:error-classified` |
| Branded types | PascalCase | `SessionId`, `WorkspacePath`, `ApiKey` |
