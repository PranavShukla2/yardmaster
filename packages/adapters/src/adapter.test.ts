import { describe, expect, it } from "vitest";
import { classifyByPatterns } from "./adapter.js";

const patterns = { quota: /quota exceeded|429/i, auth: /not logged in/i, crash: /panic:/ };

describe("classifyByPatterns", () => {
  it.each([
    ["Error: Quota exceeded for today", 1, "quota"],
    ["HTTP 429 Too Many Requests", 1, "quota"],
    ["You are not logged in", 1, "auth"],
    ["panic: nil pointer", 2, "crash"],
    ["something else", 1, "unknown"],
    ["429 but killed", null, "timeout"],
  ] as const)("%j (exit %s) → %s", (output, code, kind) => {
    expect(classifyByPatterns(output, code, patterns)).toBe(kind);
  });

  it("prefers quota over auth when both match", () => {
    expect(classifyByPatterns("not logged in; quota exceeded", 1, patterns)).toBe("quota");
  });

  it("treats a crash pattern as optional", () => {
    expect(classifyByPatterns("panic: x", 1, { quota: /q/, auth: /a^/ })).toBe("unknown");
  });
});
