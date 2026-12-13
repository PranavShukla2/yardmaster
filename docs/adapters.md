# Adapters: how Yardmaster drives worker CLIs

An adapter connects one AI coding CLI to Yardmaster. It starts the CLI in a task's worktree,
streams the CLI's output as log lines, and says why a run failed. The code lives in
[`packages/adapters`](../packages/adapters). Its [README](../packages/adapters/README.md) has
the exact invocation for each CLI, and [compliance.md](compliance.md) has each provider's terms.

## The interface

```ts
interface WorkerAdapter {
  id: string;                                   // matches a worker id in yardmaster.config.json
  detect(): Promise<WorkerHealth>;              // installed? version? logged in? a hint if not
  run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent>;
  classifyFailure(output: string, exitCode: number | null): FailureKind;
}
```

- **`detect()`** must not change anything. `yardmaster doctor` and the monitor's worker list
  call it. It returns `installed`, `version`, `authenticated` (`true`, `false` or `"unknown"`),
  and an optional `hint`. The hint is the next step for the user, e.g. "run `agy` once and sign
  in", or a warning that a model isn't free.
- **`run()`** gets the task id, the worktree (`cwd`), the full prompt (with earlier feedback)
  and the time budget.
  - It yields `log` events and then **exactly one `exit` event**.
  - Aborting the signal must stop the CLI and still end with an `exit`.
  - Throwing counts as an adapter bug, and the runtime treats it as a crash.
- **`classifyFailure()`** decides what happens next. It looks at the output tail and the exit
  code; `null` means the run was killed.

| Kind | What the runner does |
| --- | --- |
| `quota` | `quota_exhausted`, then re-queued on the next worker in the fallback chain (or failed if the chain is empty) |
| `timeout` | `cap_exceeded`: the time budget ran out |
| `auth` | failed, with "log in to its CLI yourself"; Yardmaster never handles credentials |
| `crash`, `unknown` | failed, with the output tail |

Use `classifyByPatterns(output, exitCode, { quota, auth, crash })`. It returns `timeout` for a
null exit code, then the first matching regex, checked in the order quota, auth, crash.

## Shared building blocks

They are all in `src/cli-process.ts`:

- **`runCli(invocation, signal)`**
  - It starts the CLI **without a shell**, so prompt text is never parsed as code. The prompt
    goes on stdin, never in argv.
  - It yields one `log` per line.
  - On abort or timeout it kills the whole process group, including the CLI's children: first
    SIGTERM, then SIGKILL after 2 s. It still yields an `exit` with code `null`.
  - A missing binary ends with exit code 127 and a stderr line saying why.
- **`workerEnv()`** is the environment every worker gets. It keeps PATH, HOME, USER,
  LOGNAME, SHELL, the locale, TERM, TMPDIR and the XDG dirs: enough to find the binary and the user's own login.
  It drops everything else, including provider API keys such as `OPENAI_API_KEY` and
  `GEMINI_API_KEY`. That way a CLI can't silently switch from the user's account to per-token
  billing, and Yardmaster's own environment never reaches a worker.
- **`runQuick(command, args)`** is for short, read-only checks in `detect()`, such as
  `--version` or a login-status command. Use only exit codes when the output names the account.

## Keeping writes inside the worktree

CLAUDE.md §2.7 says a worker may write only inside its own worktree. Worker CLIs run on the
host, not in a container, because their logins can't safely go into one (ADR 0007). So each
adapter must switch on its CLI's own confinement and prove it with a recorded run:

| Adapter | Confinement | Evidence |
| --- | --- | --- |
| `codex` | `--sandbox workspace-write` (Seatbelt on macOS) with `/tmp` and `$TMPDIR` excluded | a write to `../outside.txt` fails |
| `opencode` | a session-only agent: read, search and edit only; shell denied; every path outside the worktree denied | `confined-run.jsonl`; `bash-allowed-escape.jsonl` shows why the shell is denied |
| `antigravity` | `--mode accept-edits --sandbox` with `toolPermission: proceed-in-sandbox` (Seatbelt, no network), session-only `write_file` deny rules for `/tmp`, `$TMPDIR`, tool caches and agy's memory, and a per-task `TMPDIR` in the worktree | edits outside the worktree are denied; `confined-run.stream.jsonl` and `tmp-denied.stream.jsonl` show temp, cache and memory writes refused. A directory that holds the worktree stays writable, so a repo under `/tmp` keeps `/tmp` |

Acceptance commands are the step that actually runs the worker's code. They use Docker with
memory, CPU and time caps whenever `isolation.image` is set.

## Verified versions

All verified on 2026-12-13 on macOS:

| Id | CLI | Version | Login |
| --- | --- | --- | --- |
| `codex` | Codex CLI | 0.177.4 | Sign in with ChatGPT |
| `opencode` | OpenCode | 1.19.6 | none (free `opencode/*-free` models) |
| `antigravity` | Antigravity CLI (`agy`) | 1.5.30 | personal Google account |
| `fake` | built-in test double | n/a | n/a |

The Gemini CLI isn't supported: it no longer serves personal Google accounts, and `agy` is
Google's replacement.

## Adding an adapter

1. **Install and log in yourself.** Choose an account login, never an API key, unless the user
   explicitly wants per-token billing.
2. **Read `--help` and the docs.** Find the headless flags, the output format and the
   sandbox or permission options. Never write flags from memory (CLAUDE.md §2.5).
3. **Record real runs** under `src/<id>/fixtures/`:
   - a success;
   - a failure for each kind you can trigger;
   - a write outside the worktree being refused.

   Replace home paths with `/home/user` and remove anything token-like or account-identifying.
   Say in the fixtures README which patterns were **not** recorded and where they came from.
4. **Write the output renderer** (e.g. `events.ts`). It turns the CLI's JSON events into
   readable log lines, and lines it can't parse pass through unchanged. Test it against the
   fixtures.
5. **Write the adapter:**
   - build the invocation with `runCli` and `workerEnv`;
   - apply the confinement settings for this session only, never by editing the user's config;
   - write `detect()` and `classifyFailure()`.

   Test the arguments, the environment and every failure kind.
6. **Register it** in `packages/cli/src/adapters.ts`. Document the invocation and the verified
   version in the adapters README and the README status table, and add the provider to
   [compliance.md](compliance.md).
7. **Mark it 🧪** until a real task has gone through `yardmaster up` with it.

## Testing without a real CLI

The `fake` adapter is a scriptable stand-in for all runtime and monitor tests. It is configured
per run to print lines, exit with a code, hang, or report quota or auth failures. Real CLIs are
never called in CI, so tests use recorded fixtures and injected runners instead.
