import { z } from "zod";
import { TASK_STATUSES } from "./task-status.js";

/** Routing tiers, cheapest first. Escalation moves a task one step to the right. */
export const TIERS = ["fast", "standard", "deep"] as const;
/** A task's routing tier. */
export type Tier = (typeof TIERS)[number];

/** Who chose a task's tier: the user, a config rule, the heuristics, or escalation after failure. */
export const TIER_SOURCES = ["user", "policy", "heuristic", "escalation"] as const;
/** Where a task's current tier came from. */
export type TierSource = (typeof TIER_SOURCES)[number];

/**
 * Task ids end up in branch names and worktree paths, so they are limited to a charset that
 * can't traverse directories or inject shell syntax.
 */
export const TaskIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "use 1-64 letters, digits, '_' or '-'");

/** Worker ids name an adapter or Claude route, e.g. "gemini", "opencode", "claude-opus". */
export const WorkerIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, "use lowercase letters, digits and '-', starting with a letter");

const budgetFields = {
  timeout_s: z.int().min(10).max(86_400),
  max_retries: z.int().min(0).max(10),
  mem_mb: z.int().min(128).max(65_536),
  cpus: z.number().gt(0).max(64),
  disk_mb: z.int().min(64).max(1_048_576),
};

/** Default resource caps, sized for a typical single-repo task. */
export const BUDGET_DEFAULTS = {
  timeout_s: 1_800,
  max_retries: 2,
  mem_mb: 2_048,
  cpus: 2,
  disk_mb: 2_048,
} as const satisfies { [K in keyof typeof budgetFields]: number };

/** Per-task resource caps. The monitor enforces them; missing fields take BUDGET_DEFAULTS. */
export const BudgetsSchema = z.strictObject({
  timeout_s: budgetFields.timeout_s.default(BUDGET_DEFAULTS.timeout_s),
  max_retries: budgetFields.max_retries.default(BUDGET_DEFAULTS.max_retries),
  mem_mb: budgetFields.mem_mb.default(BUDGET_DEFAULTS.mem_mb),
  cpus: budgetFields.cpus.default(BUDGET_DEFAULTS.cpus),
  disk_mb: budgetFields.disk_mb.default(BUDGET_DEFAULTS.disk_mb),
});
/** Resolved resource caps for one task. */
export type Budgets = z.infer<typeof BudgetsSchema>;

/** Some caps overridden; unlike BudgetsSchema, missing fields stay missing (no defaults). */
export const BudgetOverridesSchema = z.strictObject(budgetFields).partial();
/** Some caps overridden, to be merged over defaults. */
export type BudgetOverrides = z.infer<typeof BudgetOverridesSchema>;

/** Size of a task's diff against its base branch. */
export const DiffStatsSchema = z.strictObject({
  files_changed: z.int().nonnegative(),
  insertions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
});
/** Size of a task's diff against its base branch. */
export type DiffStats = z.infer<typeof DiffStatsSchema>;

/** One piece of feedback that sent a task back for another attempt. */
export const FeedbackSchema = z.strictObject({
  attempt: z.int().min(1),
  source: z.enum(["reviewer", "acceptance", "system"]),
  message: z.string().min(1),
  created_at: z.iso.datetime(),
});
/** One piece of feedback that sent a task back for another attempt. */
export type Feedback = z.infer<typeof FeedbackSchema>;

/** A shell command that must exit 0 for the task to pass verification. */
export const AcceptanceCommandSchema = z.string().trim().min(1);

const uniqueWorkers = z
  .array(WorkerIdSchema)
  .refine((ids) => new Set(ids).size === ids.length, "worker ids must be unique");

/** A task as stored and reported (CLAUDE.md §3). */
export const TaskSchema = z.strictObject({
  id: TaskIdSchema,
  title: z.string().trim().min(1).max(200),
  spec: z.string().trim().min(1),
  // Verification-gated by design: a task without acceptance commands can't be created.
  acceptance_commands: z.array(AcceptanceCommandSchema).min(1),
  tier: z.enum(TIERS),
  tier_source: z.enum(TIER_SOURCES),
  worker: WorkerIdSchema,
  fallback_chain: uniqueWorkers,
  status: z.enum(TASK_STATUSES),
  branch: z.string().min(1).nullable(),
  worktree_path: z.string().min(1).nullable(),
  budgets: BudgetsSchema,
  attempts: z.int().nonnegative(),
  feedback: z.array(FeedbackSchema),
  result_summary: z.string().nullable(),
  diff_stats: DiffStatsSchema.nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
/** A task as stored and reported. */
export type Task = z.infer<typeof TaskSchema>;
