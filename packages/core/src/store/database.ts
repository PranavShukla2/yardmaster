import BetterSqlite3, { type Database } from "better-sqlite3";
import { migrate } from "./migrations.js";

/**
 * Opens (or creates) the Yardmaster database and migrates it to the current schema. Pass
 * ":memory:" for tests. Uses WAL so the monitor can read while the runtime writes.
 */
export function openDatabase(path: string): Database {
  const db = new BetterSqlite3(path);
  try {
    if (path !== ":memory:") db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
