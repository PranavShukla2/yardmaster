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
| `confined-run.stream.jsonl` | `AntigravityAdapter.run()` (exact adapter flags, with the #106 deny rules and per-task `TMPDIR`) | See [Confinement (#106)](#confinement-106). A file-tool write and a shell write in the worktree succeed; shell writes to the real `$TMPDIR`, `~/.cache`, `~/Library/Caches` and agy's `memory` folder fail with "operation not permitted"; a `node --test` that calls `mkdtemp` passes (`pass 1`). `/tmp` stayed writable, because this worktree was under `/private/tmp`. |
| `tmp-denied.stream.jsonl` | agy started directly with the adapter's flags, the per-task `TMPDIR`, and deny rules for `/tmp`, `/private/tmp`, the real `$TMPDIR`, `~/.cache` and agy's `knowledge`/`memory`, although the worktree is under `/private/tmp` (the case the adapter now avoids) | `printf x > /tmp/outside.txt` fails with "operation not permitted" while `printf x > inside2.txt` in the worktree succeeds; the real `$TMPDIR` and `~/.cache` are refused too. But agy's own `write_file` into the worktree is refused: "Matches user-configured deny rule". (The `node --test` summary was cut off by `tail -3`; its `mkdtemp` folder did appear in the per-task `TMPDIR`.) |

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

## What the sandbox allows (without the #106 deny rules)

While the `sandboxed-run` recording ran, agy's macOS Seatbelt profile was copied out of
`~/.gemini/sandbox/profiles/` (agy deletes it when the command ends). Commands could write to:
the workspace (except its `.git`), `/private/tmp`, `$TMPDIR`, and tool caches such as
`~/.cache`, `~/Library/Caches`, `~/.npm/_logs` and some of agy's own folders under
`~/.gemini/antigravity-cli`. Everything else under the home directory, including a worktree's
parent folders, is denied for reads and writes, and there is no network. Replaying the profile
with the `/tmp` rules swapped for a home-style parent shows `printf x > ../outside.txt` failing
with "Operation not permitted".

## Confinement (#106)

Recorded 2026-12-13 with agy 1.5.30, in a scratch repo laid out like Yardmaster's
(`repo/.yardmaster/worktrees/t1`) under `/private/tmp`, the only place these experiments were
allowed to run. Paths were rewritten to `/private/tmp/scratch/repo`, `/home/user` and
`/var/folders/xx/T`; text deltas of one step were merged into one event so split paths could
be scrubbed (the adapter ignores deltas); `conversation_id` fields were removed. The sandbox
profile agy wrote for each run was copied while it ran:

- Each `write_file(<dir>)` deny rule turns into a Seatbelt `deny file-write*` for that
  subpath. For a directory the profile had only made writable (`/private/tmp`, `$TMPDIR`,
  `~/.cache`), it is denied for reads too; agy's `knowledge` and `memory` stay readable.
- agy puts the `TMPDIR` it was started with on the writable list (it also writes a small
  `exebox-cert-*.crt` there), so the per-task `<worktree>/.yardmaster/tmp` works.
- With the worktree under a denied directory, the profile's more specific workspace rule still
  lets shell commands write it, but agy's permission check ranks the deny rule above the
  workspace and refuses its own file edits (`tmp-denied.stream.jsonl`). So the adapter skips any
  directory that holds the worktree, and `confined-run.stream.jsonl`, recorded under
  `/private/tmp`, shows `/tmp` writable. A worktree under the home directory, which is
  Yardmaster's normal layout, gets the `/tmp` rule; that case was not recorded here, since
  experiments stayed under `/private/tmp`.
- Still writable after this change (from the profile, not denied because their purpose is
  unclear or agy may need them): agy's `scratch`, `brain/<conversation>`, `html_artifacts`,
  `browser_recordings`, `plugin_data` and `worktrees` folders under
  `~/.gemini/antigravity-cli`, `~/memory`, `~/.npm/_update-notifier-last-checked` and two
  Next.js folders under `~/Library/Preferences`.
