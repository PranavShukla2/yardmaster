# @yardmaster/adapters

One adapter per AI coding CLI. Each drives the CLI **only through its official headless mode**,
logged in by the user. Adapters never read, copy or forward a CLI's credentials
(CLAUDE.md §2).

## Adding an adapter

1. Install the CLI and log in yourself.
2. Run its `--help` (and read its docs) to confirm the non-interactive flags and output format.
   **Never write flags from memory** (CLAUDE.md §2.5).
3. Record real output for success, quota exhaustion, auth failure and a crash as fixtures under
   `src/<id>/fixtures/`, with anything token-like removed.
4. Implement `WorkerAdapter` (`src/adapter.ts`). Use `classifyByPatterns` with regexes taken
   from the recorded fixtures.
5. Add a row to the table below with the CLI version you verified against.

## Adapters

| Id | CLI | Verified version | Status |
| --- | --- | --- | --- |
| `fake` | none (scriptable test double) | n/a | ✅ tests only |
| `gemini` | Gemini CLI / Antigravity | not yet verified | 📋 #25 |
| `opencode` | OpenCode | not yet verified | 📋 #26 |
| `codex` | Codex CLI | not yet verified | 📋 #27 |
