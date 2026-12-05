import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { abortedByCap, CapExceeded, directorySizeBytes } from "./caps.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yardmaster-caps-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("directorySizeBytes", () => {
  it("sums files in nested folders without following symlinks", async () => {
    writeFileSync(join(dir, "a.txt"), "x".repeat(100));
    mkdirSync(join(dir, "sub/deeper"), { recursive: true });
    writeFileSync(join(dir, "sub/deeper/b.bin"), Buffer.alloc(2_000));
    const outside = mkdtempSync(join(tmpdir(), "yardmaster-big-"));
    writeFileSync(join(outside, "huge"), Buffer.alloc(50_000));
    symlinkSync(join(outside, "huge"), join(dir, "link"));
    symlinkSync(outside, join(dir, "linkdir"));
    try {
      expect(await directorySizeBytes(dir)).toBe(2_100);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("treats a missing directory as empty", async () => {
    expect(await directorySizeBytes(join(dir, "nope"))).toBe(0);
  });
});

describe("abortedByCap", () => {
  it("recognises only cap aborts", () => {
    const capped = new AbortController();
    capped.abort(new CapExceeded("disk_mb", "too big"));
    expect(abortedByCap(capped.signal)?.cap).toBe("disk_mb");
    const plain = new AbortController();
    plain.abort();
    expect(abortedByCap(plain.signal)).toBeNull();
    expect(abortedByCap(new AbortController().signal)).toBeNull();
  });
});
