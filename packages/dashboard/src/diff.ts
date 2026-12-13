/** What one diff line is: an added, deleted or unchanged line, or a note such as "\ No newline". */
export type DiffLineKind = "add" | "del" | "context" | "meta";

/** One line of a hunk. `text` has no +/-/space prefix; numbers are null where they don't apply. */
export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

/** One `@@ … @@` hunk and its lines. */
export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

/** One file's part of a diff. `meta` holds the header lines before its first hunk. */
export interface DiffFile {
  path: string;
  meta: string[];
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses a unified diff (as `git diff` prints it) into files, hunks and numbered lines. Hunk
 * lengths from the `@@` headers decide where a hunk ends, so a deleted line that reads
 * "-- x" is never mistaken for a file header. Anything unrecognised is kept as meta.
 */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();

  const startFile = (path: string) => {
    file = { path, meta: [], hunks: [], additions: 0, deletions: 0 };
    files.push(file);
    hunk = undefined;
    return file;
  };

  for (const raw of lines) {
    const inHunk = hunk !== undefined && (oldLeft > 0 || newLeft > 0);
    if (!inHunk && raw.startsWith("diff --git ")) {
      const at = raw.lastIndexOf(" b/");
      startFile(at === -1 ? raw.slice(11) : raw.slice(at + 3)).meta.push(raw);
      continue;
    }
    const header = inHunk ? null : HUNK_HEADER.exec(raw);
    if (header) {
      hunk = { header: raw, lines: [] };
      (file ?? startFile("")).hunks.push(hunk);
      oldLine = Number(header[1]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLine = Number(header[3]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      continue;
    }
    if (hunk && (inHunk || raw.startsWith("\\"))) {
      const current: DiffFile = file ?? startFile("");
      const prefix = raw[0];
      const body = raw.slice(1);
      if (prefix === "+") {
        hunk.lines.push({ kind: "add", text: body, oldLine: null, newLine: newLine++ });
        newLeft--;
        current.additions++;
      } else if (prefix === "-") {
        hunk.lines.push({ kind: "del", text: body, oldLine: oldLine++, newLine: null });
        oldLeft--;
        current.deletions++;
      } else if (prefix === "\\") {
        hunk.lines.push({ kind: "meta", text: raw, oldLine: null, newLine: null });
      } else {
        // " x" is context; a bare "" is a blank context line whose space was stripped in transit.
        hunk.lines.push({ kind: "context", text: body, oldLine: oldLine++, newLine: newLine++ });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const current = file ?? startFile("");
    if (raw.startsWith("+++ ") && raw !== "+++ /dev/null") current.path = stripSide(raw);
    else if (raw.startsWith("--- ") && raw !== "--- /dev/null" && !current.path) {
      current.path = stripSide(raw);
    }
    current.meta.push(raw);
  }
  return files;
}

/** "+++ b/src/x.ts" → "src/x.ts". */
function stripSide(line: string): string {
  const path = line.slice(4);
  return /^[ab]\//.test(path) ? path.slice(2) : path;
}
