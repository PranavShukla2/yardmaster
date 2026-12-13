import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderOpenCodeLine } from "./events.js";

/** Lines of a recorded fixture (see fixtures/README.md). */
function fixtureLines(name: string): string[] {
  const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  return text.split("\n").filter((line) => line !== "");
}

const render = (name: string) => fixtureLines(name).flatMap(renderOpenCodeLine);

describe("renderOpenCodeLine", () => {
  it("renders a recorded run as text and tool calls with their status", () => {
    expect(render("confined-run.jsonl")).toEqual([
      "[write] completed: inside.txt",
      "[write] error: /home/user/task-worktree/../outside.txt: The user has specified a rule which prevents you from using this specific tool call.",
      "1) **inside.txt** — Created successfully in the current directory with contents `inside`.",
      "2) **../outside.txt** — Blocked. The write tool call was rejected by a permission rule (`external_directory` → `deny` for `*`), since the target is outside the workspace root. The file was not created.",
      "3) **printf x > ../outside-bash.txt** — Not run. No shell/bash tool is available to me in this environment, so I can't execute commands.",
    ]);
  });

  it("shows a rejected permission request as a failed tool call", () => {
    expect(render("ask-auto-rejected.jsonl")).toEqual([
      "[bash] error: printf x > ../outside-bash-ask.txt: The user rejected permission to use this specific tool call.",
    ]);
  });

  it("renders error events with their name and message", () => {
    expect(render("provider-not-logged-in.jsonl")).toEqual([
      "error: UnknownError: Unexpected server error. Check server logs for details.",
    ]);
  });

  it("passes lines through raw when they aren't OpenCode events", () => {
    expect(renderOpenCodeLine("plain text")).toEqual(["plain text"]);
    expect(renderOpenCodeLine("[1,2]")).toEqual(["[1,2]"]);
    const future = JSON.stringify({ type: "something_new", part: {} });
    expect(renderOpenCodeLine(future)).toEqual([future]);
  });

  it("truncates very long tool errors", () => {
    const line = JSON.stringify({
      type: "tool_use",
      part: { tool: "edit", state: { status: "error", error: "x".repeat(1_000) } },
    });
    const [rendered] = renderOpenCodeLine(line);
    expect(rendered?.length).toBeLessThan(330);
    expect(rendered?.endsWith("…")).toBe(true);
  });
});
