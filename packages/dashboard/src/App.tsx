import { useEffect, useMemo, useSyncExternalStore } from "react";
import { browserDetailDeps, TaskDetail } from "./detail.js";
import { browserDeps, type ConnectionState, LiveBoard } from "./live.js";
import type { ResourceSample } from "./resources.js";
import { routeOf } from "./route.js";
import { TaskBoard } from "./TaskBoard.js";
import { TaskPage } from "./TaskPage.js";

const subscribeToHash = (onChange: () => void) => {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
};
const readHash = () => location.hash;

/** The dashboard: one live connection to the monitor, shown as the board or one task's page. */
export function App() {
  const live = useMemo(() => new LiveBoard(browserDeps()), []);
  useEffect(() => {
    live.start();
    return () => live.stop();
  }, [live]);
  const board = useSyncExternalStore(live.subscribe, live.getSnapshot);
  const route = routeOf(useSyncExternalStore(subscribeToHash, readHash));
  const taskId = route.view === "task" ? route.id : null;
  useEffect(() => {
    window.scrollTo(0, 0);
    document.title = taskId ? `Task ${taskId} · Yardmaster` : "Yardmaster";
  }, [taskId]);
  return taskId ? (
    <TaskRoute
      key={taskId}
      id={taskId}
      live={live}
      connection={board.connection}
      resources={board.resources[taskId]}
    />
  ) : (
    <TaskBoard {...board} onRecheckWorkers={live.recheckWorkers} />
  );
}

/** One task's page, following the board's stream for as long as it's open. */
function TaskRoute(props: {
  id: string;
  live: LiveBoard;
  connection: ConnectionState;
  resources: ResourceSample | undefined;
}) {
  const { id, live } = props;
  const detail = useMemo(() => new TaskDetail(id, browserDetailDeps()), [id]);
  useEffect(() => detail.start(live), [detail, live]);
  const snapshot = useSyncExternalStore(detail.subscribe, detail.getSnapshot);
  return (
    <TaskPage id={id} detail={snapshot} connection={props.connection} resources={props.resources} />
  );
}
