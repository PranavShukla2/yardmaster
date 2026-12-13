import { CLAUDE_ROUTES, TASK_STATUSES } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import {
  applyMessage,
  CLAUDE_ROUTE_IDS,
  COLUMNS,
  columnsOf,
  fromList,
  isWaitingForClaude,
} from "./board.js";
import { makeTask } from "./test-fixtures.js";

describe("board", () => {
  it("puts every status in exactly one column", () => {
    const shown = COLUMNS.flatMap((c) => c.statuses);
    expect([...shown].sort()).toEqual([...TASK_STATUSES].sort());
  });

  it("mirrors the Claude routes from core", () => {
    expect([...CLAUDE_ROUTE_IDS].sort()).toEqual(Object.keys(CLAUDE_ROUTES).sort());
    expect(isWaitingForClaude(makeTask("a", { status: "running", worker: "claude-opus" }))).toBe(
      true,
    );
    expect(isWaitingForClaude(makeTask("b", { status: "running" }))).toBe(false);
    expect(isWaitingForClaude(makeTask("c", { worker: "claude-opus" }))).toBe(false);
  });

  it("applies created and transitioned events, and ignores the rest", () => {
    let tasks = fromList([makeTask("a")]);
    tasks = applyMessage(tasks, { type: "task.created", payload: { task: makeTask("b") } });
    tasks = applyMessage(tasks, {
      type: "task.transitioned",
      payload: { task: makeTask("a", { status: "running" }), from: "queued" },
    });
    expect(Object.keys(tasks)).toEqual(["a", "b"]);
    expect(tasks["a"]?.status).toBe("running");
    const log = {
      type: "task.log",
      payload: { task_id: "a", stream: "stdout", line: "x", at: "t" },
    } as const;
    expect(applyMessage(tasks, log)).toBe(tasks);
  });

  it("groups tasks into columns, newest first", () => {
    const tasks = fromList([
      makeTask("old", { updated_at: "2026-12-13T09:00:00.000Z" }),
      makeTask("new", { updated_at: "2026-12-13T11:00:00.000Z" }),
      makeTask("bounced", { status: "rejected" }),
      makeTask("verifying", { status: "verifying" }),
      makeTask("capped", { status: "cap_exceeded" }),
    ]);
    const byColumn = Object.fromEntries(
      columnsOf(tasks).map(({ column, tasks }) => [column.id, tasks.map((t) => t.id)]),
    );
    expect(byColumn).toEqual({
      queued: ["new", "bounced", "old"],
      running: ["verifying"],
      review: [],
      accepted: [],
      stopped: ["capped"],
    });
  });
});
