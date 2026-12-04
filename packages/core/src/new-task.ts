import { z } from "zod";
import { AcceptanceCommandSchema, BudgetOverridesSchema, TIERS, WorkerIdSchema } from "./task.js";

/**
 * What a caller (the MCP `delegate_task` tool) supplies to create a task. Everything the
 * system can decide (id, status, timestamps, a default worker, tier) is optional or absent.
 * Budgets are partial and get merged over the config defaults.
 */
export const NewTaskInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  spec: z.string().trim().min(1),
  acceptance_commands: z.array(AcceptanceCommandSchema).min(1, {
    error: "add at least one acceptance command (e.g. 'pnpm test'); tasks are verification-gated",
  }),
  /** Setting a tier here pins it: tier_source becomes "user" and heuristics are skipped. */
  tier: z.enum(TIERS).optional(),
  /** Free-form labels such as "ui" or "architecture" that tier policy rules match on. */
  labels: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(20).default([]),
  worker: WorkerIdSchema.optional(),
  fallback_chain: z
    .array(WorkerIdSchema)
    .refine((ids) => new Set(ids).size === ids.length, "worker ids must be unique")
    .optional(),
  budgets: BudgetOverridesSchema.optional(),
});
/** Validated input for creating a task. */
export type NewTaskInput = z.infer<typeof NewTaskInputSchema>;
