import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * An abort reason meaning a task broke one of its resource caps. Aborting a running attempt
 * with this ends the task in `cap_exceeded` instead of `cancelled`.
 */
export class CapExceeded extends Error {
  override readonly name = "CapExceeded";
  constructor(
    readonly cap: "disk_mb" | "mem_mb" | "timeout_s",
    message: string,
  ) {
    super(message);
  }
}

/** True when `signal` was aborted because a cap was exceeded. */
export function abortedByCap(signal: AbortSignal): CapExceeded | null {
  return signal.aborted && signal.reason instanceof CapExceeded ? signal.reason : null;
}

/**
 * Total size in bytes of the regular files under `dir`, without following symlinks (a worker
 * could link to a huge file elsewhere). Entries that vanish mid-walk are skipped, since a
 * running worker creates and deletes files all the time.
 */
export async function directorySizeBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isGone(error)) return 0;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySizeBytes(path);
    } else if (entry.isFile()) {
      try {
        total += (await lstat(path)).size;
      } catch (error) {
        if (!isGone(error)) throw error;
        // Deleted between readdir and lstat: it no longer takes space.
      }
    }
  }
  return total;
}

const isGone = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
