import type { D1Migration } from "cloudflare:test";

// The test-only bindings set in vitest.config.ts.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The in-memory test Postgres, reached over a test-only service binding. */
      TEST_PG: Fetcher;
    }
  }
}
