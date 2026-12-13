import type { ReactNode } from "react";
import { isWaitingForClaude } from "./board.js";
import { DiffView } from "./DiffView.js";
import type { DetailSnapshot, TaskInfo } from "./detail.js";
import { LogView } from "./LogView.js";
import type { ConnectionState } from "./live.js";
import { ResourceMeters } from "./ResourceMeters.js";
import { isSampled, type ResourceSample } from "./resources.js";
import { ConnectionStatus } from "./TaskBoard.js";

/** One task's page: what it is, where it stands, and how it got there. */
export function TaskPage(props: {
  id: string;
  detail: DetailSnapshot;
  connection: ConnectionState;
  /** The task's latest resource sample, from the board's stream. */
  resources?: ResourceSample | undefined;
}) {
  const { detail, id } = props;
  return (
    <div className="app">
      <header className="header">
        <nav aria-label="Task page">
          <a className="back" href="#/">
            ← All tasks
          </a>
        </nav>
        <ConnectionStatus connection={props.connection} />
      </header>
      {detail.error ? (
        <p className="error" role="alert">
          {detail.error}
        </p>
      ) : null}
      <main className="task-page">
        {detail.status === "not_found" ? (
          <>
            <h1>No such task</h1>
            <p>
              The monitor has no task <code>{id}</code>. Check the link, or go back to the board.
            </p>
          </>
        ) : detail.info ? (
          <TaskDetails info={detail.info} detail={detail} resources={props.resources} />
        ) : (
          <p className="hint">
            Loading task <code>{id}</code>…
          </p>
        )}
      </main>
    </div>
  );
}

function TaskDetails(props: {
  info: TaskInfo;
  detail: DetailSnapshot;
  resources: ResourceSample | undefined;
}) {
  const { info, detail } = props;
  const { task, history, handoff } = info;
  const waiting = isWaitingForClaude(task);
  return (
    <>
      <div className="task-head">
        <h1>{task.title}</h1>
        <dl className="facts">
          <Fact term="Id">
            <code>{task.id}</code>
          </Fact>
          <Fact term="Status">
            <span className={`badge ${waiting ? "badge-claude" : `badge-${task.status}`}`}>
              {waiting ? "waiting for Claude Code" : task.status.replaceAll("_", " ")}
            </span>
          </Fact>
          <Fact term="Worker">{[task.worker, ...task.fallback_chain].join(" → ")}</Fact>
          <Fact term="Tier">
            <span className={`tier tier-${task.tier}`}>{task.tier}</span> ({task.tier_source})
          </Fact>
          <Fact term="Retries">{`${task.attempts} of ${task.budgets.max_retries}`}</Fact>
          <Fact term="Branch">{task.branch ? <code>{task.branch}</code> : "none yet"}</Fact>
          <Fact term="Updated">
            <When at={task.updated_at} />
          </Fact>
        </dl>
      </div>
      {isSampled(task.status) ? (
        <Section id="resources" title="Resources">
          {props.resources ? null : (
            <p className="empty">
              No readings yet. Disk is sampled every few seconds; memory and CPU only while
              acceptance commands run in Docker.
            </p>
          )}
          <ResourceMeters sample={props.resources} budgets={task.budgets} />
        </Section>
      ) : null}
      <Section id="spec" title="Spec">
        <pre className="text">{task.spec}</pre>
      </Section>
      <Section id="acceptance" title="Acceptance commands">
        <ul className="commands">
          {task.acceptance_commands.map((command, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: commands may repeat and never reorder.
            <li key={`${i}:${command}`}>
              <code>{command}</code>
            </li>
          ))}
        </ul>
      </Section>
      {task.result_summary ? (
        <Section id="result" title="Result">
          <pre className="text">{task.result_summary}</pre>
        </Section>
      ) : null}
      {handoff ? (
        <Section id="handoff" title="Waiting for Claude Code">
          <p>
            Claude Code runs this task as a subagent with model <code>{handoff.model}</code> in{" "}
            <code>{handoff.worktree_path}</code>, then hands it back with <code>submit_task</code>.
          </p>
          <details>
            <summary>Prompt for the subagent</summary>
            <pre className="text">{handoff.prompt}</pre>
          </details>
        </Section>
      ) : null}
      <Section id="feedback" title={`Feedback (${task.feedback.length})`}>
        {task.feedback.length === 0 ? <p className="empty">No feedback yet.</p> : null}
        <ol className="feedback">
          {task.feedback.map((item) => (
            <li key={`${item.attempt}:${item.created_at}`}>
              <p className="meta">
                {`Attempt ${item.attempt} · ${item.source} · `}
                <When at={item.created_at} />
              </p>
              <pre className="text">{item.message}</pre>
            </li>
          ))}
        </ol>
      </Section>
      <Section id="history" title="History">
        <table className="history">
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col">To</th>
              <th scope="col">When</th>
            </tr>
          </thead>
          <tbody>
            {history.map((step) => (
              <tr key={`${step.at}:${step.from}:${step.to}`}>
                <td>{step.from === null ? "created" : step.from.replaceAll("_", " ")}</td>
                <td>{step.to.replaceAll("_", " ")}</td>
                <td>
                  <When at={step.at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Section id="output" title="Output">
        <LogView lines={detail.logs} dropped={detail.dropped} status={task.status} />
      </Section>
      <Section id="diff" title="Diff">
        <DiffView files={detail.diff} noDiff={detail.noDiff} stats={task.diff_stats} />
      </Section>
    </>
  );
}

/** A titled part of the page, labelled by its heading for screen readers. */
export function Section(props: { id: string; title: string; children: ReactNode }) {
  const headingId = `section-${props.id}`;
  return (
    <section className="panel" aria-labelledby={headingId}>
      <h2 id={headingId}>{props.title}</h2>
      {props.children}
    </section>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** A timestamp in the viewer's locale, machine-readable in dateTime. */
export function When({ at }: { at: string }) {
  return <time dateTime={at}>{new Date(at).toLocaleString()}</time>;
}
