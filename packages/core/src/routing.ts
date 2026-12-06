import { randomBytes } from "node:crypto";
import type { Config } from "./config.js";
import type { NewTaskInput } from "./new-task.js";
import { type Task, TaskSchema, TIERS, type Tier, type TierSource } from "./task.js";

/**
 * Built-in label hints, used only when no config rule matches. Work that is easy to get subtly
 * wrong goes deep; mechanical work goes fast.
 */
export const HEURISTIC_LABEL_TIERS: Readonly<Record<string, Tier>> = {
  architecture: "deep",
  design: "deep",
  ui: "deep",
  security: "deep",
  refactor: "deep",
  migration: "deep",
  docs: "fast",
  typo: "fast",
  chore: "fast",
  format: "fast",
};

/** Specs at least this long describe enough moving parts to start on the deep tier. */
export const LONG_SPEC_CHARS = 4_000;

const rank = (tier: Tier) => TIERS.indexOf(tier);
const highest = (tiers: Tier[]): Tier | undefined =>
  tiers.length ? tiers.reduce((a, b) => (rank(b) > rank(a) ? b : a)) : undefined;

/**
 * Picks a new task's tier, first match wins: the user's explicit tier, then config policy
 * rules (highest matching tier), then built-in heuristics, then the configured default.
 */
export function resolveTier(
  input: Pick<NewTaskInput, "tier" | "labels" | "spec">,
  policy: Config["tier_policy"],
): { tier: Tier; tier_source: TierSource } {
  if (input.tier) return { tier: input.tier, tier_source: "user" };

  const labels = new Set(input.labels);
  const fromPolicy = highest(
    policy.rules.filter((rule) => rule.labels.some((l) => labels.has(l))).map((rule) => rule.tier),
  );
  if (fromPolicy) return { tier: fromPolicy, tier_source: "policy" };

  const fromLabels = highest(
    input.labels.flatMap((l) => (HEURISTIC_LABEL_TIERS[l] ? [HEURISTIC_LABEL_TIERS[l]] : [])),
  );
  if (fromLabels) return { tier: fromLabels, tier_source: "heuristic" };
  if (input.spec.length >= LONG_SPEC_CHARS) return { tier: "deep", tier_source: "heuristic" };

  return { tier: policy.default_tier, tier_source: "policy" };
}

/**
 * Chooses the worker for a tier and the fallback chain behind it. Workers that serve exactly
 * this tier come first, in config order, then workers that serve a higher tier. A task is
 * never routed down to a worker that only serves lower tiers. Returns null when no enabled
 * worker qualifies.
 */
export function selectWorker(
  tier: Tier,
  workers: Config["workers"],
  options: { exclude?: readonly string[] } = {},
): { worker: string; fallback_chain: string[] } | null {
  const excluded = new Set(options.exclude ?? []);
  const usable = workers.filter((w) => w.enabled && !excluded.has(w.id));
  const exact = usable.filter((w) => w.tiers.includes(tier));
  const higher = usable.filter(
    (w) => !w.tiers.includes(tier) && w.tiers.some((t) => rank(t) > rank(tier)),
  );
  const [first, ...rest] = [...exact, ...higher].map((w) => w.id);
  return first === undefined ? null : { worker: first, fallback_chain: rest };
}

/**
 * The tier a failing task should move up to: the nearest higher tier with an enabled worker,
 * plus that worker and its fallback chain. Returns null at the top, or when no higher tier is
 * served, so the caller retries on the same tier or fails.
 */
export function nextEscalation(
  current: Tier,
  workers: Config["workers"],
): { tier: Tier; worker: string; fallback_chain: string[] } | null {
  for (const tier of TIERS.slice(rank(current) + 1)) {
    // Only workers that actually list this tier: a higher-tier fallback is selectWorker's job.
    const route = selectWorker(
      tier,
      workers.filter((w) => w.tiers.includes(tier)),
    );
    if (route) return { tier, ...route };
  }
  return null;
}

/**
 * Worker ids that name a Claude Code subagent route, mapped to the subagent's `model:`.
 * Yardmaster never runs these itself: it returns the route and Claude Code launches its own
 * subagent (ADR 0003, CLAUDE.md §2.1–2.2).
 */
export const CLAUDE_ROUTES = { "claude-sonnet": "sonnet", "claude-opus": "opus" } as const;
/** A Claude Code subagent model a Claude route maps to. */
export type ClaudeModel = (typeof CLAUDE_ROUTES)[keyof typeof CLAUDE_ROUTES];

/** The subagent model for a Claude route, or null when the worker is a CLI Yardmaster runs. */
export function claudeModelFor(worker: string): ClaudeModel | null {
  return Object.hasOwn(CLAUDE_ROUTES, worker)
    ? CLAUDE_ROUTES[worker as keyof typeof CLAUDE_ROUTES]
    : null;
}

/**
 * True when a task is parked for Claude Code: on a Claude route and running, with its worktree
 * ready, waiting for a subagent to do the work and submit it (ADR 0006).
 */
export function awaitingClaude(task: Pick<Task, "status" | "worker">): boolean {
  return task.status === "running" && claudeModelFor(task.worker) !== null;
}

/** Thrown when no configured worker can take a new task. The message says what to change. */
export class NoWorkerError extends Error {
  override readonly name = "NoWorkerError";
}

/** A new task id: time-ordered, random-suffixed, and inside TaskIdSchema's safe charset. */
export function generateTaskId(nowMs: number = Date.now()): string {
  // Zero-padded so ids sort by creation time as plain strings (9 base-36 digits last past 5000 AD).
  return `t_${nowMs.toString(36).padStart(9, "0")}${randomBytes(4).toString("hex")}`;
}

/**
 * Turns what a caller asked for into a complete queued task: tier from resolveTier, worker
 * from the caller or selectWorker, budgets as config defaults with the caller's overrides.
 */
export function resolveNewTask(
  input: NewTaskInput,
  config: Config,
  ids: { id: string; now: string },
): Task {
  const { tier, tier_source } = resolveTier(input, config.tier_policy);
  let worker: string;
  let fallback_chain: string[];
  if (input.worker) {
    const configured = config.workers.find((w) => w.id === input.worker);
    if (!configured?.enabled) {
      throw new NoWorkerError(
        `Worker "${input.worker}" is not an enabled worker in yardmaster.config.json; add it to workers or pick another.`,
      );
    }
    worker = input.worker;
    fallback_chain =
      input.fallback_chain ?? config.default_fallback_chain.filter((id) => id !== worker);
  } else {
    const route = selectWorker(tier, config.workers);
    if (!route) {
      throw new NoWorkerError(
        `No enabled worker serves the "${tier}" tier or above; add one to workers in yardmaster.config.json.`,
      );
    }
    worker = route.worker;
    fallback_chain = input.fallback_chain ?? route.fallback_chain;
  }
  return TaskSchema.parse({
    id: ids.id,
    title: input.title,
    spec: input.spec,
    acceptance_commands: input.acceptance_commands,
    tier,
    tier_source,
    worker,
    fallback_chain,
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: { ...config.default_budgets, ...input.budgets },
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: ids.now,
    updated_at: ids.now,
  });
}
