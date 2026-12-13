import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { fromList } from "./board.js";
import type { ResourceMap } from "./resources.js";
import { TaskBoard } from "./TaskBoard.js";
import { makeTask } from "./test-fixtures.js";
import { NO_WORKERS } from "./workers.js";

const render = (
  tasks = fromList([]),
  connection: "live" | "reconnecting" = "live",
  error: string | null = null,
  resources: ResourceMap = {},
) =>
  renderToStaticMarkup(
    <TaskBoard
      tasks={tasks}
      resources={resources}
      workers={NO_WORKERS}
      connection={connection}
      error={error}
    />,
  );

describe("TaskBoard", () => {
  it("renders every column with counts, empty ones included", () => {
    const html = render(fromList([makeTask("a"), makeTask("b", { status: "needs_review" })]));
    for (const title of ["Queued", "Running", "Needs review", "Accepted", "Stopped"]) {
      expect(html).toContain(`>${title} <span class="count">`);
    }
    expect(html).toContain('Queued <span class="count">1</span>');
    expect(html).toContain("Nothing here.");
    expect(html).toContain('<h3><a href="#/tasks/a">Task a</a></h3>');
    expect(html).toContain('<h2 id="workers-heading">Workers</h2>');
  });

  it("flags tasks waiting for Claude Code, retries, escalation and diff size", () => {
    const html = render(
      fromList([
        makeTask("p", {
          status: "running",
          worker: "claude-opus",
          tier: "deep",
          tier_source: "escalation",
          attempts: 1,
          diff_stats: { files_changed: 1, insertions: 12, deletions: 3 },
        }),
      ]),
    );
    expect(html).toContain("waiting for Claude Code");
    expect(html).toContain("retry 1");
    expect(html).toContain("escalated");
    expect(html).toContain("+12 −3 in 1 file");
    expect(html).not.toContain(">running</span>");
  });

  it("shows the status when a column holds several, and the connection state", () => {
    const html = render(
      fromList([makeTask("c", { status: "cap_exceeded" })]),
      "reconnecting",
      "Couldn't load tasks: boom",
    );
    expect(html).toContain('class="badge badge-cap_exceeded">cap exceeded</span>');
    expect(html).toContain("Monitor unreachable, retrying…");
    expect(html).toContain("<code>yardmaster up</code>");
    expect(html).toContain('role="alert">Couldn&#x27;t load tasks: boom</p>');
  });

  it("shows resource meters on running cards only", () => {
    const tasks = fromList([
      makeTask("r", { status: "running" }),
      makeTask("q", { status: "needs_review" }),
    ]);
    const resources = { r: { at: "t", disk_mb: 12 }, q: { at: "t", disk_mb: 34 } };
    const html = render(tasks, "live", null, resources);
    expect(html).toContain('<meter aria-label="Disk" aria-valuetext="12 of 2048 MiB"');
    expect(html).not.toContain("34 of");
  });

  it("escapes task text instead of injecting it", () => {
    const html = render(fromList([makeTask("x", { title: '<img src=x onerror="alert(1)">' })]));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});
