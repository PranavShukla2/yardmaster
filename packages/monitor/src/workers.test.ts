import { FakeAdapter, type WorkerAdapter } from "@yardmaster/adapters";
import {
  EventBus,
  parseConfig,
  resolveNewTask,
  type TaskStatus,
  type YardmasterBus,
  type YardmasterEvents,
} from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { QuotaWatch, workerStatuses } from "./workers.js";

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
        out_of_quota_since: null,
        kind: "cli",
        model: null,
        health: expect.objectContaining({ installed: true }),
      },
      {
        id: "claude-opus",
        enabled: true,
        tiers: ["deep"],
        out_of_quota_since: null,
        kind: "claude",
        model: "opus",
        health: null,
      },
      {
        id: "gemini",
        enabled: false,
        tiers: ["standard"],
        out_of_quota_since: null,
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
      { timeoutMs: 20 },
    );
    expect(hung?.health?.hint).toMatch(/no answer within 20 ms/);
  });
});

describe("QuotaWatch", () => {
  const transitioned = (bus: YardmasterBus, from: TaskStatus, to: TaskStatus, worker: string) =>
    bus.emit("task.transitioned", {
      from,
      task: { ...newTask(), worker, status: to, updated_at: `at ${from}→${to}` },
    });
  const newTask = () =>
    resolveNewTask({ title: "t", spec: "s", acceptance_commands: ["true"], labels: [] }, config, {
      id: "t1",
      now: "2026-12-13T10:00:00.000Z",
    });

  it("marks a worker out of quota until its next finished run", async () => {
    const bus: YardmasterBus = new EventBus<YardmasterEvents>();
    const quota = new QuotaWatch();
    const detach = quota.attach(bus);
    transitioned(bus, "running", "quota_exhausted", "fake");
    transitioned(bus, "quota_exhausted", "queued", "claude-opus");
    expect(quota.since("fake")).toBe("at running→quota_exhausted");
    expect(quota.since("claude-opus")).toBeNull();

    const [fake] = await workerStatuses(config, new Map([["fake", new FakeAdapter()]]), {
      outOfQuotaSince: quota.since,
    });
    expect(fake?.out_of_quota_since).toBe("at running→quota_exhausted");

    transitioned(bus, "running", "verifying", "fake");
    expect(quota.since("fake")).toBeNull();
    detach();
    transitioned(bus, "running", "quota_exhausted", "fake");
    expect(quota.since("fake")).toBeNull();
  });
});
