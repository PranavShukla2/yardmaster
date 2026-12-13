import { readFile } from "node:fs/promises";
import { z } from "zod";
import { AcceptanceCommandSchema, BudgetsSchema, TIERS, WorkerIdSchema } from "./task.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** One worker the user has installed and logged in to, and the tiers it may serve. */
export const WorkerConfigSchema = z.strictObject({
  id: WorkerIdSchema,
  enabled: z.boolean().default(true),
  tiers: z.array(z.enum(TIERS)).min(1).default(["standard"]),
  /** The CLI's model, passed to it as-is (e.g. "opencode/deepseek-v4.1-flash-free"). Unset: the CLI's default. */
  model: z
    .string()
    .regex(/^[^\s]{1,200}$/, "a model id: up to 200 characters, no spaces")
    .optional(),
});

/** One entry of `workers` in the config. */
export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

/** A tier policy rule: a task carrying any of these labels gets this tier. */
export const TierRuleSchema = z.strictObject({
  labels: z.array(z.string().trim().toLowerCase().min(1)).min(1),
  tier: z.enum(TIERS),
});

/** The contents of `yardmaster.config.json`. Secrets never live here; API keys come from env. */
export const ConfigSchema = z
  .strictObject({
    version: z.literal(1),
    workers: z.array(WorkerConfigSchema).default([]),
    default_fallback_chain: z.array(WorkerIdSchema).default([]),
    default_budgets: BudgetsSchema.prefault({}),
    /** Where accept_task merges task branches; the user reviews and merges it from there. */
    integration_branch: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/, "use letters, digits and . _ / -")
      .refine((b) => !/\.\.|\/\/|\/$|\.lock$/.test(b), "not a valid git branch name")
      .refine((b) => !b.startsWith("yardmaster/"), {
        error: '"yardmaster/" is reserved for task branches; pick another name',
      })
      .default("yardmaster-integration"),
    /**
     * Commands re-run on the integration branch after every accept. Empty means the accepted
     * task's own acceptance commands; set this to your full test suite to catch interactions.
     */
    integration_commands: z.array(AcceptanceCommandSchema).default([]),
    tier_policy: z
      .strictObject({
        default_tier: z.enum(TIERS).default("standard"),
        rules: z.array(TierRuleSchema).default([]),
        /** Failed or rejected attempts on one tier before the task moves up a tier. */
        escalate_after_failures: z.int().min(1).max(10).default(2),
      })
      .prefault({}),
    monitor: z
      .strictObject({
        host: z.string().min(1).default("127.0.0.1"),
        port: z.int().min(1024).max(65_535).default(4317),
        /** Must be true to bind anywhere but loopback: the API can cancel and accept tasks. */
        allow_remote: z.boolean().default(false),
      })
      .prefault({}),
    isolation: z
      .strictObject({
        /**
         * Docker image acceptance commands run in, with the task's mem/cpu caps. null runs them
         * on the host instead, and the dashboard shows "container isolation: unavailable".
         */
        image: z.string().trim().min(1).nullable().default(null),
      })
      .prefault({}),
    api_key_mode: z
      .strictObject({
        /** Lets the dashboard call Claude with ANTHROPIC_API_KEY, billed per token. */
        enabled: z.boolean().default(false),
      })
      .prefault({}),
  })
  .superRefine((config, ctx) => {
    const ids = config.workers.map((w) => w.id);
    const known = new Set(ids);
    if (known.size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["workers"], message: "worker ids must be unique" });
    }
    if (new Set(config.default_fallback_chain).size !== config.default_fallback_chain.length) {
      ctx.addIssue({
        code: "custom",
        path: ["default_fallback_chain"],
        message: "worker ids must be unique",
      });
    }
    config.default_fallback_chain.forEach((id, i) => {
      if (!known.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["default_fallback_chain", i],
          message: `"${id}" is not in workers; add it there or remove it here`,
        });
      }
    });
    if (!config.monitor.allow_remote && !LOOPBACK_HOSTS.has(config.monitor.host)) {
      ctx.addIssue({
        code: "custom",
        path: ["monitor", "host"],
        message: `"${config.monitor.host}" is not loopback; set monitor.allow_remote to true to expose the monitor on your network`,
      });
    }
  });
/** Validated Yardmaster configuration with all defaults filled in. */
export type Config = z.infer<typeof ConfigSchema>;

/** Thrown when a config file fails validation. The message lists every bad field. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** Validates raw parsed JSON as a Config, or throws a ConfigError that names each bad field. */
export function parseConfig(raw: unknown, source = "yardmaster.config.json"): Config {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      `Invalid ${source}:\n${z.prettifyError(result.error)}\nFix the fields above and try again.`,
      { cause: result.error },
    );
  }
  return result.data;
}

/**
 * Reads and validates a config file. Every failure (missing file, bad JSON, invalid fields) is a
 * ConfigError that says what to do next.
 */
export async function loadConfig(path: string): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError(
        `No config file at ${path}. Run \`yardmaster init\` to create one, or pass --config <path>.`,
      );
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${path} isn't valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(raw, path);
}
