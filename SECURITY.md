# Security policy

## Supported versions

Yardmaster has not had a release yet. Security fixes go to `main`; once releases start, the
latest minor version is supported.

## Reporting a vulnerability

**Please do not open a public issue.** Report it privately through GitHub:
[Security → Report a vulnerability](https://github.com/PranavShukla2/yardmaster/security/advisories/new).

Include what you found, how to reproduce it, and the impact you expect. You should get an
acknowledgement within 7 days and a status update at least every 14 days until it is resolved.

## What is in scope

Yardmaster runs code written by AI models on your machine, so these matter most:

- A worker process writing, or reading secrets, **outside its own worktree** or container.
- A way around resource caps (memory, CPU, disk, wall-clock time) or the monitor's kill path.
- Credentials or tokens from any provider (Claude, Gemini, OpenAI, …) being read, logged, sent
  to the dashboard, or forwarded anywhere. Yardmaster must never touch them (CLAUDE.md §2).
- Log or dashboard output that fails to redact something that looks like a key or token.
- The monitor's REST/WebSocket API being reachable from other machines without consent.

Bugs in the third-party CLIs themselves should go to their maintainers.
