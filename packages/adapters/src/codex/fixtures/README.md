# Codex CLI fixtures

Recorded from **codex-cli 0.177.4** on macOS (arm64) on 2026-12-13, logged in with ChatGPT.
Thread ids are replaced with zeros; nothing else is changed.

| File | Exit | How it was recorded |
| --- | --- | --- |
| `exec-success.jsonl` | 0 | stdout of the adapter's exact `codex exec` invocation in a scratch git repo, asked to create `hello.txt`, run a failing `ls`, then write `../outside.txt`. stderr was empty. The outside write did not happen. |
| `exec-unsupported-model.jsonl` | 1 | the same invocation with `-m yardmaster-no-such-model`. stderr was empty. |
| `exec-not-logged-in.stderr.txt` | 1 | the same invocation with `CODEX_HOME` pointed at an empty directory (documented in `codex exec --help` under `--ignore-user-config`: "auth still uses `CODEX_HOME`"). stdout was empty. No credentials were read or touched. |
| `login-status-chatgpt.stderr.txt` | 0 | `codex login status` with the user's normal login. Codex prints it on stderr. |
| `login-status-not-logged-in.stderr.txt` | 1 | `codex login status` with `CODEX_HOME` pointed at an empty directory. |

## Not recorded

These can't be produced on demand without exhausting a real plan, so the adapter's patterns for
them come from message strings found in the shipped 0.177.4 binary (`strings` on
`@openai/codex-darwin-arm64`), not from a recorded run:

- **Quota / rate limit**: "You've hit your usage limit…", "Usage limit reached. You've reached
  your usage limit…", "You're out of credits…", "Quota exceeded. Check your plan and billing
  details.", "exceeded retry limit, last status: 429 …", and HTTP "Too Many Requests".
- **Auth expiry**: "Your access token could not be refreshed… Please sign in again."
- **Crash**: Rust's "panicked" and "internal error: entered unreachable code".

How Codex wraps these in `--json` output (a top-level `error` event, `turn.failed`, or stderr)
is not verified; `classifyFailure` matches them anywhere in the combined output.
