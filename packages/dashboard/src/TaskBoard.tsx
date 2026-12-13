import type { Task } from "@yardmaster/core";
import { type Column, columnsOf, isWaitingForClaude, type TaskMap } from "./board.js";
import type { ConnectionState } from "./live.js";
import { ResourceMeters } from "./ResourceMeters.js";
import { isSampled, type ResourceMap, type ResourceSample } from "./resources.js";
import { hrefOf } from "./route.js";
import { WorkerPanel } from "./WorkerPanel.js";
import type { WorkerPanelState } from "./workers.js";

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Monitor unreachable, retrying…",
};

/** The whole board: the connection state, one column per COLUMNS entry, then the workers. */
export function TaskBoard(props: {
  tasks: TaskMap;
  resources: ResourceMap;
  workers: WorkerPanelState;
  connection: ConnectionState;
  error: string | null;
  onRecheckWorkers?: () => void;
}) {
  const columns = columnsOf(props.tasks);
  return (
    <div className="app">
      <header className="header">
        <h1>Yardmaster</h1>
        <ConnectionStatus connection={props.connection} />
      </header>
      {props.error ? (
        <p className="error" role="alert">
          {props.error}
        </p>
      ) : null}
      {props.connection === "reconnecting" ? (
        <p className="hint">
          Start the monitor with <code>yardmaster up</code>; the board reconnects on its own.
        </p>
      ) : null}
      <main className="board">
        {columns.map(({ column, tasks }) => (
          <BoardColumn key={column.id} column={column} tasks={tasks} resources={props.resources} />
        ))}
      </main>
      <WorkerPanel state={props.workers} onRecheck={props.onRecheckWorkers} />
    </div>
  );
}

/** The link to the monitor, announced politely when it changes. */
export function ConnectionStatus({ connection }: { connection: ConnectionState }) {
  return (
    <p className={`connection connection-${connection}`} role="status" aria-live="polite">
      {CONNECTION_LABEL[connection]}
    </p>
  );
}

function BoardColumn(props: { column: Column; tasks: Task[]; resources: ResourceMap }) {
  const { column, tasks } = props;
  const headingId = `column-${column.id}`;
  return (
    <section className="column" aria-labelledby={headingId}>
      <h2 id={headingId}>
        {column.title} <span className="count">{tasks.length}</span>
      </h2>
      {tasks.length === 0 ? <p className="empty">Nothing here.</p> : null}
      <ul>
        {tasks.map((task) => (
          <li key={task.id}>
            <TaskCard
              task={task}
              showStatus={column.statuses.length > 1}
              resources={props.resources[task.id]}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One task: title, id, worker and tier, plus whatever needs attention and live resources. */
export function TaskCard(props: {
  task: Task;
  showStatus: boolean;
  resources?: ResourceSample | undefined;
}) {
  const { task, showStatus } = props;
  const waiting = isWaitingForClaude(task);
  const stats = task.diff_stats;
  return (
    <article className="card">
      <h3>
        <a href={hrefOf({ view: "task", id: task.id })}>{task.title}</a>
      </h3>
      <p className="meta">
        <code>{task.id}</code> · {task.worker} ·{" "}
        <span className={`tier tier-${task.tier}`}>{task.tier}</span>
      </p>
      <p className="badges">
        {waiting ? <span className="badge badge-claude">waiting for Claude Code</span> : null}
        {showStatus && !waiting ? (
          <span className={`badge badge-${task.status}`}>{task.status.replace("_", " ")}</span>
        ) : null}
        {task.attempts > 0 ? <span className="badge">retry {task.attempts}</span> : null}
        {task.tier_source === "escalation" ? <span className="badge">escalated</span> : null}
      </p>
      {stats ? (
        <p className="stats">
          +{stats.insertions} −{stats.deletions} in {stats.files_changed}{" "}
          {stats.files_changed === 1 ? "file" : "files"}
        </p>
      ) : null}
      {isSampled(task.status) ? (
        <ResourceMeters sample={props.resources} budgets={task.budgets} />
      ) : null}
    </article>
  );
}
