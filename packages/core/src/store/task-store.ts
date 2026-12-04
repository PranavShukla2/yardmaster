import type { Database, Statement } from "better-sqlite3";
import { z } from "zod";
import type { YardmasterBus } from "../events.js";
import { type Task, TaskSchema } from "../task.js";
import type { TaskStatus } from "../task-status.js";

/** Thrown when no task has the requested id. */
export class TaskNotFoundError extends Error {
  override readonly name = "TaskNotFoundError";
  constructor(readonly taskId: string) {
    super(`Task ${taskId} does not exist; check the task id.`);
  }
}

/** Thrown when a stored row no longer matches the task schema. */
export class StoreCorruptionError extends Error {
  override readonly name = "StoreCorruptionError";
}

interface TaskRow {
  id: string;
  data: string;
}

/** Persists tasks as zod-validated JSON with indexed status and worker columns. */
export class TaskStore {
  readonly #db: Database;
  readonly #bus: YardmasterBus | undefined;
  readonly #sql: {
    insert: Statement;
    insertTransition: Statement;
    get: Statement<[string], TaskRow>;
  };

  constructor(db: Database, options: { bus?: YardmasterBus } = {}) {
    this.#db = db;
    this.#bus = options.bus;
    this.#sql = {
      insert: db.prepare(
        "INSERT INTO tasks (id, status, worker, data, created_at, updated_at) VALUES (@id, @status, @worker, @data, @created_at, @updated_at)",
      ),
      insertTransition: db.prepare(
        "INSERT INTO task_transitions (task_id, from_status, to_status, at) VALUES (?, ?, ?, ?)",
      ),
      get: db.prepare<[string], TaskRow>("SELECT id, data FROM tasks WHERE id = ?"),
    };
  }

  /** Stores a new task. It must be valid and "queued". Emits `task.created`. */
  insert(task: Task): Task {
    const parsed = TaskSchema.parse(task);
    if (parsed.status !== "queued") {
      throw new Error(`New tasks must start "queued"; task ${parsed.id} is "${parsed.status}".`);
    }
    this.#db.transaction(() => {
      if (this.#sql.get.get(parsed.id)) {
        throw new Error(`Task ${parsed.id} already exists; pick a new id.`);
      }
      this.#sql.insert.run(this.#toRow(parsed));
      this.#sql.insertTransition.run(parsed.id, null, parsed.status, parsed.created_at);
    })();
    this.#bus?.emit("task.created", { task: parsed });
    return parsed;
  }

  /** Returns the task, or undefined if no task has this id. */
  get(id: string): Task | undefined {
    const row = this.#sql.get.get(id);
    return row ? this.#parse(row) : undefined;
  }

  /** Returns the task, or throws TaskNotFoundError. */
  require(id: string): Task {
    const task = this.get(id);
    if (!task) throw new TaskNotFoundError(id);
    return task;
  }

  /** Lists tasks oldest first, optionally only those in the given statuses. */
  list(filter: { status?: readonly TaskStatus[] } = {}): Task[] {
    const statuses = filter.status ?? [];
    const where = statuses.length ? `WHERE status IN (${statuses.map(() => "?").join(", ")})` : "";
    const rows = this.#db
      .prepare<TaskStatus[], TaskRow>(`SELECT id, data FROM tasks ${where} ORDER BY created_at, id`)
      .all(...statuses);
    return rows.map((row) => this.#parse(row));
  }

  #toRow(task: Task) {
    return {
      id: task.id,
      status: task.status,
      worker: task.worker,
      data: JSON.stringify(task),
      created_at: task.created_at,
      updated_at: task.updated_at,
    };
  }

  #parse(row: TaskRow): Task {
    const result = TaskSchema.safeParse(JSON.parse(row.data));
    if (!result.success) {
      throw new StoreCorruptionError(
        `Stored task ${row.id} doesn't match the task schema:\n${z.prettifyError(result.error)}\nIt was probably edited outside Yardmaster; fix or delete the row.`,
        { cause: result.error },
      );
    }
    return result.data;
  }
}
