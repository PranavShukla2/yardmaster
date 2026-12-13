import { EventBus, type YardmasterEvents } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { TaskLogs } from "./task-logs.js";

const line = (task_id: string, text: string): YardmasterEvents["task.log"] => ({
  task_id,
  stream: "stdout",
  line: text,
  at: "2026-12-13T00:00:00.000Z",
});

describe("TaskLogs", () => {
  it("keeps each task's lines from the bus, oldest first", () => {
    const bus = new EventBus<YardmasterEvents>();
    const logs = new TaskLogs();
    const stop = logs.attach(bus);
    bus.emit("task.log", line("a", "one"));
    bus.emit("task.log", line("b", "other"));
    bus.emit("task.log", line("a", "two"));
    expect(logs.get("a").lines.map((l) => l.line)).toEqual(["one", "two"]);
    expect(logs.get("a").lines[0]).not.toHaveProperty("task_id");
    stop();
    bus.emit("task.log", line("a", "three"));
    expect(logs.get("a").lines).toHaveLength(2);
    expect(logs.get("missing")).toEqual({ lines: [], dropped: 0 });
  });

  it("drops the oldest lines past the per-task limit and counts them", () => {
    const logs = new TaskLogs({ linesPerTask: 2 });
    for (const text of ["1", "2", "3", "4"]) logs.add(line("a", text));
    expect(logs.get("a")).toMatchObject({ dropped: 2 });
    expect(logs.get("a").lines.map((l) => l.line)).toEqual(["3", "4"]);
  });

  it("forgets the task written to least recently past the task limit", () => {
    const logs = new TaskLogs({ tasks: 2 });
    logs.add(line("a", "x"));
    logs.add(line("b", "x"));
    logs.add(line("a", "y"));
    logs.add(line("c", "x"));
    expect(logs.get("b").lines).toEqual([]);
    expect(logs.get("a").lines).toHaveLength(2);
    expect(logs.get("c").lines).toHaveLength(1);
  });

  it("returns copies, so callers can't change what is kept", () => {
    const logs = new TaskLogs();
    logs.add(line("a", "x"));
    logs.get("a").lines.pop();
    expect(logs.get("a").lines).toHaveLength(1);
  });
});
