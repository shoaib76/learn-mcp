/**
 * Writes Better Auth's D1 tables as a SQL migration file.
 *
 * Better Auth's CLI cannot reach D1, so we load the SAME settings as the
 * Worker (src/auth.ts) against an empty in-memory SQLite database, ask Better
 * Auth which tables it needs, and save that SQL. The Cloudflare CLI then applies it
 * (scripts/auth-migrate.ts):
 *   npm run auth:migrate:local        (your computer)
 *   npm run auth:migrate:staging      (staging's D1 on Cloudflare)
 *   npm run auth:migrate:production   (production's D1 on Cloudflare)
 *
 * Run with: npm run auth:generate   (only needed again if you add an auth plugin)
 */
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../src/auth.ts";

const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  // Placeholder values: this script only reads the table list, it signs nothing.
  secret: "migration-script-placeholder-secret-0000",
  baseURL: "http://localhost:8787",
});

const { compileMigrations } = await getMigrations(auth.options);
const sql = await compileMigrations();

const file = "migrations/0001_better_auth.sql";
writeFileSync(file, `-- Better Auth tables for D1. Made by scripts/make-migration.ts; do not edit by hand.\n${sql}\n`);
console.log(`Wrote ${file}`);
