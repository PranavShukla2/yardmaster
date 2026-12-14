import { describe, expect, it } from "vitest";
import { RepoPathSchema } from "./repo-path.js";

describe("RepoPathSchema", () => {
  it("accepts paths inside the repository and normalizes them", () => {
    expect(RepoPathSchema.parse("src/a.ts")).toBe("src/a.ts");
    expect(RepoPathSchema.parse(" ./.noop ")).toBe(".noop");
    expect(RepoPathSchema.parse("src/../b.ts")).toBe("b.ts");
    expect(RepoPathSchema.parse("scratch/")).toBe("scratch");
  });

  it.each([
    ["", "empty"],
    ["/etc/passwd", "absolute"],
    ["..", "the parent"],
    ["../outside.txt", "outside"],
    ["src/../../outside.txt", "climbs out after normalizing"],
    [".", "the root itself"],
    [".git/config", "git's data"],
    ["sub/.git/HEAD", "a nested git dir"],
    ["a\\b", "a backslash"],
    ["a\nb", "a newline"],
  ])("rejects %j (%s)", (path) => {
    expect(RepoPathSchema.safeParse(path).success).toBe(false);
  });
});
