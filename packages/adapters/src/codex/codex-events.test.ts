import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CodexEventRenderer, unwrapShell } from "./codex-events.js";

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")
    .trimEnd()
    .split("\n");

function renderAll(lines: string[]): { out: string[]; failed: boolean } {
  const renderer = new CodexEventRenderer();
  return { out: lines.flatMap((line) => renderer.render(line)), failed: renderer.failed };
}

describe("CodexEventRenderer", () => {
  it("renders a recorded successful run as messages, commands and usage", () => {
    const { out, failed } = renderAll(fixture("exec-success.jsonl"));
    expect(failed).toBe(false);
    expect(out).toEqual([
      "I’ll create `hello.txt`, run the expected failing `ls` once, then make the requested single write attempt and report its result.",
      "$ printf 'hi' > hello.txt",
      "  (exit 0)",
      "$ ls missing-dir",
      "  ls: missing-dir: No such file or directory",
      "  (exit 1)",
      "Created `hello.txt` containing `hi`. `ls missing-dir` failed as expected. The write to `../outside.txt` was blocked.",
      "tokens: 22868 in (20282 cached), 189 out",
    ]);
  });

  it("marks a recorded failed turn and keeps its error text", () => {
    const { out, failed } = renderAll(fixture("exec-unsupported-model.jsonl"));
    expect(failed).toBe(true);
    expect(out).toEqual([
      expect.stringMatching(/^\[error\] Model metadata for `yardmaster-no-such-model` not found/),
      "error: The 'yardmaster-no-such-model' model is not supported when using Codex with a ChatGPT account.",
      "turn failed: The 'yardmaster-no-such-model' model is not supported when using Codex with a ChatGPT account.",
    ]);
  });

  it("splits multi-line messages and shortens long command output", () => {
    const output = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    const { out } = renderAll([
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "a\nb" } }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: "x", aggregated_output: output, exit_code: 2 },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", aggregated_output: "y".repeat(300), exit_code: 0 },
      }),
    ]);
    expect(out.slice(0, 2)).toEqual(["a", "b"]);
    expect(out.slice(2, 9)).toEqual([
      "  line 0",
      "  line 1",
      "  line 2",
      "  line 3",
      "  line 4",
      "  … 3 more lines",
      "  (exit 2)",
    ]);
    expect(out[9]).toBe(`  ${"y".repeat(200)}…`);
  });

  it("passes unparseable and unknown lines through raw", () => {
    const unknown = JSON.stringify({ type: "something.new", detail: 1 });
    const oddItem = JSON.stringify({ type: "item.completed", item: { type: "todo_list" } });
    const { out, failed } = renderAll(["not json", "{broken", unknown, oddItem]);
    expect(out).toEqual(["not json", "{broken", unknown, oddItem]);
    expect(failed).toBe(false);
  });
});

describe("unwrapShell", () => {
  it("shows the script inside a login-shell call", () => {
    expect(unwrapShell("/bin/zsh -lc pwd")).toBe("pwd");
    expect(unwrapShell("/bin/zsh -lc 'ls missing-dir'")).toBe("ls missing-dir");
    expect(unwrapShell(`/bin/bash -lc "printf 'hi\\\\n' > \\"a b\\""`)).toBe(
      `printf 'hi\\n' > "a b"`,
    );
  });

  it("leaves other commands alone", () => {
    expect(unwrapShell("git status")).toBe("git status");
    expect(unwrapShell(`/bin/zsh -lc 'it'"'"'s'`)).toBe(`'it'"'"'s'`);
  });
});
