/**
 * Gives the connector role, stockroom_app, a new random password on one Neon
 * branch, and saves its connection string in .dev.vars. You never see the
 * password, and it is never in git.
 *
 *   npm run db:app-role               step-21-dev branch     -> APP_DATABASE_URL         (used by npm run dev)
 *   npm run db:app-role:staging       step-21-staging branch -> APP_STAGING_DATABASE_URL (used by hyperdrive:create:staging)
 *   npm run db:app-role:production    step-21 branch         -> APP_DEPLOY_DATABASE_URL  (used by hyperdrive:create:production)
 *
 * Run the migrations first: migration 0006 creates the role (with no password).
 * A role belongs to the whole branch, not to one database, so the SAME
 * password works for the shared database and every dedicated one: only the
 * database name at the end of the address changes.
 * Running this again makes a NEW password, so the old one stops working:
 * after `db:app-role:staging` or `:production`, update that stage's Hyperdrive too (see NOTES.md).
 */
import { randomBytes } from "node:crypto";
import { CONNECTOR_ROLE } from "./role-check.ts";
import { DEDICATED_DATABASES } from "../src/tenant-databases.ts";
import { devVar, onDatabase, saveDevVar, settings, targetName, withConnection, withNeon } from "./neon.ts";

const target = settings.neon.appVar;

// 32 random bytes, as letters, digits, - and _ (about 256 bits: far above Neon's minimum).
const password = randomBytes(32).toString("base64url");

console.log(`Setting a new password for ${CONNECTOR_ROLE} on the ${targetName}...`);
await withNeon(async (db) => {
  const [role] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE]);
  if (!role?.n) {
    console.error(`The role ${CONNECTOR_ROLE} does not exist on this branch yet. Run the migrations first.`);
    process.exit(1);
  }
  // ALTER ROLE cannot take the password as a $1 parameter, so it goes in the
  // SQL text. That is safe here: base64url has only A-Z, a-z, 0-9, - and _.
  await db.exec(`ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD '${password}'`);
});

// The same address as the owner's string, with the role's name and password.
// Hyperdrive must reach Neon DIRECTLY, not through Neon's own pooler (the
// "-pooler" host): Hyperdrive does the pooling.
const url = new URL(devVar(settings.neon.ownerVar));
url.username = CONNECTOR_ROLE;
url.password = password;
url.hostname = url.hostname.replace("-pooler.", ".");
saveDevVar(target, url.toString());
console.log(`Saved ${target} in .dev.vars (the password is not shown).`);

// Prove it: log in as the new role to EVERY tenant database and check what it can and cannot see.
for (const database of [url.pathname.slice(1), ...(Object.values(DEDICATED_DATABASES) as string[])]) {
  await withConnection(onDatabase(url.toString(), database), async (db) => {
    const [who] = await db.query<{ user: string; orders: number }>(
      "SELECT current_user AS user, (SELECT count(*) FROM products)::int AS orders",
    );
    console.log(`${database}: logged in as ${who?.user}. With no company set, it sees ${who?.orders} products (row-level security: it must be 0).`);
  });
}
