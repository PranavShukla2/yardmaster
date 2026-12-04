import type { Database } from "better-sqlite3";

/** One forward-only schema change. Never edit a migration after it has been released. */
export interface Migration {
  version: number;
  name: string;
  up: string;
}

/**
 * The schema, in order. Each migration is a frozen snapshot: when statuses or columns change
 * later, add a migration instead of editing an old one.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "create tasks and task_transitions",
    up: `
      CREATE TABLE tasks (
        id         TEXT PRIMARY KEY,
        status     TEXT NOT NULL CHECK (status IN ('queued', 'running', 'verifying',
                     'needs_review', 'accepted', 'rejected', 'failed', 'quota_exhausted',
                     'cap_exceeded', 'cancelled')),
        worker     TEXT NOT NULL,
        data       TEXT NOT NULL CHECK (json_valid(data)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX tasks_status_updated ON tasks (status, updated_at);

      CREATE TABLE task_transitions (
        id          INTEGER PRIMARY KEY,
        task_id     TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
        from_status TEXT,
        to_status   TEXT NOT NULL,
        at          TEXT NOT NULL
      ) STRICT;
      CREATE INDEX task_transitions_task ON task_transitions (task_id, id);
    `,
  },
];

/** Thrown when the database can't be brought to the schema this build expects. */
export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

function assertWellFormed(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new MigrationError(
        `Migration "${m.name}" has version ${m.version}; expected ${i + 1}. Versions must count up from 1 without gaps.`,
      );
    }
  });
}

/**
 * Applies every pending migration, each in its own transaction, and returns the versions it
 * applied. Refuses to touch a database that was migrated by a newer Yardmaster.
 */
export function migrate(
  db: Database,
  migrations: readonly Migration[] = MIGRATIONS,
  now: () => string = () => new Date().toISOString(),
): number[] {
  assertWellFormed(migrations);
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);

  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as {
    v: number | null;
  };
  const current = row.v ?? 0;
  if (current > migrations.length) {
    throw new MigrationError(
      `The database is at schema version ${current}, but this Yardmaster only knows up to ${migrations.length}. Upgrade Yardmaster, or point it at a different database file.`,
    );
  }

  const record = db.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );
  const applied: number[] = [];
  for (const m of migrations.slice(current)) {
    db.transaction(() => {
      db.exec(m.up);
      record.run(m.version, m.name, now());
    })();
    applied.push(m.version);
  }
  return applied;
}
