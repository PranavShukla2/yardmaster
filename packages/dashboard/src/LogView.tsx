import type { TaskStatus } from "@yardmaster/core";
import type { LogLine } from "@yardmaster/monitor";
import { useEffect, useRef, useState } from "react";

const TIME = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** Statuses where an empty log just means nothing was printed yet. */
const ACTIVE: readonly TaskStatus[] = ["queued", "running", "verifying"];

/** How close to the bottom (in px) still counts as "at the bottom". */
const BOTTOM_SLACK = 16;

/**
 * A task's output, coloured by stream. It follows new lines while scrolled to the bottom and
 * stops following once the reader scrolls up, until they scroll back or press "Follow".
 */
export function LogView(props: { lines: readonly LogLine[]; dropped: number; status: TaskStatus }) {
  const { lines, dropped } = props;
  const box = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    const el = box.current;
    if (following && el && lines.length > 0) el.scrollTop = el.scrollHeight;
  }, [lines, following]);

  const onScroll = () => {
    const el = box.current;
    if (el) setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK);
  };

  return (
    <>
      {dropped > 0 ? (
        <p className="hint">
          {dropped} earlier {dropped === 1 ? "line" : "lines"} not kept.
        </p>
      ) : null}
      {lines.length === 0 ? (
        <p className="empty">
          {ACTIVE.includes(props.status)
            ? "No output yet."
            : "No output kept for this task. The monitor keeps log lines in memory only, so output from before its last restart is gone."}
        </p>
      ) : null}
      <div
        ref={box}
        className="log"
        role="log"
        aria-live="polite"
        aria-label="Task output"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll it.
        tabIndex={0}
        onScroll={onScroll}
      >
        {lines.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines only append or drop from the front, so the absolute position is a stable id.
          <div key={dropped + i} className={`log-line log-${line.stream}`}>
            <time className="log-at" dateTime={line.at}>
              {TIME.format(new Date(line.at))}
            </time>
            {line.line}
          </div>
        ))}
      </div>
      {following ? null : (
        <button type="button" className="follow" onClick={() => setFollowing(true)}>
          Follow new output
        </button>
      )}
    </>
  );
}
