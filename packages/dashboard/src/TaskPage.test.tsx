import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DetailSnapshot } from "./detail.js";
import { parseDiff } from "./diff.js";
import { TaskPage } from "./TaskPage.js";
import { makeTask, snapshotOf } from "./test-fixtures.js";

const renderPage = (detail: DetailSnapshot) =>
  renderToStaticMarkup(<TaskPage id="t1" detail={detail} connection="live" />);

describe("TaskPage", () => {
  it("shows the task's facts, spec, commands, feedback and history", () => {
    const task = makeTask("t1", {
      title: "Add a cache",
      spec: "Cache the list.\nKeep it small.",
      status: "needs_review",
      worker: "opencode",
      fallback_chain: ["gemini"],
      tier: "deep",
      tier_source: "escalation",
      attempts: 1,
      branch: "ym/t1",
      result_summary: "All 3 acceptance commands passed.",
      feedback: [
        {
          attempt: 1,
          source: "reviewer",
          message: "Handle a cold cache.",
          created_at: "2026-12-13T10:05:00.000Z",
        },
      ],
    });
    const history = [
      { from: null, to: "queued" as const, at: "2026-12-13T10:00:00.000Z" },
      { from: "verifying" as const, to: "needs_review" as const, at: "2026-12-13T10:09:00.000Z" },
    ];
    const html = renderPage(snapshotOf({ task, history }));
    expect(html).toContain("<h1>Add a cache</h1>");
    expect(html).toContain('href="#/"');
    expect(html).toContain("<code>t1</code>");
    expect(html).toContain('class="badge badge-needs_review">needs review</span>');
    expect(html).toContain("opencode → gemini");
    expect(html).toContain('tier-deep">deep</span> (escalation)');
    expect(html).toContain(">1 of 2</dd>");
    expect(html).toContain("<code>ym/t1</code>");
    expect(html).toContain("Cache the list.\nKeep it small.");
    expect(html).toContain("<li><code>pnpm test</code></li>");
    expect(html).toContain("All 3 acceptance commands passed.");
    expect(html).toContain("Feedback (1)");
    expect(html).toContain("Attempt 1 · reviewer · <time");
    expect(html).toContain("Handle a cold cache.");
    expect(html).toContain("<td>created</td><td>queued</td>");
    expect(html).toContain('<td>verifying</td><td>needs review</td><td><time dateTime="2026');
    expect(html).toContain('aria-labelledby="section-history"');
  });

  it("shows the Claude Code hand-off for a parked task", () => {
    const task = makeTask("t1", { status: "running", worker: "claude-opus" });
    const handoff = { model: "opus", worktree_path: "/wt/t1", prompt: "Do the thing." };
    const html = renderPage(snapshotOf({ task, handoff }));
    expect(html).toContain("waiting for Claude Code</span>");
    expect(html).toContain("<code>opus</code> in <code>/wt/t1</code>");
    expect(html).toContain("Do the thing.");
  });

  it("shows live resources while the task runs, and says when there are none yet", () => {
    const running = snapshotOf({ task: makeTask("t1", { status: "verifying" }) });
    const sample = { at: "t", mem_mb: 300, mem_limit_mb: 1024, cpu_percent: 80 };
    const html = renderToStaticMarkup(
      <TaskPage id="t1" detail={running} connection="live" resources={sample} />,
    );
    expect(html).toContain('<h2 id="section-resources">Resources</h2>');
    expect(html).toContain('aria-valuetext="300 of 1024 MiB"');
    expect(html).toContain('aria-valuetext="80% of 200% (2 cores)"');
    expect(renderPage(running)).toContain("No readings yet.");
    expect(renderPage(snapshotOf({}))).not.toContain("Resources");
  });

  it("covers loading, unknown task and load errors", () => {
    expect(renderPage(snapshotOf(null))).toContain("Loading task <code>t1</code>");
    const missing = renderPage(snapshotOf(null, { status: "not_found" }));
    expect(missing).toContain("<h1>No such task</h1>");
    const failed = renderPage(snapshotOf(null, { error: "Couldn't load task t1: boom" }));
    expect(failed).toContain('role="alert">Couldn&#x27;t load task t1: boom</p>');
  });

  it("escapes task text, log lines and diff lines instead of injecting them", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const html = renderPage(
      snapshotOf(
        { task: makeTask("t1", { title: evil, spec: evil, branch: "ym/t1" }) },
        {
          logs: [{ stream: "stdout", line: evil, at: "2026-12-13T10:00:00.000Z" }],
          diff: parseDiff(`diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+${evil}\n`),
          noDiff: null,
        },
      ),
    );
    expect(html).not.toContain("<img");
    expect(html.match(/&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/g)).toHaveLength(4);
  });
});
