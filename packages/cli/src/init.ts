import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseConfig } from "@yardmaster/core";

/** What init needs; everything is injectable for tests. */
export interface InitDeps {
  repoDir: string;
  out: (line: string) => void;
  /** Asks a yes/no question; resolves false when there's nobody to ask. */
  confirm: (question: string) => Promise<boolean>;
  /** Runs `claude mcp add ...`. Default: execFile("claude", args). */
  runClaude?: (args: string[]) => Promise<void>;
  /** Absolute path of the MCP server entry point. */
  mcpServerPath?: string;
}

/**
 * A config that works with only Claude Code installed: standard work goes to Sonnet subagents
 * and deep work to Opus (ADR 0006). CLI workers are added as their adapters land.
 */
export const STARTER_CONFIG = {
  version: 1,
  workers: [
    { id: "claude-sonnet", tiers: ["fast", "standard"] },
    { id: "claude-opus", tiers: ["deep"] },
  ],
  tier_policy: { rules: [{ labels: ["ui", "design", "architecture"], tier: "deep" }] },
} as const;

const HOOK_EVENTS = ["SessionStart", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"];

/**
 * `yardmaster init`: writes a starter config, then, each only with consent, ignores
 * `.yardmaster/` in git, registers the MCP server with Claude Code, and adds the monitor's
 * HTTP hooks to `.claude/settings.local.json`. Re-running it changes nothing that is already set.
 */
export async function runInit(deps: InitDeps): Promise<number> {
  const { repoDir, out, confirm } = deps;
  const configPath = join(repoDir, "yardmaster.config.json");
  let port = 4317;
  if (existsSync(configPath)) {
    port = parseConfig(JSON.parse(await readFile(configPath, "utf8")), configPath).monitor.port;
    out(`✓ ${configPath} already exists; leaving it as it is.`);
  } else {
    await writeFile(configPath, `${JSON.stringify(STARTER_CONFIG, null, 2)}\n`);
    out(`✓ wrote ${configPath} (Claude Sonnet for standard work, Opus for deep work).`);
  }

  const gitignore = join(repoDir, ".gitignore");
  const ignored = existsSync(gitignore) ? await readFile(gitignore, "utf8") : "";
  if (
    ignored.split("\n").some((l) => l.trim() === ".yardmaster/" || l.trim() === "/.yardmaster/")
  ) {
    out("✓ .yardmaster/ is already in .gitignore.");
  } else if (await confirm("Add .yardmaster/ (task database and worktrees) to .gitignore?")) {
    const sep = ignored === "" || ignored.endsWith("\n") ? "" : "\n";
    await writeFile(gitignore, `${ignored}${sep}.yardmaster/\n`);
    out("✓ added .yardmaster/ to .gitignore.");
  } else {
    out("- skipped .gitignore; add .yardmaster/ yourself so task state isn't committed.");
  }

  const server = deps.mcpServerPath ?? defaultMcpServerPath();
  const mcpArgs = ["mcp", "add", "yardmaster", "--", "node", server];
  if (!existsSync(server)) {
    out(
      `- MCP server not built at ${server}; run \`pnpm build\`, then: claude ${mcpArgs.join(" ")}`,
    );
  } else if (
    await confirm(`Register the MCP server with Claude Code (claude ${mcpArgs.join(" ")})?`)
  ) {
    try {
      await (deps.runClaude ?? runClaude)(mcpArgs);
      out("✓ registered the yardmaster MCP server with Claude Code (local scope).");
    } catch (error) {
      out(
        `✗ \`claude ${mcpArgs.join(" ")}\` failed: ${(error as Error).message}. Run it yourself.`,
      );
    }
  } else {
    out(`- skipped MCP registration; run it yourself: claude ${mcpArgs.join(" ")}`);
  }

  const settingsPath = join(repoDir, ".claude", "settings.local.json");
  const url = `http://127.0.0.1:${port}/api/hooks/claude-code`;
  const settings = existsSync(settingsPath)
    ? (JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>)
    : {};
  if (hasOurHooks(settings, url)) {
    out(`✓ Claude Code hooks already report to ${url}.`);
  } else if (
    await confirm(
      `Add Claude Code HTTP hooks to ${settingsPath} so the dashboard sees subagent activity? They send only event, session, agent and tool names, and can't block Claude.`,
    )
  ) {
    await mkdir(dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, `${JSON.stringify(withOurHooks(settings, url), null, 2)}\n`);
    out(`✓ added hooks to ${settingsPath}.`);
  } else {
    out("- skipped hooks; see hooks/README.md to add them by hand.");
  }

  out("\nNext: run `yardmaster doctor`, then `yardmaster up`.");
  return 0;
}

type HookGroup = { matcher?: string; hooks: Array<{ type: string; url?: string }> };

function hasOurHooks(settings: Record<string, unknown>, url: string): boolean {
  const hooks = (settings["hooks"] ?? {}) as Record<string, HookGroup[]>;
  return HOOK_EVENTS.every((e) =>
    (hooks[e] ?? []).some((g) => g.hooks?.some((h) => h.url === url)),
  );
}

/** Adds our HTTP hook to each event, keeping every hook the user already has. */
export function withOurHooks(
  settings: Record<string, unknown>,
  url: string,
): Record<string, unknown> {
  const hooks = { ...((settings["hooks"] ?? {}) as Record<string, HookGroup[]>) };
  for (const event of HOOK_EVENTS) {
    const groups = hooks[event] ?? [];
    if (groups.some((g) => g.hooks?.some((h) => h.url === url))) continue;
    hooks[event] = [
      ...groups,
      { hooks: [{ type: "http", url, timeout: 5 } as HookGroup["hooks"][number]] },
    ];
  }
  return { ...settings, hooks };
}

function defaultMcpServerPath(): string {
  // packages/cli/dist/init.js → packages/mcp-server/dist/main.js in this monorepo.
  return fileURLToPath(new URL("../../mcp-server/dist/main.js", import.meta.url));
}

async function runClaude(args: string[]): Promise<void> {
  await promisify(execFile)("claude", args, { timeout: 30_000 });
}
