import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DiffView } from "./DiffView.js";
import { parseDiff } from "./diff.js";

const DIFF = `diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
index 1111111..2222222 100644
--- a/old.ts
+++ b/new.ts
@@ -4,2 +4,2 @@ fn
 keep
-was
+now
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
`;

const render = (props: Partial<Parameters<typeof DiffView>[0]>) =>
  renderToStaticMarkup(<DiffView files={null} noDiff={null} stats={null} {...props} />);

describe("DiffView", () => {
  it("renders each file with numbered, marked lines and its own counts", () => {
    const html = render({ files: parseDiff(DIFF) });
    expect(html).toContain("+1 −1 in 2 files");
    expect(html).toContain(
      '<section class="diff-file" aria-label="new.ts"><h3><code>new.ts</code>',
    );
    expect(html).toContain('<p class="diff-note">rename from old.ts</p>');
    expect(html).not.toContain("1111111");
    expect(html).toContain('<tr class="diff-hunk"><td colSpan="3">@@ -4,2 +4,2 @@ fn</td></tr>');
    expect(html).toContain('<tr class="diff-context"><td class="ln">4</td><td class="ln">4</td>');
    expect(html).toContain(
      '<tr class="diff-del"><td class="ln">5</td><td class="ln"></td><td class="code">-was</td>',
    );
    expect(html).toContain(
      '<tr class="diff-add"><td class="ln"></td><td class="ln">5</td><td class="code">+now</td>',
    );
    expect(html).toContain("Binary files a/logo.png and b/logo.png differ");
  });

  it("prefers the task's diff_stats for the summary", () => {
    const stats = { files_changed: 1, insertions: 9, deletions: 0 };
    expect(render({ files: parseDiff(DIFF), stats })).toContain("+9 −0 in 1 file");
  });

  it("explains a missing or empty diff", () => {
    expect(render({ noDiff: "Task t1 hasn't started yet, so it has no diff." })).toContain(
      "hasn&#x27;t started yet",
    );
    expect(render({})).toContain("Loading the diff…");
    expect(render({ files: [] })).toContain("No changes yet.");
  });
});
