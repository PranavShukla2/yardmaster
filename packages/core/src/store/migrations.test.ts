import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.js";
import { MIGRATIONS, type Migration, MigrationError, migrate } from "./migrations.js";

const fixed = () => "2026-12-04T12:00:00.000Z";
const extra: Migration = {
  version: 2,
  name: "add notes",
  up: "CREATE TABLE notes (id INTEGER PRIMARY KEY) STRICT;",
};

function tables(db: BetterSqlite3.Database): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
}

describe("migrate", () => {
  it("applies all migrations to an empty database and records them", () => {
    const db = new BetterSqlite3(":memory:");
    expect(migrate(db, MIGRATIONS, fixed)).toEqual([1]);
    expect(tables(db)).toEqual(["schema_migrations", "task_transitions", "tasks"]);
    expect(db.prepare("SELECT * FROM schema_migrations").all()).toEqual([
      { version: 1, name: "create tasks and task_transitions", applied_at: fixed() },
    ]);
  });

  it("is idempotent and applies only what is pending", () => {
    const db = new BetterSqlite3(":memory:");
    migrate(db, MIGRATIONS, fixed);
    expect(migrate(db, MIGRATIONS, fixed)).toEqual([]);
    expect(migrate(db, [...MIGRATIONS, extra], fixed)).toEqual([2]);
    expect(tables(db)).toContain("notes");
  });

  it("rolls back a failing migration completely", () => {
    const db = new BetterSqlite3(":memory:");
    migrate(db, MIGRATIONS, fixed);
    const broken: Migration = {
      version: 2,
      name: "broken",
      up: "CREATE TABLE half (id INTEGER); SELECT nope FROM missing;",
    };
    expect(() => migrate(db, [...MIGRATIONS, broken], fixed)).toThrow(/no such table/);
    expect(tables(db)).not.toContain("half");
    expect(db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: 1 });
  });

  it("refuses a database migrated by a newer Yardmaster", () => {
    const db = new BetterSqlite3(":memory:");
    migrate(db, [...MIGRATIONS, extra], fixed);
    expect(() => migrate(db, MIGRATIONS, fixed)).toThrow(
      /schema version 2.*only knows up to 1.*Upgrade Yardmaster/,
    );
  });

  it("rejects gaps or reordering in the migration list", () => {
    const db = new BetterSqlite3(":memory:");
    expect(() => migrate(db, [{ ...extra, version: 3 }])).toThrow(MigrationError);
    expect(() => migrate(db, [extra, ...MIGRATIONS])).toThrow(/expected 1/);
  });

  it("enforces the status CHECK and json_valid constraints", () => {
    const db = new BetterSqlite3(":memory:");
    migrate(db, MIGRATIONS, fixed);
    const insert = db.prepare(
      "INSERT INTO tasks (id, status, worker, data, created_at, updated_at) VALUES (?, ?, 'gemini', ?, 'x', 'x')",
    );
    expect(() => insert.run("a", "done", "{}")).toThrow(/CHECK constraint/);
    expect(() => insert.run("b", "queued", "not json")).toThrow(/CHECK constraint/);
    expect(() => insert.run("c", "queued", "{}")).not.toThrow();
  });
});

describe("openDatabase", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("migrates, enables foreign keys, and uses WAL for files", () => {
    const dir = mkdtempSync(join(tmpdir(), "yardmaster-db-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "y.db"));
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(tables(db)).toContain("tasks");
    db.close();
  });

  it("works in memory", () => {
    const db = openDatabase(":memory:");
    expect(tables(db)).toContain("task_transitions");
    db.close();
  });
});
