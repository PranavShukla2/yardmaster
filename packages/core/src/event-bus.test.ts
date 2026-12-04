import { describe, expect, it, vi } from "vitest";
import { EventBus } from "./event-bus.js";
import type { YardmasterEvents } from "./events.js";

type Events = { ping: { n: number }; pong: string };

function bus() {
  const errors: Array<[unknown, string]> = [];
  const b = new EventBus<Events>({ onError: (error, name) => errors.push([error, name]) });
  return { b, errors };
}

describe("EventBus", () => {
  it("delivers payloads to subscribers of that event only", () => {
    const { b } = bus();
    const ping = vi.fn();
    const pong = vi.fn();
    b.on("ping", ping);
    b.on("pong", pong);
    b.emit("ping", { n: 1 });
    expect(ping).toHaveBeenCalledWith({ n: 1 });
    expect(pong).not.toHaveBeenCalled();
  });

  it("runs handlers in subscription order", () => {
    const { b } = bus();
    const order: number[] = [];
    b.on("ping", () => order.push(1));
    b.on("ping", () => order.push(2));
    b.on("ping", () => order.push(3));
    b.emit("ping", { n: 0 });
    expect(order).toEqual([1, 2, 3]);
  });

  it("emitting with no subscribers is a no-op", () => {
    expect(() => bus().b.emit("pong", "x")).not.toThrow();
  });

  it("unsubscribes, idempotently, without leaking", () => {
    const { b } = bus();
    const h = vi.fn();
    const off = b.on("ping", h);
    off();
    off();
    b.emit("ping", { n: 1 });
    expect(h).not.toHaveBeenCalled();
    expect(b.listenerCount("ping")).toBe(0);
  });

  it("treats the same function subscribed twice as two subscriptions", () => {
    const { b } = bus();
    const h = vi.fn();
    const off1 = b.on("ping", h);
    b.on("ping", h);
    off1();
    b.emit("ping", { n: 1 });
    expect(h).toHaveBeenCalledTimes(1);
  });

  it("reports a throwing handler and still runs the rest", () => {
    const { b, errors } = bus();
    const boom = new Error("boom");
    const after = vi.fn();
    b.on("ping", () => {
      throw boom;
    });
    b.on("ping", after);
    b.emit("ping", { n: 1 });
    expect(after).toHaveBeenCalled();
    expect(errors).toEqual([[boom, "ping"]]);
  });

  it("reports a rejected async handler", async () => {
    const { b, errors } = bus();
    const boom = new Error("async boom");
    b.on("ping", async () => {
      throw boom;
    });
    b.emit("ping", { n: 1 });
    await vi.waitFor(() => expect(errors).toEqual([[boom, "ping"]]));
  });

  it("applies subscribe/unsubscribe during an emit from the next emit on", () => {
    const { b } = bus();
    const late = vi.fn();
    const second = vi.fn();
    let offSecond: () => void = vi.fn();
    b.on("ping", () => {
      b.on("ping", late);
      offSecond();
    });
    offSecond = b.on("ping", second);
    b.emit("ping", { n: 1 });
    expect(second).toHaveBeenCalledTimes(1);
    expect(late).not.toHaveBeenCalled();
    b.emit("ping", { n: 2 });
    expect(second).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("logs to console.error by default and when the reporter itself throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const plain = new EventBus<Events>();
    plain.on("pong", () => {
      throw new Error("x");
    });
    plain.emit("pong", "p");
    expect(spy).toHaveBeenCalledWith(
      '[yardmaster] a "pong" event handler failed:',
      expect.any(Error),
    );

    const broken = new EventBus<Events>({
      onError: () => {
        throw new Error("reporter down");
      },
    });
    broken.on("pong", () => {
      throw new Error("y");
    });
    expect(() => broken.emit("pong", "p")).not.toThrow();
    expect(spy).toHaveBeenLastCalledWith(
      "[yardmaster] event error reporter failed:",
      expect.any(Error),
      expect.any(Error),
    );
    spy.mockRestore();
  });
});

describe("YardmasterEvents", () => {
  it("types the bus by event name", () => {
    const b = new EventBus<YardmasterEvents>({ onError: vi.fn() });
    const lines: string[] = [];
    b.on("task.log", ({ line }) => lines.push(line));
    b.emit("task.log", {
      task_id: "t_1",
      stream: "stdout",
      line: "ok",
      at: "2026-12-04T00:00:00Z",
    });
    // Never called: this only checks that a wrong payload fails to typecheck.
    const _wrongPayload = () =>
      // @ts-expect-error: payload must match the event's type
      b.emit("task.log", { task_id: "t_1" });
    expect(typeof _wrongPayload).toBe("function");
    expect(lines).toEqual(["ok"]);
  });
});
