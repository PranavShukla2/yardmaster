import { useEffect, useMemo, useSyncExternalStore } from "react";
import { browserDeps, LiveBoard } from "./live.js";
import { TaskBoard } from "./TaskBoard.js";

/** The dashboard: one live connection to the monitor, rendered as the task board. */
export function App() {
  const live = useMemo(() => new LiveBoard(browserDeps()), []);
  useEffect(() => {
    live.start();
    return () => live.stop();
  }, [live]);
  const snapshot = useSyncExternalStore(live.subscribe, live.getSnapshot);
  return <TaskBoard {...snapshot} />;
}
