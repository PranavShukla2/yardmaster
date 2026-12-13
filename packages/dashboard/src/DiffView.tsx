import type { DiffStats } from "@yardmaster/core";
import { Fragment } from "react";
import type { DiffFile, DiffLineKind } from "./diff.js";

const SIGN: Record<DiffLineKind, string> = { add: "+", del: "-", context: " ", meta: "" };

/** Header lines the file heading already says; the rest (renames, modes, binary) are shown. */
const HIDDEN_META = /^(diff --git |index |--- |\+\+\+ )/;

/** A task's diff, one section per file, with old/new line numbers and +/− colouring. */
export function DiffView(props: {
  files: DiffFile[] | null;
  noDiff: string | null;
  stats: DiffStats | null;
}) {
  const { files } = props;
  if (props.noDiff !== null) return <p className="empty">{props.noDiff}</p>;
  if (files === null) return <p className="empty">Loading the diff…</p>;
  if (files.length === 0) return <p className="empty">No changes yet.</p>;
  const stats = props.stats ?? {
    files_changed: files.length,
    insertions: files.reduce((sum, f) => sum + f.additions, 0),
    deletions: files.reduce((sum, f) => sum + f.deletions, 0),
  };
  return (
    <>
      <p className="stats">
        +{stats.insertions} −{stats.deletions} in {stats.files_changed}{" "}
        {stats.files_changed === 1 ? "file" : "files"}
      </p>
      {files.map((file, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a diff is replaced whole, never reordered.
        <DiffFileView key={`${i}:${file.path}`} file={file} />
      ))}
    </>
  );
}

function DiffFileView({ file }: { file: DiffFile }) {
  const name = file.path || "(unnamed file)";
  return (
    <section className="diff-file" aria-label={name}>
      <h3>
        <code>{name}</code>{" "}
        <span className="stats">
          +{file.additions} −{file.deletions}
        </span>
      </h3>
      {file.meta
        .filter((line) => !HIDDEN_META.test(line))
        .map((line) => (
          <p key={line} className="diff-note">
            {line}
          </p>
        ))}
      {file.hunks.length > 0 ? (
        <div className="diff-scroll">
          <table className="diff">
            <tbody>
              {file.hunks.map((hunk, h) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: hunks never reorder.
                <Fragment key={h}>
                  <tr className="diff-hunk">
                    <td colSpan={3}>{hunk.header}</td>
                  </tr>
                  {hunk.lines.map((line, l) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: lines never reorder.
                    <tr key={l} className={`diff-${line.kind}`}>
                      <td className="ln">{line.oldLine ?? ""}</td>
                      <td className="ln">{line.newLine ?? ""}</td>
                      <td className="code">
                        {SIGN[line.kind]}
                        {line.text}
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
