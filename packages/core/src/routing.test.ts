import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { NewTaskInputSchema } from "./new-task.js";
import {
  awaitingClaude,
  CLAUDE_ROUTES,
  claudeModelFor,
  generateTaskId,
  LONG_SPEC_CHARS,
  NoWorkerError,
  nextEscalation,
  resolveNewTask,
  resolveTier,
  selectWorker,
} from "./routing.js";
import { TaskIdSchema } from "./task.js";

const policy = parseConfig({
  version: 1,
  tier_policy: {
    default_tier: "standard",
    rules: [
      { labels: ["frontend"], tier: "deep" },
      { labels: ["deps", "frontend"], tier: "fast" },
    ],
  },
}).tier_policy;
const input = (
  o: { tier?: "fast" | "standard" | "deep"; labels?: string[]; spec?: string } = {},
) => ({
  labels: [],
  spec: "Fix the thing.",
  ...o,
});

describe("resolveTier", () => {
  it("uses the user's tier over everything else", () => {
    expect(resolveTier(input({ tier: "fast", labels: ["frontend", "security"] }), policy)).toEqual({
      tier: "fast",
      tier_source: "user",
    });
  });

  it("takes the highest tier among matching policy rules", () => {
    expect(resolveTier(input({ labels: ["frontend"] }), policy)).toEqual({
      tier: "deep",
      tier_source: "policy",
    });
    expect(resolveTier(input({ labels: ["deps"] }), policy)).toEqual({
      tier: "fast",
      tier_source: "policy",
    });
  });

  it("lets policy rules override built-in heuristics", () => {
    expect(resolveTier(input({ labels: ["deps", "ui"] }), policy).tier_source).toBe("policy");
  });

  it("falls back to label heuristics, highest wins", () => {
    expect(resolveTier(input({ labels: ["ui"] }), policy)).toEqual({
      tier: "deep",
      tier_source: "heuristic",
    });
    expect(resolveTier(input({ labels: ["docs"] }), policy)).toEqual({
      tier: "fast",
      tier_source: "heuristic",
    });
    expect(resolveTier(input({ labels: ["docs", "security"] }), policy).tier).toBe("deep");
  });

  it("sends long specs deep", () => {
    expect(resolveTier(input({ spec: "x".repeat(LONG_SPEC_CHARS) }), policy)).toEqual({
      tier: "deep",
      tier_source: "heuristic",
    });
  });

  it("uses the configured default when nothing matches", () => {
    expect(resolveTier(input({ labels: ["misc"] }), policy)).toEqual({
      tier: "standard",
      tier_source: "policy",
    });
  });
});

describe("selectWorker", () => {
  const { workers } = parseConfig({
    version: 1,
    workers: [
      { id: "gemini", tiers: ["fast", "standard"] },
      { id: "opencode", tiers: ["standard"] },
      { id: "claude-sonnet", tiers: ["standard", "deep"] },
      { id: "claude-opus", tiers: ["deep"] },
      { id: "codex", tiers: ["fast"], enabled: false },
    ],
  });

  it("prefers exact-tier workers in config order, then higher-tier ones", () => {
    expect(selectWorker("fast", workers)).toEqual({
      worker: "gemini",
      fallback_chain: ["opencode", "claude-sonnet", "claude-opus"],
    });
    expect(selectWorker("standard", workers)).toEqual({
      worker: "gemini",
      fallback_chain: ["opencode", "claude-sonnet", "claude-opus"],
    });
  });

  it("never routes down to a worker that only serves lower tiers", () => {
    expect(selectWorker("deep", workers)).toEqual({
      worker: "claude-sonnet",
      fallback_chain: ["claude-opus"],
    });
  });

  it("skips disabled and excluded workers", () => {
    expect(selectWorker("deep", workers, { exclude: ["claude-sonnet"] })).toEqual({
      worker: "claude-opus",
      fallback_chain: [],
    });
  });

  it("returns null when no worker qualifies", () => {
    expect(selectWorker("deep", workers, { exclude: ["claude-sonnet", "claude-opus"] })).toBeNull();
    expect(selectWorker("fast", [])).toBeNull();
  });
});

describe("nextEscalation", () => {
  const { workers } = parseConfig({
    version: 1,
    workers: [
      { id: "gemini", tiers: ["fast"] },
      { id: "claude-sonnet", tiers: ["standard", "deep"] },
      { id: "claude-opus", tiers: ["deep"] },
    ],
  });

  it("moves to the nearest higher tier with a worker", () => {
    expect(nextEscalation("fast", workers)).toEqual({
      tier: "standard",
      worker: "claude-sonnet",
      fallback_chain: [],
    });
    expect(nextEscalation("standard", workers)).toEqual({
      tier: "deep",
      worker: "claude-sonnet",
      fallback_chain: ["claude-opus"],
    });
  });

  it("skips a tier nobody serves", () => {
    const onlyEnds = workers.filter((w) => w.id !== "claude-sonnet");
    expect(nextEscalation("fast", onlyEnds)).toEqual({
      tier: "deep",
      worker: "claude-opus",
      fallback_chain: [],
    });
  });

  it("returns null at the top or when nothing higher is served", () => {
    expect(nextEscalation("deep", workers)).toBeNull();
    expect(
      nextEscalation(
        "fast",
        workers.filter((w) => w.id === "gemini"),
      ),
    ).toBeNull();
  });
});

describe("resolveNewTask", () => {
  const config = parseConfig({
    version: 1,
    workers: [
      { id: "gemini", tiers: ["fast", "standard"] },
      { id: "claude-opus", tiers: ["deep"] },
      { id: "old", enabled: false },
    ],
    default_fallback_chain: ["gemini", "claude-opus"],
    default_budgets: { mem_mb: 4096 },
  });
  const ids = { id: "t_1", now: "2026-12-05T10:00:00.000Z" };
  const input = NewTaskInputSchema.parse({
    title: "Fix",
    spec: "Fix it.",
    acceptance_commands: ["pnpm test"],
  });

  it("builds a queued task with the routed tier, worker and merged budgets", () => {
    const task = resolveNewTask({ ...input, budgets: { cpus: 4 } }, config, ids);
    expect(task).toMatchObject({
      id: "t_1",
      status: "queued",
      tier: "standard",
      tier_source: "policy",
      worker: "gemini",
      fallback_chain: ["claude-opus"],
      attempts: 0,
      created_at: ids.now,
    });
    expect(task.budgets).toMatchObject({ mem_mb: 4096, cpus: 4, timeout_s: 1_800 });
  });

  it("routes deep work to a deep worker", () => {
    expect(resolveNewTask({ ...input, labels: ["ui"] }, config, ids)).toMatchObject({
      tier: "deep",
      worker: "claude-opus",
    });
  });

  it("honours an explicit worker, using the default chain without it", () => {
    expect(resolveNewTask({ ...input, worker: "claude-opus" }, config, ids)).toMatchObject({
      worker: "claude-opus",
      fallback_chain: ["gemini"],
    });
  });

  it("refuses an unknown or disabled worker, and a tier nobody serves", () => {
    expect(() => resolveNewTask({ ...input, worker: "old" }, config, ids)).toThrow(NoWorkerError);
    expect(() => resolveNewTask({ ...input, worker: "nope" }, config, ids)).toThrow(
      /not an enabled worker/,
    );
    expect(() => resolveNewTask(input, parseConfig({ version: 1 }), ids)).toThrow(
      /No enabled worker serves the "standard" tier/,
    );
  });
});

describe("generateTaskId", () => {
  it("produces valid, unique, time-ordered ids", () => {
    const a = generateTaskId(1_000);
    const b = generateTaskId(2_000);
    expect(TaskIdSchema.safeParse(a).success).toBe(true);
    expect(a).not.toBe(generateTaskId(1_000));
    expect(a < b).toBe(true);
    expect(generateTaskId(Date.UTC(2026, 0, 1)) < generateTaskId(Date.UTC(2027, 0, 1))).toBe(true);
  });
});

describe("claudeModelFor", () => {
  it("maps Claude routes to subagent models", () => {
    expect(claudeModelFor("claude-opus")).toBe("opus");
    expect(claudeModelFor("claude-sonnet")).toBe("sonnet");
    expect(Object.keys(CLAUDE_ROUTES)).toEqual(["claude-sonnet", "claude-opus"]);
  });

  it("returns null for worker CLIs and lookalikes", () => {
    for (const id of ["gemini", "fake", "claude", "claude-haiku", "toString", "__proto__"]) {
      expect(claudeModelFor(id)).toBeNull();
    }
  });
});

describe("awaitingClaude", () => {
  it("is true only for a running task on a Claude route", () => {
    expect(awaitingClaude({ status: "running", worker: "claude-opus" })).toBe(true);
    expect(awaitingClaude({ status: "queued", worker: "claude-opus" })).toBe(false);
    expect(awaitingClaude({ status: "running", worker: "gemini" })).toBe(false);
  });
});
