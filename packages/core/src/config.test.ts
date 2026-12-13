import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "./config.js";

describe("parseConfig", () => {
  it("fills safe defaults from a minimal config", () => {
    const config = parseConfig({ version: 1 });
    expect(config.workers).toEqual([]);
    expect(config.default_budgets.timeout_s).toBe(1_800);
    expect(config.tier_policy).toEqual({
      default_tier: "standard",
      rules: [],
      escalate_after_failures: 2,
    });
    expect(config.monitor).toEqual({ host: "127.0.0.1", port: 4317, allow_remote: false });
    expect(config.api_key_mode.enabled).toBe(false);
    expect(config.integration_branch).toBe("yardmaster-integration");
    expect(config.isolation).toEqual({ image: null });
  });

  it("accepts safe integration branch names and refuses task-branch lookalikes", () => {
    expect(
      parseConfig({ version: 1, integration_branch: "ai/integration" }).integration_branch,
    ).toBe("ai/integration");
    for (const bad of ["yardmaster/t_1", "a..b", "-x", "x/", "x.lock", "a b", "a//b"]) {
      expect(() => parseConfig({ version: 1, integration_branch: bad }), bad).toThrow(ConfigError);
    }
  });

  it("accepts a full config", () => {
    const config = parseConfig({
      version: 1,
      workers: [{ id: "gemini", tiers: ["fast", "standard"] }, { id: "codex" }],
      default_fallback_chain: ["gemini", "codex"],
      default_budgets: { mem_mb: 4096 },
      tier_policy: { rules: [{ labels: ["UI", "design"], tier: "deep" }] },
    });
    expect(config.workers[1]).toEqual({ id: "codex", enabled: true, tiers: ["standard"] });
    expect(config.default_budgets.mem_mb).toBe(4096);
    expect(config.default_budgets.cpus).toBe(2);
    expect(config.tier_policy.rules[0]?.labels).toEqual(["ui", "design"]);
  });

  it("takes an optional model per worker, without spaces", () => {
    const withModel = parseConfig({
      version: 1,
      workers: [{ id: "opencode", model: "opencode/deepseek-v4.1-flash-free" }],
    });
    expect(withModel.workers[0]?.model).toBe("opencode/deepseek-v4.1-flash-free");
    expect(() =>
      parseConfig({ version: 1, workers: [{ id: "opencode", model: "two words" }] }),
    ).toThrow(/no spaces/);
  });

  it("rejects a fallback chain that names an unconfigured worker", () => {
    expect(() =>
      parseConfig({ version: 1, workers: [{ id: "gemini" }], default_fallback_chain: ["codex"] }),
    ).toThrow(/"codex" is not in workers/);
  });

  it("rejects duplicate worker ids", () => {
    expect(() => parseConfig({ version: 1, workers: [{ id: "codex" }, { id: "codex" }] })).toThrow(
      /must be unique/,
    );
  });

  it("refuses a non-loopback monitor host unless allow_remote is set", () => {
    expect(() => parseConfig({ version: 1, monitor: { host: "0.0.0.0" } })).toThrow(/allow_remote/);
    expect(
      parseConfig({ version: 1, monitor: { host: "0.0.0.0", allow_remote: true } }).monitor.host,
    ).toBe("0.0.0.0");
  });

  it("rejects unknown keys, which catches typos and stray secrets", () => {
    expect(() => parseConfig({ version: 1, api_key_mode: { enabled: true, key: "sk-x" } })).toThrow(
      ConfigError,
    );
    expect(() => parseConfig({ version: 1, wokers: [] })).toThrow(/Unrecognized key/);
  });

  it("names the source and the failing path in the error", () => {
    try {
      parseConfig({ version: 2 }, "/repo/yardmaster.config.json");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain("/repo/yardmaster.config.json");
      expect(message).toContain("version");
      expect(message).toContain("Fix the fields above");
    }
  });
});

describe("loadConfig", () => {
  const dir = mkdtempSync(join(tmpdir(), "yardmaster-config-"));
  const file = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it("reads and validates a file", async () => {
    const path = file("ok.json", '{"version":1,"isolation":{"image":"node:24"}}');
    expect((await loadConfig(path)).isolation.image).toBe("node:24");
  });

  it("explains a missing file, bad JSON and invalid fields", async () => {
    await expect(loadConfig(join(dir, "missing.json"))).rejects.toThrow(/yardmaster init/);
    await expect(loadConfig(file("bad.json", "{version: 1"))).rejects.toThrow(
      /bad\.json isn't valid JSON/,
    );
    const invalid = file("invalid.json", '{"version":1,"monitor":{"port":80}}');
    await expect(loadConfig(invalid)).rejects.toThrow(ConfigError);
    await expect(loadConfig(invalid)).rejects.toThrow(/invalid\.json/);
    rmSync(dir, { recursive: true, force: true });
  });
});
