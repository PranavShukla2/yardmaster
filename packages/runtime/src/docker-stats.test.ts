import { describe, expect, it } from "vitest";
import { buildRunArgs } from "./docker-executor.js";
import { parseSizeMb, parseStatsLine, sampleTaskContainers } from "./docker-stats.js";

const statsRow = (name: string, mem: string, cpu: string) =>
  JSON.stringify({ Name: name, MemUsage: mem, CPUPerc: cpu, MemPerc: "1%" });

describe("parseSizeMb", () => {
  it("reads binary and decimal units into MiB", () => {
    expect(parseSizeMb("512MiB")).toBe(512);
    expect(parseSizeMb("1.5GiB")).toBe(1536);
    expect(parseSizeMb("2048KiB")).toBe(2);
    expect(parseSizeMb(" 0B ")).toBe(0);
    expect(parseSizeMb("1GB")).toBeCloseTo(953.67, 1);
    expect(parseSizeMb("lots")).toBeNull();
  });
});

describe("parseStatsLine", () => {
  it("reads memory, its limit and CPU from a docker stats JSON row", () => {
    expect(parseStatsLine(statsRow("c1", "100MiB / 2GiB", "150.25%"))).toEqual({
      name: "c1",
      usage: { memMb: 100, memLimitMb: 2048, cpuPercent: 150.25 },
    });
  });

  it("skips rows it can't read", () => {
    expect(parseStatsLine("not json")).toBeNull();
    expect(parseStatsLine(statsRow("c1", "-- / --", "--"))).toBeNull();
  });
});

describe("sampleTaskContainers", () => {
  it("maps containers to tasks by label and sums a task's containers", async () => {
    const calls: string[][] = [];
    const usage = await sampleTaskContainers(async (args) => {
      calls.push([...args]);
      if (args[0] === "ps") return "c1\tt_1\nc2\tt_2\nc3\tt_2\n";
      return [
        statsRow("c1", "10MiB / 1GiB", "5%"),
        statsRow("c2", "20MiB / 1GiB", "10%"),
        statsRow("c3", "30MiB / 1GiB", "20%"),
      ].join("\n");
    });
    expect(calls[0]).toEqual([
      "ps",
      "--filter",
      "label=yardmaster.task",
      "--format",
      '{{.Names}}\t{{.Label "yardmaster.task"}}',
    ]);
    expect(calls[1]).toEqual(["stats", "--no-stream", "--format", "json", "c1", "c2", "c3"]);
    expect(usage.get("t_1")).toEqual({ memMb: 10, memLimitMb: 1024, cpuPercent: 5 });
    expect(usage.get("t_2")).toEqual({ memMb: 50, memLimitMb: 2048, cpuPercent: 30 });
  });

  it("doesn't call docker stats when no task container is running", async () => {
    const calls: string[] = [];
    const usage = await sampleTaskContainers(async (args) => {
      calls.push(args[0] ?? "");
      return "";
    });
    expect(usage.size).toBe(0);
    expect(calls).toEqual(["ps"]);
  });
});

describe("task label", () => {
  it("labels a container with its task when one is given", () => {
    const limits = { image: "node:24", memMb: 512, cpus: 1 };
    expect(buildRunArgs("n", "true", "/w", limits, {}, "t_1").join(" ")).toContain(
      "--label yardmaster.task=t_1",
    );
    expect(buildRunArgs("n", "true", "/w", limits).join(" ")).not.toContain("yardmaster.task");
  });
});
