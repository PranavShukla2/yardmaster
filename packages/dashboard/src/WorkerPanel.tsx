import { healthOf, type WorkerPanelState } from "./workers.js";

/**
 * Every configured worker: whether its CLI is installed and logged in, its hint, and whether it
 * ran out of quota. Every state is in words, never colour alone. Worker CLIs always run on the
 * host (ADR 0007), so each says so; Claude routes run inside Claude Code and don't.
 */
export function WorkerPanel(props: {
  state: WorkerPanelState;
  onRecheck?: (() => void) | undefined;
}) {
  const { list, isolation, checking, error } = props.state;
  return (
    <section className="panel workers" aria-labelledby="workers-heading">
      <div className="workers-head">
        <h2 id="workers-heading">Workers</h2>
        <button type="button" onClick={props.onRecheck} disabled={checking}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
      {isolation ? (
        <p className="meta">
          Acceptance commands: {isolation === "container" ? "in Docker" : "on the host"}
        </p>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {list === null ? (
        error ? null : (
          <p className="hint">Checking workers…</p>
        )
      ) : list.length === 0 ? (
        <p className="empty">No workers are configured. Add some to workers in the config.</p>
      ) : (
        <ul className="worker-list">
          {list.map((worker) => (
            <li key={worker.id}>
              <p>
                <strong>{worker.id}</strong>
                {worker.enabled ? "" : " (disabled)"} · {healthOf(worker)}
              </p>
              {worker.kind === "cli" ? (
                <p className="meta">container isolation: unavailable</p>
              ) : null}
              {worker.out_of_quota_since ? (
                <p className="quota">
                  Out of quota since{" "}
                  <time dateTime={worker.out_of_quota_since}>
                    {new Date(worker.out_of_quota_since).toLocaleString()}
                  </time>
                  ; tasks fall back to the next worker.
                </p>
              ) : null}
              {worker.kind === "cli" && worker.health.hint ? (
                <p className="hint">{worker.health.hint}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
