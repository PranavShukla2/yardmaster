import { type Config, ConfigError, loadConfig } from "@yardmaster/core";
import { dockerAnswers, workerStatuses } from "@yardmaster/monitor";
import { gitSucceeds } from "@yardmaster/runtime";
import { adaptersFor } from "./adapters.js";

/** Probes doctor uses; injectable for tests. */
export interface DoctorDeps {
  dockerAvailable: () => Promise<boolean>;
  /** True when a monitor answers /api/health at `url`. */
  monitorAnswers: (url: string) => Promise<boolean>;
}

const defaults: DoctorDeps = {
  dockerAvailable: dockerAnswers,
  monitorAnswers: async (url) => {
    try {
      return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(3_000) })).ok;
    } catch {
      // Refused or timed out: nothing is listening there.
      return false;
    }
  },
};

/**
 * Checks everything `yardmaster up` and the MCP tools depend on, printing one line per check
 * with a next step for anything wrong. Returns 1 when something blocks Yardmaster from working,
 * 0 otherwise (warnings, such as a stopped monitor, don't fail it).
 */
export async function runDoctor(
  paths: { configPath: string; repoDir: string },
  out: (line: string) => void,
  overrides: Partial<DoctorDeps> = {},
): Promise<number> {
  const deps = { ...defaults, ...overrides };
  let blocking = 0;
  const ok = (line: string) => out(`✓ ${line}`);
  const warn = (line: string) => out(`! ${line}`);
  const fail = (line: string) => {
    blocking++;
    out(`✗ ${line}`);
  };

  if (await gitSucceeds(paths.repoDir, ["rev-parse", "--git-dir"]))
    ok(`git repository: ${paths.repoDir}`);
  else
    fail(
      `${paths.repoDir} is not a git repository. Run yardmaster from your project's repo, or pass --repo.`,
    );

  let config: Config;
  try {
    config = await loadConfig(paths.configPath);
    ok(`config: ${paths.configPath}`);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    fail(error.message);
    return finish(out, blocking);
  }

  const image = config.isolation.image;
  const docker = await deps.dockerAvailable();
  if (image) {
    if (docker) ok(`Docker is running; acceptance commands run in "${image}".`);
    else
      fail(
        `isolation.image is "${image}" but Docker isn't answering. Start Docker Desktop, OrbStack or Colima, or set isolation.image to null.`,
      );
  } else {
    warn(
      `container isolation: unavailable (isolation.image is null), so acceptance commands run on the host.${docker ? " Docker is running: set isolation.image to use it." : ""}`,
    );
  }

  const statuses = await workerStatuses(
    config,
    adaptersFor(config, () => undefined),
  );
  if (statuses.length === 0) fail("No workers are configured. Add some to workers in the config.");
  for (const w of statuses) {
    const label = `worker ${w.id} (${w.tiers.join(", ")})`;
    if (!w.enabled) warn(`${label}: disabled.`);
    else if (w.kind === "claude") ok(`${label}: Claude Code subagent, model "${w.model}".`);
    else if (!w.health.installed) warn(`${label}: not available. ${w.health.hint ?? ""}`.trimEnd());
    else if (w.health.authenticated === false)
      warn(`${label}: not logged in. ${w.health.hint ?? "Log in to its CLI yourself."}`);
    else if (w.health.hint)
      warn(
        `${label}: installed${w.health.version ? ` (v${w.health.version})` : ""}. ${w.health.hint}`,
      );
    else ok(`${label}: ${w.health.version ? `v${w.health.version}, ` : ""}ready.`);
  }

  const url = `http://${config.monitor.host}:${config.monitor.port}`;
  if (await deps.monitorAnswers(url)) ok(`monitor answering at ${url}.`);
  else warn(`monitor not running at ${url}. Start it with \`yardmaster up\`.`);

  return finish(out, blocking);
}

function finish(out: (line: string) => void, blocking: number): number {
  out("");
  out(blocking ? `${blocking} problem(s) need fixing.` : "Yardmaster is ready.");
  return blocking ? 1 : 0;
}
