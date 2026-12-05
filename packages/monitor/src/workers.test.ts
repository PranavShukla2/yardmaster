import { FakeAdapter, type WorkerAdapter } from "@yardmaster/adapters";
import { parseConfig } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { workerStatuses } from "./workers.js";

const config = parseConfig({
  version: 1,
  workers: [
    { id: "fake", tiers: ["fast", "standard"] },
    { id: "claude-opus", tiers: ["deep"] },
    { id: "gemini", enabled: false },
  ],
});

describe("workerStatuses", () => {
  it("reports Claude routes without a check and CLI workers through detect()", async () => {
    const statuses = await workerStatuses(config, new Map([["fake", new FakeAdapter()]]));
    expect(statuses).toEqual([
      {
        id: "fake",
        enabled: true,
        tiers: ["fast", "standard"],
        kind: "cli",
        model: null,
        health: expect.objectContaining({ installed: true }),
      },
      {
        id: "claude-opus",
        enabled: true,
        tiers: ["deep"],
        kind: "claude",
        model: "opus",
        health: null,
      },
      {
        id: "gemini",
        enabled: false,
        tiers: ["standard"],
        kind: "cli",
        model: null,
        health: expect.objectContaining({
          installed: false,
          hint: expect.stringMatching(/no adapter for "gemini"/),
        }),
      },
    ]);
  });

  it("turns a throwing or hanging detect() into an unhealthy entry", async () => {
    const broken = (detect: WorkerAdapter["detect"]): WorkerAdapter =>
      Object.assign(new FakeAdapter(), { detect });
    const one = parseConfig({ version: 1, workers: [{ id: "fake" }] });

    const [threw] = await workerStatuses(
      one,
      new Map([
        ["fake", broken(async () => Promise.reject(new Error("token=sk-ant-abc123456789xyz")))],
      ]),
    );
    expect(threw?.health).toMatchObject({
      installed: false,
      hint: expect.stringContaining("yardmaster doctor"),
    });
    expect(threw?.health?.hint).not.toContain("sk-ant-abc123456789xyz");

    const [hung] = await workerStatuses(
      one,
      new Map([
        [
          "fake",
          broken(
            () =>
              new Promise(() => {
                // never settles: simulates a CLI that hangs
              }),
          ),
        ],
      ]),
      20,
    );
    expect(hung?.health?.hint).toMatch(/no answer within 20 ms/);
  });
});
