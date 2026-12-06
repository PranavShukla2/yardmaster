# Claude Code hooks → Yardmaster monitor

[`claude-code-settings.json`](claude-code-settings.json) is a Claude Code `hooks` block. It
reports session and subagent activity to the Yardmaster monitor, so the dashboard can show what
Claude Code's own subagents are doing next to the tasks delegated to other CLIs.

**Nothing installs it automatically.** `yardmaster init` offers to add these hooks to
`.claude/settings.local.json` (just you, this project), and asks for your consent first. It keeps
every hook you already have and never adds ours twice. You can also copy the `hooks` block by
hand, into that file or into `.claude/settings.json` (shared with the project).

## What it does

It uses Claude Code's built-in `type: "http"` hooks, so there are no scripts to run. Claude Code
POSTs each event's JSON to `http://127.0.0.1:4317/api/hooks/claude-code`. The hooks fire on:

- `SessionStart`
- `SubagentStart`
- `SubagentStop`
- `Stop`
- `SessionEnd`

Why it can't get in Claude's way, per the
[hooks reference](https://code.claude.com/docs/en/hooks):

- The monitor always answers with an empty `204`. An empty 2xx is plain success: it carries no
  decision.
- If the monitor is down or slow, the failure is non-blocking and the session carries on. The
  config sets no `onFailure: "block"`.
- Each hook has a 5 s `timeout`, instead of the 600 s default.

## What the monitor keeps

Only `hook_event_name`, `session_id`, `agent_id`, `agent_type` and `tool_name` are kept, as a
`claude.hook` event on the dashboard stream. Prompts, transcripts, tool inputs and outputs, and
`last_assistant_message` are dropped on arrival and never stored or logged. The endpoint sits
behind the same loopback Host/Origin guard as the rest of the monitor API.

## Status

🧪 The receiver is tested against payloads shaped like the ones in the hooks reference. It has
not yet been checked end to end against a live Claude Code session; that happens with
`yardmaster up` (M6). If your monitor uses a port other than 4317, change the `url`s to match.
