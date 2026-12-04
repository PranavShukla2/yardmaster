import { describe, expect, it } from "vitest";
import { isTaskStatus, TASK_STATUSES } from "./task-status.js";

describe("isTaskStatus", () => {
  it.each(TASK_STATUSES)("accepts %s", (status) => {
    expect(isTaskStatus(status)).toBe(true);
  });

  it.each([
    ["an unknown status", "done"],
    ["a status in the wrong case", "QUEUED"],
    ["a status with whitespace", " queued"],
    ["an empty string", ""],
    ["a number", 1],
    ["null", null],
    ["undefined", undefined],
    ["an object", { status: "queued" }],
    ["an inherited Set key", "has"],
  ])("rejects %s", (_label, value) => {
    expect(isTaskStatus(value)).toBe(false);
  });

  it("has no duplicate statuses", () => {
    expect(new Set(TASK_STATUSES).size).toBe(TASK_STATUSES.length);
  });
});
