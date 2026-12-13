import { CodexAdapter } from "@yardmaster/adapters";
import { parseConfig } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { adaptersFor } from "./adapters.js";

describe("adaptersFor", () => {
  it("builds the Codex adapter with the worker's model", () => {
    const config = parseConfig({ version: 1, workers: [{ id: "codex", model: "gpt-6-luna" }] });
    const warnings: string[] = [];
    const codex = adaptersFor(config, (line) => warnings.push(line)).get("codex");
    expect(codex).toBeInstanceOf(CodexAdapter);
    expect((codex as CodexAdapter).args("/w")).toContain("gpt-6-luna");
    expect(warnings).toEqual([]);
  });
});
