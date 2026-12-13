import { describe, expect, it } from "vitest";
import { parseDiff } from "./diff.js";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@ export function a() {
 const x = 1;
--- a/looks-like-a-header
+const y = 2;

@@ -10 +10,2 @@
-end
+end;
+// done
\\ No newline at end of file
diff --git a/old.ts b/old.ts
deleted file mode 100644
--- a/old.ts
+++ /dev/null
@@ -1 +0,0 @@
-gone
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
`;

describe("parseDiff", () => {
  const [a, old, logo] = parseDiff(DIFF);

  it("splits files and takes paths from the +++/--- headers", () => {
    expect(parseDiff(DIFF).map((f) => f.path)).toEqual(["src/a.ts", "old.ts", "logo.png"]);
    expect(old?.meta).toContain("deleted file mode 100644");
    expect(logo?.meta).toEqual([
      "diff --git a/logo.png b/logo.png",
      "Binary files a/logo.png and b/logo.png differ",
    ]);
    expect(logo?.hunks).toEqual([]);
  });

  it("numbers lines and uses hunk lengths, not line text, to find where a hunk ends", () => {
    expect(a?.hunks.map((h) => h.header)).toEqual([
      "@@ -1,3 +1,3 @@ export function a() {",
      "@@ -10 +10,2 @@",
    ]);
    expect(a?.hunks[0]?.lines).toEqual([
      { kind: "context", text: "const x = 1;", oldLine: 1, newLine: 1 },
      { kind: "del", text: "-- a/looks-like-a-header", oldLine: 2, newLine: null },
      { kind: "add", text: "const y = 2;", oldLine: null, newLine: 2 },
      { kind: "context", text: "", oldLine: 3, newLine: 3 },
    ]);
    expect(a?.hunks[1]?.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["del", 10, null],
      ["add", null, 10],
      ["add", null, 11],
      ["meta", null, null],
    ]);
    expect([a?.additions, a?.deletions, old?.deletions]).toEqual([3, 2, 1]);
  });

  it("returns no files for an empty diff", () => {
    expect(parseDiff("")).toEqual([]);
  });
});
