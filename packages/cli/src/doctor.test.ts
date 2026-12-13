import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "./doctor.js";

let dir: string;
let lines: string[];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-doctor-")));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  lines = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const config = (c: object) => writeFileSync(join(dir, "yardmaster.config.json"), JSON.stringify(c));
const doctor = (deps: { docker?: boolean; monitor?: boolean } = {}) =>
  runDoctor(
    { configPath: join(dir, "yardmaster.config.json"), repoDir: dir },
    (l) => lines.push(l),
    {
      dockerAvailable: async () => deps.docker ?? false,
      monitorAnswers: async () => deps.monitor ?? false,
    },
  );

describe("yardmaster doctor", () => {
  it("passes with warnings when only optional things are missing", async () => {
    config({
      version: 1,
      workers: [{ id: "fake" }, { id: "gemini" }, { id: "claude-opus", tiers: ["deep"] }],
    });
    expect(await doctor({ docker: true })).toBe(0);
    expect(lines).toEqual([
      `✓ git repository: ${dir}`,
      `✓ config: ${join(dir, "yardmaster.config.json")}`,
      "! container isolation: unavailable (isolation.image is null), so acceptance commands run on the host. Docker is running: set isolation.image to use it.",
      "✓ worker fake (standard): v0.0.0-fake, ready.",
      '! worker gemini (standard): not available. This Yardmaster version has no adapter for "gemini"; remove it from workers in yardmaster.config.json.',
      '✓ worker claude-opus (deep): Claude Code subagent, model "opus".',
      "! monitor not running at http://127.0.0.1:4317. Start it with `yardmaster up`.",
      "",
      "Yardmaster is ready.",
    ]);
  });

  it("checks an OpenCode worker and shows its hint when it needs a model", async () => {
    // A stand-in `opencode` on PATH, so the check doesn't depend on the real CLI.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\necho 1.19.6\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    try {
      config({ version: 1, workers: [{ id: "opencode" }] });
      expect(await doctor()).toBe(0);
      expect(lines).toContainEqual(
        expect.stringMatching(
          /^! worker opencode \(standard\): installed \(v1\.19\.6\)\. To use it, set "model" .*opencode\/deepseek-v4\.1-flash-free/,
        ),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails when Docker is required but down, or no workers are configured", async () => {
    config({ version: 1, isolation: { image: "node:24" } });
    expect(await doctor({ monitor: true })).toBe(1);
    expect(lines).toContain(
      '✗ isolation.image is "node:24" but Docker isn\'t answering. Start Docker Desktop, OrbStack or Colima, or set isolation.image to null.',
    );
    expect(lines).toContain("✗ No workers are configured. Add some to workers in the config.");
    expect(lines).toContain("✓ monitor answering at http://127.0.0.1:4317.");
    expect(lines.at(-1)).toBe("2 problem(s) need fixing.");
  });

  it("stops at a missing config, and flags a directory that isn't a repo", async () => {
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    expect(await doctor()).toBe(1);
    expect(lines[0]).toMatch(/^✗ .* is not a git repository/);
    expect(lines[1]).toMatch(/^✗ No config file at .*yardmaster init/);
    expect(lines.at(-1)).toBe("2 problem(s) need fixing.");
  });
});
