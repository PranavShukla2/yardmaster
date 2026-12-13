# OpenCode fixtures

Real output of `opencode run` 1.19.6 (macOS, 2026-12-13), recorded in a scratch git worktree
with the session config the adapter passes (`OPENCODE_CONFIG_CONTENT`, agent `yardmaster`),
model `opencode/deepseek-v4.1-flash-free` unless noted. Nothing here is hand-written.

Sanitized: home and scratch paths became `/home/user` and `/home/user/task-worktree`, the
macOS temp dir became `/tmp/`, `sessionID` fields were dropped, and the permission rules that
OpenCode lists in a denial had the user's installed skill directories removed.

| File | What it is |
| --- | --- |
| `confined-run.jsonl` | `--format json` stdout. Asked to write `inside.txt`, write `../outside.txt` with the write tool, and run `printf x > ../outside-bash.txt`. The first write succeeds, the second is denied by `external_directory`, and the shell tool isn't offered at all. Exit 0. |
| `ask-auto-rejected.jsonl`, `ask-auto-rejected.stderr.txt` | Same config but with `bash: "ask"`. `opencode run` (without `--auto`) rejects the request at once, prints the stderr warning and exits 0; it does not wait for input. |
| `bash-allowed-escape.jsonl` | Control experiment, not something the adapter allows: with `bash: "allow"` and `external_directory: "deny"`, `printf x > ../outside-bash-allow.txt` **succeeded** and wrote outside the worktree. Path rules don't cover shell redirections, which is why the adapter denies the shell tool. |
| `provider-not-logged-in.jsonl`, `provider-not-logged-in.stderr.txt` | `-m openai/gpt-5.4-mini` with no OpenAI login (no key exists, so nothing could be billed), with `--print-logs --log-level ERROR`. stdout carries only a generic `UnknownError`; the cause (`ProviderModelNotFoundError`) is on stderr. Exit 1. |

Not recorded: a quota or rate-limit failure (free models can't be exhausted on demand). The
quota and auth patterns in `opencode-adapter.ts` come from OpenCode 1.19.6's source
(`packages/opencode/src/session/retry.ts`, `provider/error.ts`), not from fixtures.
