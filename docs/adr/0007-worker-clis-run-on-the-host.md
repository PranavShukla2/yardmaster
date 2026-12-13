# 0007. Worker CLIs run on the host, confined by their own sandboxes

- Status: accepted (2026-12-13)
- Issue: #29 (the open question in CLAUDE.md §3)

## Context

CLAUDE.md asks whether each worker CLI can authenticate inside a Docker container (for example
with its config dir mounted read-only), and says not to hack around auth. What each CLI does,
checked on macOS on 2026-12-13 (folder listings and `--help` only; no credential was opened):

| CLI | Where its login lives | In a container |
| --- | --- | --- |
| Antigravity `agy` 1.5.30 | macOS Keychain | **No.** A Linux container can't read the Keychain. Copying the token out is the hack CLAUDE.md §2 forbids. |
| Codex CLI 0.177.4 | `~/.codex/auth.json`, a ChatGPT login that Codex refreshes (it keeps lock files next to it) | **Not safely.** Read-only breaks the refresh; read-write hands the container the user's live login. |
| OpenCode 1.19.6 | none for free `opencode/*-free` models | **Yes in principle.** It would need the binary and network in the image; not built yet. |
| Claude | Claude Code's own subagents (ADR 0006) | Not Yardmaster's to run. |

Each CLI already ships its own confinement:
- **Codex:** `--sandbox workspace-write`, Seatbelt on macOS, with `/tmp` and `$TMPDIR` excluded.
- **agy:** `--sandbox`, also Seatbelt, with no network.
- **OpenCode:** a session-only permission config with the shell denied.

## Decision

1. **Worker CLIs run on the host** in their task's worktree, never in a container. Yardmaster
   never mounts, copies or reads any CLI's credentials.
2. Each adapter turns on its CLI's own confinement, with the flags recorded in
   `packages/adapters/README.md`. These limits apply to every worker:
   - a wall-clock timeout;
   - a process-group kill (SIGTERM, then SIGKILL);
   - an environment that drops provider API keys (`workerEnv`);
   - the monitor's disk cap on the worktree.
3. **Acceptance commands** are where untrusted code from the worker actually runs. They run in
   Docker with memory, CPU and time caps whenever `isolation.image` is set, and on the host
   otherwise.
4. The dashboard's worker panel must show **"container isolation: unavailable"** for every CLI
   worker, so nobody mistakes a CLI's own sandbox for a container. That panel is part of #73.

Rejected:
- **Mounting config dirs into the container.** It fails for agy, and for Codex it either breaks
  refresh or exposes a live login.
- **Running workers in a VM.** Same auth problem, and much heavier for a local tool.

## Consequences

- Confinement differs by CLI, and so does its strength. agy's sandbox lets commands write to
  temp and cache dirs unless told otherwise; the adapter denies them per session (#106). The adapters README says what each one allows.
- Memory and CPU caps from `docker stats` apply to acceptance runs, not to the CLI process. The
  CLI is limited by time, process kill and disk only.
- OpenCode is the one candidate for a containerized worker later, since it needs no
  credentials. That would be a new issue, not part of M2.
