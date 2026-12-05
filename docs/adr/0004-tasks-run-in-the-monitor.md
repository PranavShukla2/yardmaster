# 0004. Tasks run in the monitor daemon; the MCP server is a thin client

- Status: accepted (maintainer decision, 2026-12-05)
- Issue: #42

## Context

Claude Code starts an MCP server per session over stdio and stops it when the session ends.
Tasks can run for many minutes, the dashboard has to see them, and the work must survive
closing Claude Code or reconnecting from a phone via Remote Control.

## Decision

The long-running **monitor daemon** (`yardmaster up`) owns the task queue: it runs every attempt
through `TaskRunner`, enforces caps and streams events. The **MCP server** holds no task state.
Each tool call becomes a request to the monitor's loopback REST API.

## Consequences

- Tasks keep running when Claude Code exits. Reopening a session simply asks the monitor again.
- The dashboard, the MCP server and hook scripts all talk to one process, so there is one
  source of truth (the SQLite store) and one event stream.
- `yardmaster up` must be running before delegating. MCP tools that can't reach the monitor say
  so and tell the user to run `yardmaster up` (M6 adds `yardmaster doctor` to check).
- Build order changes: the monitor's queue and API (M4) come before the MCP tools (M3).
- The monitor's API can create, accept and cancel tasks, so it binds to loopback unless
  `monitor.allow_remote` is set (already enforced by the config schema).
