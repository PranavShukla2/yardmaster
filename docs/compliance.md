# Compliance: how Yardmaster uses each provider

Yardmaster drives other companies' AI tools, so it has to stay inside each provider's terms.
This page records, for each provider:

- how you log in;
- exactly what Yardmaster runs;
- what it never touches;
- what you pay;
- where the rules come from.

The hard rules are in [CLAUDE.md §2](../CLAUDE.md). In short:

- Yardmaster never reads, copies or forwards anyone's credentials.
- Each provider is used only through its own official client, logged in by you.
- Nothing is billed per token unless you deliberately set that up.

This is a reading of public terms as of **2026-12-13**, not legal advice. Terms change: check
the linked sources before relying on this, and open an issue if something here is out of date.

## Rules that apply to every worker

- **Credentials:** Yardmaster never opens a credential file or keychain entry. Each CLI logs
  in through its own flow and keeps its own login. Health checks use exit codes. For example,
  `agy login --status` prints the account name, so only its exit code is read.
- **API keys:** workers run with a reduced environment (`workerEnv` in
  `packages/adapters/src/cli-process.ts`). Provider API keys such as `OPENAI_API_KEY` and
  `GEMINI_API_KEY` are dropped, so a CLI can't quietly switch from your account to per-token
  billing.
- **Your config files:** never edited. Per-run settings go through each CLI's session-only
  mechanism: agy's `--settings`, OpenCode's `OPENCODE_CONFIG_CONTENT`, and Codex's `-c`
  overrides.
- **Single user:** Yardmaster is local and single-user. It never shares, pools or resells one
  person's account across users.
- **Secrets in output:** logs and the dashboard redact anything that looks like a key or token
  (`packages/core/src/redact.ts`).
- **Where workers run:** on your machine, in their task's worktree, confined by the CLI's own
  sandbox (ADR 0007).

## Anthropic: Claude Code

- **Login:** you log in to the official Claude Code client yourself, on a Claude subscription.
- **What Yardmaster does:**
  - It is an MCP server that **your** Claude Code session calls.
  - Claude-routed tasks are handed back to Claude Code, and Claude Code runs them as its own
    subagents (ADR 0006).
  - Yardmaster never starts Claude, never runs `claude -p`, and never calls Anthropic's API.
- **Never touched:** Claude OAuth tokens and session credentials (`~/.claude`, the macOS
  Keychain). Anthropic says third-party developers may not collect, store or route requests
  through Claude.ai credentials, and Yardmaster does none of that.
- **Billing:** Claude work counts toward your Claude plan's usage limits. There's no separate
  bill.
- **API-key mode:** planned, off by default. It would use your own `ANTHROPIC_API_KEY`, billed
  per token, and the dashboard would label it as such.
- **Sources:**
  - [Claude Code: legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
  - [The Register on the Feb 2026 clarification](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access)

## Google: Antigravity CLI (`agy`)

- **Login:** you sign in to `agy` with your personal Google account. The free plan has weekly
  and 5-hour limits; Google AI Pro or Ultra raise them.
- **What Yardmaster runs:** the unmodified official `agy` binary, in headless mode
  (`--output-format stream-json`), in the task's worktree. The flags are listed in the
  [adapters README](../packages/adapters/README.md).
- **Why this is allowed:** Antigravity's Terms of Service, Section 6 (rewritten around
  December 2026), and the FAQ allow running the unmodified harness through its supported
  interfaces. That explicitly includes headless CLI use and "calling it as a tool or subagent
  from another harness". Section 6 bans three things, and Yardmaster does none of them:
  - using Antigravity OAuth tokens or other entitlements directly in third-party software;
  - modifying or bypassing the runtime, or using the harness as a raw model proxy;
  - sharing or pooling one person's entitlements across users.
- **Never touched:** agy's sign-in, which lives in the macOS Keychain. `GEMINI_API_KEY` is never
  passed to it.
- **Data:** Section 5 says Antigravity interactions may be used to improve Google's products,
  and may be reviewed by people, unless you change that setting.
- **If something goes wrong:** a violation may suspend your Antigravity access, with an appeal.
  Google says your wider Google account isn't affected.
- **Gemini CLI:** not supported. It no longer serves personal Google accounts, and agy is
  Google's replacement for them.
- **Sources:**
  - [Antigravity Terms of Service](https://antigravity.google/terms?hl=en)
  - [Antigravity FAQ](https://antigravity.google/docs/faq?hl=en)
  - [Antigravity plans](https://antigravity.google/docs/plans)
  - [Headless mode](https://antigravity.google/docs/cli/headless)
  - [InfoWorld, Dec 2026, on the rewritten terms](https://infoworld.com/article/4255695/google-limits-antigravity-bans-to-the-coding-tool-spells-out-banned-agent-setups.html)

## OpenAI: Codex CLI

- **Login:** you sign in to the official `codex` CLI with "Sign in with ChatGPT". Never choose
  the API-key option.
- **What Yardmaster runs:** `codex exec` in the task's worktree, with its
  `--sandbox workspace-write` sandbox. `/tmp` and `$TMPDIR` are excluded, so writes stay
  inside the worktree.
- **Never touched:** Codex's login file (`~/.codex/auth.json`). Yardmaster neither reads nor
  mounts it. `OPENAI_API_KEY` is never passed to Codex.
- **Billing:** runs count toward your ChatGPT plan's Codex usage limits. OpenAI's help center
  says the CLI is available on every plan, including Free and Go. Check `/status` in `codex`
  for what's left.
- **Terms:** when you use a ChatGPT login, the ChatGPT Terms of Use and Privacy Policy apply.
- **Sources:**
  - [Using Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540)
  - [Codex CLI docs](https://developers.openai.com/codex/cli/)

## OpenCode

- **Login:** none, for OpenCode's free models (`opencode/*-free`). You can log in to a paid
  provider yourself, but `yardmaster doctor` warns when the configured model isn't a free one.
- **What Yardmaster runs:** the official `opencode run` in the task's worktree, with a
  session-only `yardmaster` agent. It may read, search and edit files there; the shell and
  every path outside the worktree are denied.
- **Never touched:** OpenCode's stored provider logins. Provider API keys are dropped from its
  environment.
- **Data:** OpenCode's docs say some free models may use your data to improve the model during
  their free period. Pick a model whose terms you accept, and don't send code you can't share.
  The free list changes; `opencode models opencode` shows today's.
- **Sources:**
  - [OpenCode Zen docs (free models and data use)](https://opencode.ai/docs/zen)
