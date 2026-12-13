import { BudgetsSchema } from "@yardmaster/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { fromList } from "./board.js";
import { ResourceMeters } from "./ResourceMeters.js";
import { applyResources, metersOf, pruneResources } from "./resources.js";
import { makeTask } from "./test-fixtures.js";

const budgets = BudgetsSchema.parse({ mem_mb: 2048, cpus: 2, disk_mb: 1000 });
const sample = (task_id: string, fields: object) =>
  ({ type: "task.resources", payload: { task_id, at: "t", ...fields } }) as const;

describe("applyResources", () => {
  it("merges each sampler's readings and drops a task once it stops running", () => {
    let map = applyResources({}, sample("a", { disk_mb: 5 }));
    map = applyResources(map, sample("a", { mem_mb: 100, mem_limit_mb: 512, cpu_percent: 50 }));
    expect(map["a"]).toEqual({
      at: "t",
      disk_mb: 5,
      mem_mb: 100,
      mem_limit_mb: 512,
      cpu_percent: 50,
    });

    const verifying = makeTask("a", { status: "verifying" });
    const same = applyResources(map, {
      type: "task.transitioned",
      payload: { task: verifying, from: "running" },
    });
    expect(same).toBe(map);
    const done = makeTask("a", { status: "needs_review" });
    expect(
      applyResources(map, {
        type: "task.transitioned",
        payload: { task: done, from: "verifying" },
      }),
    ).toEqual({});
    expect(applyResources(map, { type: "hello" })).toBe(map);
  });

  it("prunes samples of tasks a fresh list no longer shows running", () => {
    const map = { a: { at: "t", disk_mb: 1 }, b: { at: "t", disk_mb: 2 } };
    const tasks = fromList([
      makeTask("a", { status: "running" }),
      makeTask("b", { status: "failed" }),
    ]);
    expect(Object.keys(pruneResources(map, tasks))).toEqual(["a"]);
    const kept = { a: map.a };
    expect(pruneResources(kept, tasks)).toBe(kept);
  });
});

describe("metersOf", () => {
  it("measures memory against the container's limit, CPU and disk against the task's caps", () => {
    expect(
      metersOf(
        { at: "t", mem_mb: 450, mem_limit_mb: 512, cpu_percent: 30.4, disk_mb: 1200 },
        budgets,
      ),
    ).toEqual([
      { label: "Memory", value: 450, max: 512, text: "450 of 512 MiB, near cap" },
      { label: "CPU", value: 30.4, max: 200, text: "30% of 200% (2 cores)" },
      { label: "Disk", value: 1200, max: 1000, text: "1200 of 1000 MiB, over cap" },
    ]);
    expect(metersOf({ at: "t", mem_mb: 2.25 }, budgets)).toEqual([
      { label: "Memory", value: 2.25, max: 2048, text: "2.3 of 2048 MiB" },
    ]);
  });
});

describe("ResourceMeters", () => {
  it("renders labelled meters with the reading in words, capped at the meter's max", () => {
    const html = renderToStaticMarkup(
      <ResourceMeters sample={{ at: "t", disk_mb: 1200 }} budgets={budgets} />,
    );
    expect(html).toContain('<meter aria-label="Disk" aria-valuetext="1200 of 1000 MiB, over cap"');
    expect(html).toContain('max="1000" value="1000"');
    expect(html).toContain('<span class="meter-text">1200 of 1000 MiB, over cap</span>');
    expect(renderToStaticMarkup(<ResourceMeters sample={undefined} budgets={budgets} />)).toBe("");
  });
});
