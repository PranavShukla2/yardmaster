import type { StreamMessage, WorkerStatus } from "@yardmaster/monitor";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { makeTask } from "./test-fixtures.js";
import { WorkerPanel } from "./WorkerPanel.js";
import { applyQuota, healthOf, NO_WORKERS } from "./workers.js";

const cli = (id: string, health: Partial<WorkerStatus["health"] & object> = {}): WorkerStatus => ({
  id,
  enabled: true,
  tiers: ["standard"],
  out_of_quota_since: null,
  kind: "cli",
  model: null,
  health: { installed: true, version: "1.2.0", authenticated: true, ...health },
});
const opus: WorkerStatus = {
  id: "claude-opus",
  enabled: true,
  tiers: ["deep"],
  out_of_quota_since: null,
  kind: "claude",
  model: "opus",
  health: null,
};
const AT = "2026-12-13T10:05:00.000Z";
const moved = (worker: string, from: string, status: string): StreamMessage =>
  ({
    type: "task.transitioned",
    payload: { from, task: makeTask("t", { worker, status, updated_at: AT } as object) },
  }) as StreamMessage;

describe("applyQuota", () => {
  it("marks a worker on quota_exhausted and clears it on its next finished run", () => {
    const list = [cli("codex"), opus];
    const out = applyQuota(list, moved("codex", "running", "quota_exhausted"));
    expect(out?.[0]?.out_of_quota_since).toBe(AT);
    expect(out?.[1]).toBe(opus);
    expect(applyQuota(out, moved("codex", "quota_exhausted", "queued"))).toBe(out);
    expect(applyQuota(out, moved("codex", "running", "verifying"))?.[0]?.out_of_quota_since).toBe(
      null,
    );
    expect(applyQuota(list, moved("codex", "running", "verifying"))).toBe(list);
    expect(applyQuota(null, moved("codex", "running", "quota_exhausted"))).toBeNull();
  });
});

describe("healthOf", () => {
  it("puts install and login state in words", () => {
    expect(healthOf(cli("a"))).toBe("installed v1.2.0, logged in");
    expect(healthOf(cli("a", { authenticated: false, version: null }))).toBe(
      "installed, not logged in",
    );
    expect(healthOf(cli("a", { authenticated: "unknown" }))).toBe(
      "installed v1.2.0, login not checkable",
    );
    expect(healthOf(cli("a", { installed: false }))).toBe("not installed");
    expect(healthOf(opus)).toBe("Claude Code subagent, model opus");
  });
});

describe("WorkerPanel", () => {
  const render = (state: Partial<typeof NO_WORKERS>) =>
    renderToStaticMarkup(<WorkerPanel state={{ ...NO_WORKERS, ...state }} />);

  it("lists workers with their state, hint, quota and host isolation for CLIs only", () => {
    const html = render({
      isolation: "container",
      list: [
        { ...cli("codex", { authenticated: false, hint: "run `codex login`" }), enabled: false },
        { ...cli("fake"), out_of_quota_since: AT },
        opus,
      ],
    });
    expect(html).toContain("Acceptance commands: in Docker");
    expect(html).toContain("<strong>codex</strong> (disabled) · installed v1.2.0, not logged in");
    expect(html).toContain("run `codex login`");
    expect(html.match(/container isolation: unavailable/g)).toHaveLength(2);
    expect(html).toContain(`Out of quota since <time dateTime="${AT}">`);
    expect(html).toContain("<strong>claude-opus</strong> · Claude Code subagent, model opus");
  });

  it("covers the first check, a failed check, no workers and the host", () => {
    expect(render({ checking: true })).toContain("Checking workers…");
    expect(render({ checking: true })).toMatch(/<button[^>]*disabled=""[^>]*>Checking…/);
    expect(render({ error: "Couldn't check workers: boom" })).toContain('role="alert"');
    expect(render({ list: [], isolation: "none" })).toContain("Acceptance commands: on the host");
    expect(render({ list: [] })).toContain("No workers are configured.");
  });
});
