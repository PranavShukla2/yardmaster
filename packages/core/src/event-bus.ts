/** Map of event name → payload type, e.g. `{ "task.created": { task: Task } }`. */
export type EventMap = Record<string, unknown>;

/**
 * A subscriber. It may be async (typed `void` so any callback fits); a returned promise that
 * rejects is reported like a thrown error.
 */
export type Handler<P> = (payload: P) => void;

/** Called when a handler throws or rejects. Must not throw itself. */
export type HandlerErrorReporter = (error: unknown, eventName: string) => void;

const defaultReporter: HandlerErrorReporter = (error, eventName) => {
  console.error(`[yardmaster] a "${eventName}" event handler failed:`, error);
};

/**
 * Synchronous, in-process, typed pub/sub. Handlers run in subscription order. A failing
 * handler is reported and never stops the others from running.
 */
export class EventBus<E extends EventMap> {
  readonly #handlers = new Map<keyof E, Set<Handler<never>>>();
  readonly #onError: HandlerErrorReporter;

  constructor(options: { onError?: HandlerErrorReporter } = {}) {
    this.#onError = options.onError ?? defaultReporter;
  }

  /** Subscribes to one event. Returns a function that unsubscribes (safe to call twice). */
  on<K extends keyof E>(name: K, handler: Handler<E[K]>): () => void {
    let set = this.#handlers.get(name);
    if (!set) {
      set = new Set();
      this.#handlers.set(name, set);
    }
    // A fresh wrapper per call, so subscribing the same function twice gives two subscriptions.
    const entry: Handler<E[K]> = (payload) => handler(payload);
    set.add(entry as Handler<never>);
    return () => {
      set.delete(entry as Handler<never>);
    };
  }

  /** Delivers `payload` to every current subscriber of `name`. */
  emit<K extends keyof E>(name: K, payload: E[K]): void {
    const set = this.#handlers.get(name);
    if (!set) return;
    // Snapshot: handlers added or removed during this emit take effect on the next one.
    for (const handler of [...set] as Handler<E[K]>[]) {
      try {
        const result: unknown = handler(payload);
        if (result instanceof Promise) {
          result.catch((error: unknown) => this.#report(error, name));
        }
      } catch (error) {
        this.#report(error, name);
      }
    }
  }

  /** Number of subscribers for `name`, for diagnostics and leak tests. */
  listenerCount(name: keyof E): number {
    return this.#handlers.get(name)?.size ?? 0;
  }

  #report(error: unknown, name: keyof E): void {
    try {
      this.#onError(error, String(name));
    } catch (reporterError) {
      // Last resort: the reporter itself failed, and silence would hide both errors.
      console.error("[yardmaster] event error reporter failed:", reporterError, error);
    }
  }
}
