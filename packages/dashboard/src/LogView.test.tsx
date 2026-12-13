import type { TaskStatus } from "@yardmaster/core";
import type { LogLine } from "@yardmaster/monitor";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogView } from "./LogView.js";

const render = (lines: LogLine[], dropped = 0, status: TaskStatus = "running") =>
  renderToStaticMarkup(<LogView lines={lines} dropped={dropped} status={status} />);
const at = "2026-12-13T10:00:00.000Z";

describe("LogView", () => {
  it("renders an accessible log with one coloured row per line", () => {
    const html = render([
      { stream: "stdout", line: "building", at },
      { stream: "stderr", line: "warning: x", at },
      { stream: "system", line: "$ pnpm test", at },
    ]);
    expect(html).toContain('role="log" aria-live="polite" aria-label="Task output" tabindex="0"');
    expect(html).toMatch(
      /class="log-line log-stdout"><time class="log-at" dateTime="[^"]+">[^<]+<\/time>building<\/div>/,
    );
    expect(html).toContain('class="log-line log-stderr">');
    expect(html).toContain('class="log-line log-system">');
    expect(html).not.toContain("Follow new output");
  });

  it("says how many earlier lines weren't kept", () => {
    expect(render([{ stream: "stdout", line: "x", at }], 1)).toContain("1 earlier line not kept.");
    expect(render([{ stream: "stdout", line: "x", at }], 12)).toContain(
      "12 earlier lines not kept.",
    );
  });

  it("explains an empty log: not started yet, or lost to a monitor restart", () => {
    expect(render([], 0, "queued")).toContain("No output yet.");
    expect(render([], 0, "running")).toContain("No output yet.");
    const finished = render([], 0, "accepted");
    expect(finished).toContain("keeps log lines in memory only");
    expect(finished).toContain('role="log"');
  });
});
