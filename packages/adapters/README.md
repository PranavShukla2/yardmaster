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
| `antigravity` | Antigravity CLI (`agy`) | 1.5.30 (2026-12-13, macOS) | 🧪 #25 |
| `opencode` | OpenCode (`opencode run`) | 1.19.6 (2026-12-13) | 🧪 free models only, see below |
| `codex` | Codex CLI (`@openai/codex`) | 0.177.4 (2026-12-13) | 🧪 #27 |

Gemini CLI is not listed: since 2026 it no longer serves personal Google accounts ("This
client is no longer supported for Gemini Code Assist for individuals"). Google's replacement
for them is `agy`, which has a free plan with weekly and five-hour limits.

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

## OpenCode

```sh
printf '%s' "$PROMPT" | OPENCODE_CONFIG_CONTENT='<session config>' \
  OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1 \
  opencode run --pure --agent yardmaster --model <worker.model> \
    --format json --print-logs --log-level ERROR
```

Run in the task's worktree with the reduced environment from `workerEnv`. The prompt goes on
stdin. `--format json` events become log lines (agent text, `[tool] status: target`, errors);
`--print-logs --log-level ERROR` puts the real cause of OpenCode's generic "Unexpected server
error" on stderr. `--pure` skips external plugins from the user's config. `--auto` is never
passed.

**Confinement.** OpenCode has no OS sandbox, so its permission rules are the only fence. The
session config, passed only through `OPENCODE_CONFIG_CONTENT` (the user's
`~/.config/opencode` is never touched), defines a `yardmaster` agent whose rules start with
`"*": "deny"` and then allow `read` (except `.env` files), `edit` (covers write and patch),
`glob`, `grep` and `todowrite`. `external_directory` denies every path outside the worktree.
That includes OpenCode's `tool-output` dir, which OpenCode re-allows after user rules unless
that exact pattern is denied. The shell (`bash`), subagents, web tools, skills and questions are
denied explicitly. **The shell has to be denied:** OpenCode's path checks don't see shell
redirections, and in a recorded run `printf x > ../outside.txt` wrote outside the worktree even
with `external_directory: deny` (`src/opencode/fixtures/bash-allowed-escape.jsonl`). Yardmaster
runs the acceptance commands itself, so the worker doesn't need a shell. Checked live with this
adapter: the agent created and edited files in the worktree, and its writes to `../outside.txt`
and to an absolute path elsewhere were denied.

**"Ask" never hangs.** Without `--auto`, `opencode run` rejects every permission request that
would ask and prints `! permission requested: …; auto-rejecting` on stderr. The model sees a
failed tool call, and the run goes on.

**Free models only.** `model` is required for this worker (e.g.
`"opencode/deepseek-v4.1-flash-free"`). `opencode models opencode` lists the current free ids,
which end in `-free`; the list changes over time, and `yardmaster doctor` names today's when
the configured one is gone. Free models need no login. A paid provider would bill per token, so
doctor warns about any model that isn't free; Yardmaster never adds or reads provider keys.
OpenCode's docs say some free models are offered so their providers can collect feedback and
improve the model, so don't send code you can't share. Not yet handled: when a free limit is
hit, OpenCode retries with backoff before failing, so a run may end on Yardmaster's timeout
rather than as `quota`.

## `antigravity`: how agy is run

```sh
agy --input-format stream-json --output-format stream-json \
    --mode accept-edits --sandbox \
    --settings '{"toolPermission":"proceed-in-sandbox"}' \
    --disable-slash-commands --print-timeout <timeout>s [--model <slug>]
```

The prompt goes to stdin as `{"event":"user","message":{"content":"..."}}`, so it never
appears in argv. Why each flag ([headless docs](https://antigravity.google/docs/cli/headless),
[permissions](https://antigravity.google/docs/cli/permissions),
[sandbox](https://antigravity.google/docs/sandbox/)):

- `--mode accept-edits` approves file edits inside the workspace (the task's worktree). Edits
  anywhere else need approval, which headless mode can't ask for, so agy denies them.
- `--sandbox` with `toolPermission: proceed-in-sandbox` lets shell commands run without
  approval, but only inside agy's terminal sandbox (Seatbelt on macOS). Commands can write the
  worktree (not its `.git`), the temp dirs and tool caches such as `~/.cache` (narrowing that is #106); the rest of the
  home directory, including the repo checkout around the worktree, is off limits, and there is
  no network. Without this setting, headless mode denies every command, even `ls`.
- `--settings` applies to this session only and is never saved; the user's
  `~/.gemini/antigravity-cli/settings.json` is not touched. `--dangerously-skip-permissions`
  is never used.
- `--disable-slash-commands` keeps a prompt that starts with `/` from being run as a CLI command.
- agy exits 0 even when the turn ends in `ERROR` or a tool was denied. The adapter turns a run
  without a `SUCCESS` result into exit code 1; denied actions are logged, and the acceptance
  commands decide whether the work is done.

`detect()` runs `agy --version`, `agy login --status` (exit code only; its output names the
account) and `agy usage --json`. agy keeps its sign-in in the OS keychain, so it runs on the
host, not in a container. `GEMINI_API_KEY` is never passed to it, so it can't switch to
per-token billing. Recorded outputs and what they show: [`src/antigravity/fixtures`](src/antigravity/fixtures/README.md).
