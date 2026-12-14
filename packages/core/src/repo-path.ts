import { posix } from "node:path";
import { z } from "zod";

/**
 * A path inside the repository, relative to its root, in git's forward-slash form. It can't
 * leave the repository (no absolute paths, no ".." that climbs out), can't name git's own
 * `.git` data, and carries no control characters, so it is safe to hand to git as a literal path.
 */
export const RepoPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((p) => !p.includes("\\") && ![...p].some((c) => c.charCodeAt(0) < 0x20), {
    error: "use forward slashes and no control characters",
  })
  .refine((p) => !p.startsWith("/"), { error: "use a path relative to the repository root" })
  .transform((p) => posix.normalize(p).replace(/\/+$/, ""))
  .refine((p) => p !== "." && p !== "" && p !== ".." && !p.startsWith("../"), {
    error: "name a file or folder inside the repository",
  })
  .refine((p) => !p.split("/").includes(".git"), { error: "git's own data can't be discarded" });
