/** Which page the dashboard shows. */
export type Route = { view: "board" } | { view: "task"; id: string };

/**
 * Mirrors TaskIdSchema in @yardmaster/core (which can't be bundled for the browser);
 * route.test.ts keeps the two in sync. Valid ids need no URL encoding.
 */
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Reads a location hash: `#/tasks/<id>` is a task page; anything else, or a bad id, the board. */
export function routeOf(hash: string): Route {
  const match = /^#\/tasks\/([^/]*)$/.exec(hash);
  const id = match?.[1];
  return id !== undefined && TASK_ID.test(id) ? { view: "task", id } : { view: "board" };
}

/** The hash link for a route. */
export function hrefOf(route: Route): string {
  return route.view === "task" ? `#/tasks/${route.id}` : "#/";
}
