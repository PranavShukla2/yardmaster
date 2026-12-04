import { describe, expect, it } from "vitest";
import { NewTaskInputSchema } from "./new-task.js";

const minimal = {
  title: "Fix quota regex",
  spec: "Gemini 429s are misread.",
  acceptance_commands: ["pnpm test"],
};

describe("NewTaskInputSchema", () => {
  it("accepts the minimal input and defaults labels", () => {
    expect(NewTaskInputSchema.parse(minimal)).toEqual({ ...minimal, labels: [] });
  });

  it("does not invent budget values; config defaults are applied later", () => {
    const parsed = NewTaskInputSchema.parse({ ...minimal, budgets: { mem_mb: 4096 } });
    expect(parsed.budgets).toEqual({ mem_mb: 4096 });
  });

  it("normalises labels to trimmed lowercase", () => {
    const parsed = NewTaskInputSchema.parse({ ...minimal, labels: [" UI ", "Design"] });
    expect(parsed.labels).toEqual(["ui", "design"]);
  });

  it("explains how to fix missing acceptance commands", () => {
    const result = NewTaskInputSchema.safeParse({ ...minimal, acceptance_commands: [] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/at least one acceptance command/);
  });

  it("rejects fields the system owns", () => {
    expect(NewTaskInputSchema.safeParse({ ...minimal, status: "accepted" }).success).toBe(false);
    expect(NewTaskInputSchema.safeParse({ ...minimal, id: "t_1" }).success).toBe(false);
  });

  it("rejects out-of-range budget overrides and unknown tiers", () => {
    expect(NewTaskInputSchema.safeParse({ ...minimal, budgets: { cpus: 0 } }).success).toBe(false);
    expect(NewTaskInputSchema.safeParse({ ...minimal, tier: "max" }).success).toBe(false);
  });
});
