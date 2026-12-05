import type { Config } from "@yardmaster/core";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

function hostnameOf(hostHeader: string): string {
  // "127.0.0.1:4317" → "127.0.0.1", "[::1]:4317" → "::1"
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(hostHeader);
  return bracketed?.[1] ?? hostHeader.replace(/:\d+$/, "");
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(origin).hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

/**
 * Why a request to the monitor must be refused, or null if it's fine. The monitor can create,
 * accept and cancel tasks and streams their logs, and a web page in the user's browser can
 * reach 127.0.0.1. So a non-loopback Host (DNS rebinding) or Origin (another site) is refused,
 * unless the user opted into `monitor.allow_remote`.
 */
export function refuseReason(
  headers: { host?: string | undefined; origin?: string | undefined },
  config: Config,
): string | null {
  if (config.monitor.allow_remote) return null;
  if (!LOOPBACK_HOSTNAMES.has(hostnameOf(headers.host ?? ""))) {
    return "This monitor only accepts requests addressed to localhost.";
  }
  if (headers.origin !== undefined && !isLoopbackOrigin(headers.origin)) {
    return `Requests from ${headers.origin} are not allowed; the monitor only serves its local dashboard.`;
  }
  return null;
}
