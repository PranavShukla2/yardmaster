import { EventBus, type YardmasterEvents } from "@yardmaster/core";
import type { ContainerUsage } from "@yardmaster/runtime";
import { describe, expect, it, vi } from "vitest";
import { ContainerWatcher } from "./container-watcher.js";

const T = "2026-12-13T00:00:00.000Z";

function setup(running: string[], sample: () => Promise<Map<string, ContainerUsage>>) {
  const bus = new EventBus<YardmasterEvents>();
  const seen: YardmasterEvents["task.resources"][] = [];
  bus.on("task.resources", (e) => seen.push(e));
  const log = vi.fn();
  const watcher = new ContainerWatcher({ scheduler: { running }, bus, sample, log, now: () => T });
  return { watcher, seen, log };
}

describe("ContainerWatcher", () => {
  it("publishes memory and CPU for running tasks only", async () => {
    const { watcher, seen } = setup(
      ["t_1"],
      async () =>
        new Map([
          ["t_1", { memMb: 100.04, memLimitMb: 2048, cpuPercent: 37.26 }],
          ["t_gone", { memMb: 1, memLimitMb: 1, cpuPercent: 1 }],
        ]),
    );
    await watcher.check();
    expect(seen).toEqual([
      { task_id: "t_1", at: T, mem_mb: 100, mem_limit_mb: 2048, cpu_percent: 37.3 },
    ]);
  });

  it("doesn't call docker when nothing runs", async () => {
    const sample = vi.fn(async () => new Map<string, ContainerUsage>());
    await setup([], sample).watcher.check();
    expect(sample).not.toHaveBeenCalled();
  });

  it("reports a failing docker once, then again only after it recovered", async () => {
    let fail = true;
    const { watcher, log } = setup(["t_1"], async () => {
      if (fail) throw new Error("daemon down");
      return new Map();
    });
    await watcher.check();
    await watcher.check();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toMatch(/meters paused.*daemon down/);
    fail = false;
    await watcher.check();
    fail = true;
    await watcher.check();
    expect(log).toHaveBeenCalledTimes(2);
  });
});
