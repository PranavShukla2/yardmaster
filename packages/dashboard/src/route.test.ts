import { TaskIdSchema } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { hrefOf, routeOf } from "./route.js";

describe("routes", () => {
  it("reads task pages from the hash and falls back to the board", () => {
    expect(routeOf("#/tasks/t-1_a")).toEqual({ view: "task", id: "t-1_a" });
    for (const hash of ["", "#", "#/", "#/tasks/", "#/tasks/a/b", "#/workers", "#tasks/a"]) {
      expect(routeOf(hash)).toEqual({ view: "board" });
    }
  });

  it("accepts exactly the ids TaskIdSchema accepts", () => {
    const ids = ["a", "A9", "x".repeat(64), "x".repeat(65), "-a", "_a", "a.b", "a%2Fb", "..", "é"];
    for (const id of ids) {
      expect(routeOf(`#/tasks/${id}`).view === "task", id).toBe(TaskIdSchema.safeParse(id).success);
    }
  });

  it("round-trips through hrefOf", () => {
    for (const route of [{ view: "board" }, { view: "task", id: "t1" }] as const) {
      expect(routeOf(hrefOf(route))).toEqual(route);
    }
  });
});
