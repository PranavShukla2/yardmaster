import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInit, STARTER_CONFIG } from "./init.js";

let dir: string;
let lines: string[];
let claudeCalls: string[][];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-init-")));
  lines = [];
  claudeCalls = [];
  writeFileSync(join(dir, "server.js"), "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const init = (answer: boolean) =>
  runInit({
    repoDir: dir,
    out: (l) => lines.push(l),
    confirm: async () => answer,
    runClaude: async (args) => {
      claudeCalls.push(args);
    },
    mcpServerPath: join(dir, "server.js"),
  });
const read = (path: string) => readFileSync(join(dir, path), "utf8");

describe("yardmaster init", () => {
  it("with consent, writes everything and is idempotent", async () => {
    writeFileSync(join(dir, ".gitignore"), "node_modules");
    mkdirSync(join(dir, ".claude"));
    const mine = { type: "command", command: "echo mine" };
    writeFileSync(
      join(dir, ".claude/settings.local.json"),
      JSON.stringify({
        permissions: { allow: ["Bash(ls)"] },
        hooks: { Stop: [{ hooks: [mine] }] },
      }),
    );

    expect(await init(true)).toBe(0);
    expect(JSON.parse(read("yardmaster.config.json"))).toEqual(STARTER_CONFIG);
    expect(read(".gitignore")).toBe("node_modules\n.yardmaster/\n");
    expect(claudeCalls).toEqual([
      ["mcp", "add", "yardmaster", "--", "node", join(dir, "server.js")],
    ]);
    const settings = JSON.parse(read(".claude/settings.local.json"));
    expect(settings.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(settings.hooks.Stop).toEqual([
      { hooks: [mine] },
      { hooks: [{ type: "http", url: "http://127.0.0.1:4317/api/hooks/claude-code", timeout: 5 }] },
    ]);
    expect(Object.keys(settings.hooks)).toEqual([
      "Stop",
      "SessionStart",
      "SubagentStart",
      "SubagentStop",
      "SessionEnd",
    ]);

    const before = [read(".gitignore"), read(".claude/settings.local.json")];
    lines = [];
    await init(true);
    expect([read(".gitignore"), read(".claude/settings.local.json")]).toEqual(before);
    expect(lines).toContain("✓ .yardmaster/ is already in .gitignore.");
    expect(lines.some((l) => l.startsWith("✓ Claude Code hooks already report"))).toBe(true);
  });

  it("without consent, writes only the config and says what to do", async () => {
    expect(await init(false)).toBe(0);
    expect(JSON.parse(read("yardmaster.config.json")).workers).toHaveLength(2);
    expect(claudeCalls).toEqual([]);
    expect(() => read(".gitignore")).toThrow();
    expect(() => read(".claude/settings.local.json")).toThrow();
    expect(lines.filter((l) => l.startsWith("- skipped"))).toHaveLength(3);
  });

  it("keeps an existing config and uses its monitor port for the hooks", async () => {
    writeFileSync(
      join(dir, "yardmaster.config.json"),
      JSON.stringify({ version: 1, monitor: { port: 5000 } }),
    );
    await init(true);
    expect(JSON.parse(read("yardmaster.config.json"))).toEqual({
      version: 1,
      monitor: { port: 5000 },
    });
    expect(read(".claude/settings.local.json")).toContain(
      "http://127.0.0.1:5000/api/hooks/claude-code",
    );
  });
});
