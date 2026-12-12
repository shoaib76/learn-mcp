/**
 * The migration runner: applies the numbered SQL files in db/migrations/ once
 * each, in order, and records which ones ran in the table schema_migrations.
 *
 * It does not care which Postgres it talks to. scripts/migrate.ts gives it a
 * Neon connection; the tests (vitest.config.ts) give it an in-memory Postgres.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The two things the runner needs from a database connection. */
export type MigrationDb = {
  /** Runs SQL text that may hold many statements, with no parameters. */
  exec(sql: string): Promise<void>;
  /** Runs one statement with $1, $2... parameters and returns its rows. */
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
};

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");

/** The migration files, sorted by their number: 0001_..., 0002_..., ... */
export function migrationFiles(dir = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
}

/** Applies every migration that has not run yet. Returns the names it applied. */
export async function applyMigrations(db: MigrationDb, dir = MIGRATIONS_DIR, log: (line: string) => void = () => {}): Promise<string[]> {
  // The runner's own record of what already ran. Made once, the first time.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text        PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const done = new Set((await db.query<{ name: string }>("SELECT name FROM schema_migrations")).map((r) => r.name));
  const applied: string[] = [];

  for (const name of migrationFiles(dir)) {
    if (done.has(name)) {
      log(`skip   ${name} (already applied)`);
      continue;
    }
    const sql = readFileSync(join(dir, name), "utf8");
    // One transaction per file: if any statement fails, the whole file is undone
    // and it is not recorded, so you can fix it and run the runner again.
    await db.exec("BEGIN");
    try {
      await db.exec(sql);
      await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await db.exec("COMMIT");
    } catch (error) {
      await db.exec("ROLLBACK");
      throw new Error(`Migration ${name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
    }
    log(`apply  ${name}`);
    applied.push(name);
  }
  return applied;
}
