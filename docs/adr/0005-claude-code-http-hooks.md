# 0005. Claude Code hooks use the built-in HTTP hook type

- Status: accepted
- Date: 2026-12-05
- Issue: #46

## Context

The dashboard should show the work Claude Code's own subagents do (CLAUDE.md §2.2), not only
the tasks delegated to other CLIs. Claude Code reports this through hooks. The roadmap assumed
hook *scripts* that POST to the monitor.

## Decision

Use Claude Code's built-in `type: "http"` hooks (documented in the
[hooks reference](https://code.claude.com/docs/en/hooks)). Claude Code POSTs each event's JSON
straight to `POST /api/hooks/claude-code` on the monitor. `hooks/claude-code-settings.json` holds
the config, and `yardmaster init` installs it only with consent.

Scripts were rejected:

- They need a runtime on every machine (`curl`, `node`) and per-OS quoting.
- A buggy script that exits 2 would *block* Claude on `Stop` or `SubagentStop`.
- With HTTP hooks, failures and timeouts are non-blocking by default, and an empty 2xx reply
  carries no decision.

## Consequences

- No shell code runs on hook events, so there's nothing to install or keep portable.
- The receiver keeps only identity fields (event, session, agent id and type, tool name), never
  prompts, tool inputs or outputs. That keeps secrets and code out of the monitor.
- The settings carry a fixed monitor URL. `yardmaster init` writes it from the configured port.
- An organization that sets `allowedHttpHookUrls` must allow the loopback URL.
