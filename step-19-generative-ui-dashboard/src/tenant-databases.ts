/**
 * The list of databases this server can reach, by Hyperdrive binding name.
 *
 * - HYPERDRIVE is the SHARED database: most companies ("shared" tier) keep
 *   their rows here, side by side, kept apart by row-level security.
 * - Each entry in DEDICATED_DATABASES is a database for ONE enterprise
 *   company ("dedicated" tier). The key is the Hyperdrive binding in
 *   cloudflare.config.ts, the value is the Postgres database name on your Neon branch.
 *
 * This file imports nothing, so the Worker (src/tenant-router.ts) and the
 * Node.js scripts (migrations, seed, checks) read the same list. To add a
 * dedicated database: add it here, add its Hyperdrive binding to
 * cloudflare.config.ts (and its IDs to stages.ts), then run the migrations (they create it on the branch).
 */
export const SHARED_BINDING = "HYPERDRIVE";

export const DEDICATED_DATABASES = {
  HYPERDRIVE_ENTERPRISE: "stockroom_enterprise",
} as const;

export type DedicatedBinding = keyof typeof DEDICATED_DATABASES;

/** True only for a binding name on the list above. Anything else is refused. */
export function isDedicatedBinding(name: unknown): name is DedicatedBinding {
  return typeof name === "string" && Object.hasOwn(DEDICATED_DATABASES, name);
}
