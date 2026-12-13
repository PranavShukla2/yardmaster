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
| `codex` | Codex CLI (`@openai/codex`) | 0.177.4 (2026-12-13) | 🧪 #27 |

## Codex

Each run is one `codex exec` call in the task's worktree, with the prompt on stdin:

```sh
codex exec --sandbox workspace-write \
  -c sandbox_workspace_write.exclude_slash_tmp=true \
  -c sandbox_workspace_write.exclude_tmpdir_env_var=true \
  -c 'approval_policy="never"' \
  --ephemeral --json --color never [-m <model>] -C <worktree> -
```

- `--sandbox workspace-write` lets Codex write only inside the worktree (CLAUDE.md §2.7).
- The two `exclude_*` keys are needed because workspace-write also allows `/tmp` and `$TMPDIR`
  by default. With worktrees under `/tmp`, Codex wrote `../outside.txt` without them; with them
  the write was denied ("operation not permitted").
- `approval_policy="never"`: nobody is there to approve a command, so a blocked command fails
  back to the model instead of waiting. Without it Codex prints an approvals warning on stderr.
- `-c` is labelled deprecated in 0.177.4's help, but `codex exec` has no dedicated flag for these
  three settings (`codex exec --help` lists none). `-c` changes only this call:
  Yardmaster never edits `~/.codex/config.toml`.
- `--ephemeral` keeps runs out of the user's session history; `--json` gives the JSONL events the
  adapter turns into log lines; `-m` is passed only when the worker sets `model`.
- Codex uses the ChatGPT login the user made with `codex`. `OPENAI_API_KEY` and `CODEX_API_KEY`
  never reach it (only `CODEX_HOME` is passed through), and `detect()` reports a Codex logged
  in with anything other than ChatGPT as not usable, since an API key bills per token.

Recorded output and where each failure pattern came from: [`src/codex/fixtures`](src/codex/fixtures/README.md).
