import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgyStreamReader } from "./stream.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean);

function render(lines: string[]): { reader: AgyStreamReader; out: string[] } {
  const reader = new AgyStreamReader();
  return { reader, out: lines.flatMap((line) => reader.read(line)) };
}

describe("AgyStreamReader", () => {
  it("renders a recorded successful run", () => {
    const { reader, out } = render(fixture("success.stream.jsonl"));
    expect(out).toEqual([
      "agy: started in /tmp/project (permissions proceed-in-sandbox)",
      "agy: run_command sleep 10 DONE",
      "  | Duration: 10s",
      "  | Command exited with code 0.",
      "  | ",
      "  | No output from the command.",
      "Launched `sleep 10`; waiting for it to finish.",
      "DONE",
      expect.stringMatching(/^agy: result SUCCESS in \d+\.\ds, 1 turn\(s\), \d+ tokens$/),
    ]);
    expect(reader.status).toBe("SUCCESS");
  });

  it("shows denied file writes with the reason, from the recorded sandboxed run", () => {
    const { reader, out } = render(fixture("sandboxed-run.stream.jsonl"));
    expect(out).toContain("agy: write_file /tmp/project/.yardmaster/worktrees/t1/inside.txt DONE");
    expect(out).toContain("agy: write_file /tmp/project/.yardmaster/worktrees/outside2.txt ERROR");
    expect(out).toContainEqual(expect.stringMatching(/^ {2}error: permission check failed/));
    expect(out).toContain("agy: denied write_file (Edit): headless mode can't ask for approval");
    expect(reader.status).toBe("SUCCESS");
  });

  it("shows auto-denied commands from the recorded run without session settings", () => {
    const { out } = render(fixture("command-denied.stream.jsonl"));
    expect(out).toContain("agy: started in /tmp/project (permissions request-review)");
    expect(out).toContain("agy: run_command ls ERROR");
    expect(out).toContain("agy: denied command (Bash): headless mode can't ask for approval");
  });

  it("passes through lines that aren't agy events", () => {
    const { reader, out } = render(["plain text", "{not json", '{"event":"later_kind"}', "[1]"]);
    expect(out).toEqual(["plain text", "{not json", '{"event":"later_kind"}', "[1]"]);
    expect(reader.status).toBeNull();
  });

  it("caps long tool output and reports errors and non-success statuses", () => {
    const output = Array.from({ length: 25 }, (_, i) => `line ${i}`).join("\r\n");
    const { reader, out } = render([
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "tool",
          state: "DONE",
          tool_name: "run_command",
          tool_info: { parameters: { CommandLine: "seq 25" }, output },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "subagent", state: "DONE" },
      }),
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", response: "", error: { message: "boom" } },
      }),
    ]);
    expect(out[0]).toBe("agy: run_command seq 25 DONE");
    expect(out.filter((line) => line.startsWith("  | line"))).toHaveLength(20);
    expect(out).toContain("  | ... 5 more line(s)");
    expect(out).toContain("agy: subagent DONE");
    expect(out).toContain("agy: result ERROR in 0.0s, 0 turn(s), 0 tokens");
    expect(out).toContain('agy: error: {"message":"boom"}');
    expect(reader.status).toBe("ERROR");
  });
});
