# TalkTerm — Story Implementation Protocol

Read this before implementing a story from `_bmad-output/planning-artifacts/epics.md` or marking one done. Moved verbatim from the former `CLAUDE.md` (section 8).

## 8. Story Implementation Protocol

When implementing any story, follow this exact sequence:

1. **Read the story** from `_bmad-output/planning-artifacts/epics.md`
2. **Read referenced FRs** from the PRD for full context
3. **Read architecture decisions** relevant to the story
4. **Read UX design specs** for any UI components in the story
5. **Write failing tests** for each acceptance criterion (Red)
6. **Implement minimum code** to pass each test (Green)
7. **Refactor** while keeping tests green
8. **Verify pre-commit passes** before committing
9. **Run full test suite** to catch regressions

### Story Completion Checklist

Before marking a story as done:

- [ ] All acceptance criteria have corresponding tests
- [ ] All tests pass
- [ ] Pre-commit hook passes (lint + format + type check + related tests)
- [ ] Coverage meets 90% threshold (branch, function, line, statement)
- [ ] Mutation testing run on changed files — surviving mutants investigated
- [ ] No `any` types introduced
- [ ] No `// @ts-ignore` or `// eslint-disable` without documented justification
- [ ] Domain objects use branded types for IDs
- [ ] Repository interfaces used (not direct DB access in use cases)
- [ ] Errors routed through error pipeline (no raw errors in UI)
- [ ] IPC channels follow `namespace:verb` naming
- [ ] New files follow naming conventions
- [ ] Imports follow the architectural boundary rules
