import { describe, expect, it } from "vitest";
import {
  buildReviewSpec,
  defuseMentions,
  fileFromDiff,
  formatComment,
  MAX_DIFF_CHARS,
  REVIEW_FILE,
  truncateDiff,
  ZWSP,
} from "./second-opinion.js";

const pr = {
  number: 7,
  title: "Add greeting",
  body: "Says hello.",
  url: "https://github.com/o/r/pull/7",
  baseRefName: "main",
  headRefName: "feat/7-greeting",
};
const prDiff = [
  "diff --git a/greeting.txt b/greeting.txt",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/greeting.txt",
  "@@ -0,0 +1 @@",
  "+hello",
  "",
].join("\n");

describe("second-opinion helpers", () => {
  it("cuts long diffs at a line boundary and says so in the spec", () => {
    expect(truncateDiff("a\nb\n", 10)).toEqual({ text: "a\nb\n", truncated: false });
    expect(truncateDiff("aaaa\nbbbb\ncccc\n", 12)).toEqual({ text: "aaaa\nbbbb", truncated: true });

    const spec = buildReviewSpec(pr, prDiff);
    expect(spec).toContain('pull request #7 ("Add greeting", feat/7-greeting into main)');
    expect(spec).toContain(REVIEW_FILE);
    expect(spec).toContain("Says hello.");
    expect(spec).toContain("+hello");
    expect(spec).toMatch(/No issues found/);
    expect(spec).not.toMatch(/cut to/);
    const huge = `${prDiff}${"+x\n".repeat(MAX_DIFF_CHARS)}`;
    expect(buildReviewSpec(pr, huge)).toMatch(/cut to its first \d+ of \d+ characters/);
    expect(buildReviewSpec(pr, huge).length).toBeLessThan(MAX_DIFF_CHARS + 2_000);
  });

  it("reads one file's added content out of a diff", () => {
    const diff = [
      "diff --git a/other.md b/other.md",
      "@@ -0,0 +1 @@",
      "+not this",
      `diff --git a/${REVIEW_FILE} b/${REVIEW_FILE}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${REVIEW_FILE}`,
      "@@ -0,0 +1,3 @@",
      "+## Correctness bugs",
      "+",
      "+No issues found.",
      "\\ No newline at end of file",
    ].join("\n");
    expect(fileFromDiff(diff, REVIEW_FILE)).toBe("## Correctness bugs\n\nNo issues found.");
    expect(fileFromDiff(diff, "missing.md")).toBeNull();
  });

  it("labels the comment, redacts secrets and defuses mentions outside code", () => {
    const comment = formatComment(
      "See @alice and `@types/node`.\nkey sk-ant-abcdefghijklmnop leaked",
      { worker: "opencode", model: "opencode/m-free", taskId: "t1", truncated: true },
    );
    expect(comment).toMatch(/^> \*\*Second opinion from `opencode` \(`opencode\/m-free`\)/);
    expect(comment).toContain("task `t1`");
    expect(comment).toContain("Not a Claude review");
    expect(comment).toContain(`cut to ${MAX_DIFF_CHARS} characters`);
    expect(comment).toContain(`@${ZWSP}alice`);
    expect(comment).toContain("`@types/node`");
    expect(comment).not.toContain("sk-ant-");
    expect(defuseMentions("mail a@b.c")).toBe("mail a@b.c");
    expect(
      formatComment("ok", { worker: "w", model: null, taskId: "t", truncated: false }),
    ).toMatch(/its default model/);
  });
});
