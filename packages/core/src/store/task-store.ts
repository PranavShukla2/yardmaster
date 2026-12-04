import type { Database, Statement } from "better-sqlite3";
import { z } from "zod";
import type { YardmasterBus } from "../events.js";
import { type TransitionOptions, transition } from "../state-machine.js";
import { DiffStatsSchema, type Task, TaskSchema } from "../task.js";
import type { TaskStatus } from "../task-status.js";

/**
 * Fields that may change without a status transition. Status, attempts, feedback and worker
 * are deliberately absent: they only change through the state machine.
 */
export const TaskPatchSchema = z
  .strictObject({
    branch: z.string().min(1).nullable(),
    worktree_path: z.string().min(1).nullable(),
    result_summary: z.string().nullable(),
    diff_stats: DiffStatsSchema.nullable(),
  })
  .partial();
/** Fields that may change without a status transition. */
export type TaskPatch = z.infer<typeof TaskPatchSchema>;

/** One recorded status change. `from` is null for the creation entry. */
export interface TransitionRecord {
  from: TaskStatus | null;
  to: TaskStatus;
  at: string;
}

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

/** Persists tasks. Every status change goes through the state machine inside a transaction. */
export class TaskStore {
  readonly #db: Database;
  readonly #bus: YardmasterBus | undefined;
  readonly #now: () => string;
  readonly #sql: {
    insert: Statement;
    insertTransition: Statement;
    get: Statement<[string], TaskRow>;
    update: Statement;
    history: Statement<[string], TransitionRecord>;
  };

  constructor(db: Database, options: { bus?: YardmasterBus; now?: () => string } = {}) {
    this.#db = db;
    this.#bus = options.bus;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#sql = {
      insert: db.prepare(
        "INSERT INTO tasks (id, status, worker, data, created_at, updated_at) VALUES (@id, @status, @worker, @data, @created_at, @updated_at)",
      ),
      insertTransition: db.prepare(
        "INSERT INTO task_transitions (task_id, from_status, to_status, at) VALUES (?, ?, ?, ?)",
      ),
      get: db.prepare<[string], TaskRow>("SELECT id, data FROM tasks WHERE id = ?"),
      update: db.prepare(
        "UPDATE tasks SET status = @status, worker = @worker, data = @data, updated_at = @updated_at WHERE id = @id",
      ),
      history: db.prepare<[string], TransitionRecord>(
        'SELECT from_status AS "from", to_status AS "to", at FROM task_transitions WHERE task_id = ? ORDER BY id',
      ),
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

  /**
   * Moves a task to `to` through the state machine and records it, atomically. Throws
   * IllegalTransitionError (nothing written) if the move isn't allowed. Emits
   * `task.transitioned` after commit.
   */
  transition(id: string, to: TaskStatus, options: Omit<TransitionOptions, "now"> = {}): Task {
    let from: TaskStatus | undefined;
    const next = this.#db
      .transaction(() => {
        const current = this.require(id);
        from = current.status;
        const moved = transition(current, to, { ...options, now: this.#now() });
        this.#sql.update.run(this.#toRow(moved));
        this.#sql.insertTransition.run(id, current.status, moved.status, moved.updated_at);
        return moved;
      })
      .immediate();
    if (from !== undefined) this.#bus?.emit("task.transitioned", { task: next, from });
    return next;
  }

  /** Updates fields that don't involve a status change (branch, worktree, results). */
  update(id: string, patch: TaskPatch): Task {
    const changes = TaskPatchSchema.parse(patch);
    return this.#db
      .transaction(() => {
        const next = TaskSchema.parse({ ...this.require(id), ...changes, updated_at: this.#now() });
        this.#sql.update.run(this.#toRow(next));
        return next;
      })
      .immediate();
  }

  /** Every recorded status change for a task, oldest first. */
  history(id: string): TransitionRecord[] {
    this.require(id);
    return this.#sql.history.all(id);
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
