# agy fixtures

Real output from the Antigravity CLI **1.5.30** on macOS, signed in with a free personal
Google account, recorded 2026-12-13. Each run used a throwaway git repo under `/tmp`. Paths
were rewritten to `/tmp/project` and `conversation_id` fields removed; nothing else changed.

| File | Recorded with | What it shows |
| --- | --- | --- |
| `success.stream.jsonl` | the adapter's flags, minus `--disable-slash-commands` | A clean run: one sandboxed `sleep 10`, final response `DONE`, status `SUCCESS`. |
| `sandboxed-run.stream.jsonl` + `.stderr.txt` | `AntigravityAdapter.run()` (exact adapter flags) | A file write and `node --version` inside the worktree succeed; a file-tool write to `../outside2.txt` is denied; the turn then ends early, and agy still reports `SUCCESS` and exits 0. The shell write `printf x > ../outside.txt` succeeded **only because the repo was under `/tmp`**, which agy's sandbox leaves writable (see below). |
| `command-denied.stream.jsonl` + `.stderr.txt` | `--mode accept-edits --sandbox`, no `--settings` | Without `toolPermission: proceed-in-sandbox`, even `ls` is auto-denied in headless mode, and agy still exits 0 with `SUCCESS`. |
| `usage.json` | `agy usage --json` | The quota buckets `detect()` reads (weekly and five-hour, as fractions left). |

## Not recorded

- **Quota exhaustion and signed-out runs.** The free quota was never used up, and signing out
  to record an auth failure would have needed the user to sign in again. The patterns in
  `classifyFailure` come from strings in the agy 1.5.30 binary instead: `Quota limit reached`,
  `Quota exhausted`, `RESOURCE_EXHAUSTED` / `429`, `Error: authentication required. Run '%s' to
  log in.`, and `not signed in; run '%s login' to sign in`. The headless docs also name the
  `authentication required` error. Replace them with recordings when one happens.
- **A `result` with a status other than `SUCCESS`.** The tests build that case inline.
- **`agy login --status`** prints the signed-in account's email, so it is not kept; `detect()`
  only uses its exit code (0 signed in, 1 not, per `agy login --help`).

## What the sandbox allows

While the `sandboxed-run` recording ran, agy's macOS Seatbelt profile was copied out of
`~/.gemini/sandbox/profiles/` (agy deletes it when the command ends). Commands could write to:
the workspace (except its `.git`), `/private/tmp`, `$TMPDIR`, and tool caches such as
`~/.cache`, `~/Library/Caches`, `~/.npm/_logs` and some of agy's own folders under
`~/.gemini/antigravity-cli`. Everything else under the home directory, including a worktree's
parent folders, is denied for reads and writes, and there is no network. Replaying the profile
with the `/tmp` rules swapped for a home-style parent shows `printf x > ../outside.txt` failing
with "Operation not permitted".
