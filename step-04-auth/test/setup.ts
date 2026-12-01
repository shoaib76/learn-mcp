import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Create Better Auth's tables in the test D1 before any test runs.
// Applying twice is safe: already-applied migrations are skipped.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
