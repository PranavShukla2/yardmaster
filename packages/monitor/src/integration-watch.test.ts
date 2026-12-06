import { BudgetsSchema, EventBus, type Task, type YardmasterEvents } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { IntegrationWatch, type IntegrationWatchOptions } from "./integration-watch.js";

const T = "2026-12-06T10:00:00.000Z";
const task = (id: string): Task => ({
  id,
  title: id,
  spec: "s",
  acceptance_commands: ["true"],
  tier: "standard",
  tier_source: "heuristic",
  worker: "fake",
  fallback_chain: [],
  status: "accepted",
  branch: `yardmaster/${id}`,
  worktree_path: null,
  budgets: BudgetsSchema.parse({}),
  attempts: 0,
  feedback: [],
  result_summary: null,
  diff_stats: null,
  created_at: T,
  updated_at: T,
});

function setup(check: IntegrationWatchOptions["check"]) {
  const bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  const events: YardmasterEvents["integration.checked"][] = [];
  bus.on("integration.checked", (e) => events.push(e));
  const watch = new IntegrationWatch({
    branch: "yardmaster-integration",
    check,
    bus,
    now: () => T,
    log: () => undefined,
  });
  return { watch, events };
}

describe("IntegrationWatch", () => {
  it("starts unknown, then reports the result of each check", async () => {
    const { watch, events } = setup(async (commit) =>
      commit === "bad"
        ? { passed: false, feedback: "`pnpm test` exited 1" }
        : { passed: true, feedback: null },
    );
    expect(watch.state).toEqual({ status: "unknown", branch: "yardmaster-integration" });
    watch.schedule("good", task("t_1"));
    expect(watch.state).toMatchObject({ status: "checking", commit: "good", task_id: "t_1" });
    await watch.idle();
    expect(watch.state).toMatchObject({ status: "passing", commit: "good", checked_at: T });
    watch.schedule("bad", task("t_2"));
    await watch.idle();
    expect(watch.state).toMatchObject({
      status: "failing",
      task_id: "t_2",
      feedback: "`pnpm test` exited 1",
    });
    expect(events.map((e) => [e.commit, e.passed])).toEqual([
      ["good", true],
      ["bad", false],
    ]);
  });

  it("checks only the newest of the merges that land mid-check", async () => {
    const checked: string[] = [];
    let release: () => void = () => undefined;
    const { watch } = setup(async (commit) => {
      checked.push(commit);
      if (commit === "c1") await new Promise<void>((r) => (release = r));
      return { passed: true, feedback: null };
    });
    watch.schedule("c1", task("t_1"));
    watch.schedule("c2", task("t_2"));
    watch.schedule("c3", task("t_3"));
    release();
    await watch.idle();
    expect(checked).toEqual(["c1", "c3"]);
    expect(watch.state).toMatchObject({ commit: "c3", task_id: "t_3" });
  });

  it("reports a check that couldn't run as failing", async () => {
    const { watch } = setup(async () => {
      throw new Error("git worktree add failed");
    });
    watch.schedule("c1", task("t_1"));
    await watch.idle();
    expect(watch.state).toMatchObject({
      status: "failing",
      feedback: "The integration check couldn't run: git worktree add failed",
    });
  });
});
