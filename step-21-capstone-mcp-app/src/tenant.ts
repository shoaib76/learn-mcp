/**
 * The tenant module: the ONE place that decides which company a request is
 * for, and the helpers every other part of the server uses to keep companies
 * apart (book lessons 18.9 to 18.12 and 19.9).
 *
 * Once per request, index.ts calls resolveTenant(). It turns the verified
 * access token into a TenantContext:
 *
 *   { orgId, userId, role, tier, database, requestId, email, name }
 *
 * - The user comes from the token's `sub` claim.
 * - The company comes from the token's `org_id` claim, chosen when the user
 *   connected. No tool argument, header or model text can change it. To work
 *   in another company, the user disconnects and connects again.
 * - The role is NOT taken from the token. It is read from D1 on every
 *   request, so a removed member or a demoted admin loses access on their
 *   very next call, even though their token has not expired yet.
 * - The tier ("shared" or "dedicated") and the database binding come from the
 *   `tenants` table in D1. A company with no row there is "shared".
 *
 * Membership decides WHICH company's data a call may touch. The role decides
 * WHAT the call may do there.
 */
import type { AuthInfo } from "@modelcontextprotocol/server";
import { span } from "./telemetry";
import { ORG_CLAIM } from "./auth";
import type { Database, Query, TransactionOptions } from "./db";
import { isDedicatedBinding, SHARED_BINDING } from "./tenant-databases";

export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

export type TenantContext = {
  /** The company (Better Auth organization id). */
  orgId: string;
  /** The signed-in person. */
  userId: string;
  /** Their CURRENT role in that company, read from D1 for this request. */
  role: Role;
  /** How the company's data is kept: shared tables, or its own database. */
  tier: Tier;
  /** Which Hyperdrive binding holds the company's data (only tenant-router.ts reads it). */
  database: string;
  /** A new random id for each request, for logs and background work. */
  requestId: string;
  email: string;
  name: string;
};

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; reason: string };

/** The parts of the verified JWT we read. */
type TokenClaims = { sub?: unknown; azp?: unknown; scope?: unknown; exp?: unknown; [ORG_CLAIM]?: unknown };

/** Turns verified token claims into the tenant context, re-checking membership and role in D1. */
export async function resolveTenant(db: D1Database, claims: TokenClaims, requestId: string): Promise<TenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? claims[ORG_CLAIM] : "";
  if (!userId || !orgId) {
    return { ok: false, reason: "This token does not name a user and a company. Disconnect and connect again." };
  }
  return lookUp(db, userId, orgId, requestId);
}

async function lookUp(db: D1Database, userId: string, orgId: string, requestId: string): Promise<TenantResult> {
  // One query: is this person STILL in this company, with which role, and
  // how is the company's data kept? (LEFT JOIN: no tenants row means "shared".)
  const row = await db
    .prepare(
      `SELECT m.role AS role, u.email AS email, u.name AS name, t.tier AS tier, t.database_binding AS binding
         FROM member m
         JOIN user u ON u.id = m.userId
         LEFT JOIN tenants t ON t.org_id = m.organizationId
        WHERE m.userId = ?1 AND m.organizationId = ?2`,
    )
    .bind(userId, orgId)
    .first<{ role: string; email: string; name: string; tier: string | null; binding: string | null }>();

  if (!row) {
    return { ok: false, reason: "You are no longer a member of this company. Ask its admin to add you again, then reconnect." };
  }

  const place = placeOf(row);
  if (!place) return { ok: false, reason: "This company's database is not available right now. Ask the server owner to check its setup." };
  return { ok: true, tenant: { orgId, userId, role: toRole(row.role), ...place, requestId, email: row.email, name: row.name } };
}

/** Where a company's data is kept, from its row in the tenants table (no row means "shared"). */
function placeOf(row: { tier: string | null; binding: string | null } | null): { tier: Tier; database: string } | undefined {
  if (row?.tier !== "dedicated") return { tier: "shared", database: SHARED_BINDING };
  // A dedicated company whose database is not on our list must never fall
  // back to the shared database: refuse instead (fail closed).
  return isDedicatedBinding(row.binding) ? { tier: "dedicated", database: row.binding } : undefined;
}

/**
 * Better Auth may store several roles as "admin,member". Anyone holding
 * "admin" (or "owner", Better Auth's default creator role) is an admin here;
 * everyone else is a member, the role with the fewest rights.
 */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// ---------------------------------------------------------------------------
// Carrying the context into the MCP server
// ---------------------------------------------------------------------------

/** Packs the tenant into the SDK's AuthInfo, which createMcpHandler hands to our server factory. */
export function toAuthInfo(token: string, claims: TokenClaims, tenant: TenantContext, resource: string): AuthInfo {
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    resource: new URL(resource),
    extra: { tenant },
  };
}

/** Reads the tenant back out of AuthInfo inside the server factory. */
export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext | undefined {
  const tenant = authInfo?.extra?.tenant;
  return tenant && typeof tenant === "object" ? (tenant as TenantContext) : undefined;
}

// ---------------------------------------------------------------------------
// Tenant-scoped names: everything the server stores or sends starts with the company
// ---------------------------------------------------------------------------

/**
 * A Workers KV key that belongs to one company: org:<orgId>:<part>:<part>...
 * Each part is URL-encoded, so a part that contains ":" cannot pretend to be
 * two parts and land on another key. Two companies can never share a key.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId?.trim()) throw new Error("tenantKey needs a company id");
  if (parts.length === 0 || parts.some((p) => p.length === 0)) throw new Error("tenantKey needs at least one non-empty part");
  return `org:${encodeURIComponent(ctx.orgId)}:${parts.map(encodeURIComponent).join(":")}`;
}

/**
 * The name of a Durable Object (from step 11): per person in a company by
 * default (org:<orgId>:user:<userId>), or one per company with "company".
 * Always built from the verified context, never from tool input.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  if (!ctx.orgId?.trim()) throw new Error("tenantObjectName needs a company id");
  if (scope === "company") return `org:${encodeURIComponent(ctx.orgId)}`;
  if (!ctx.userId?.trim()) throw new Error("tenantObjectName needs a user id");
  return `org:${encodeURIComponent(ctx.orgId)}:user:${encodeURIComponent(ctx.userId)}`;
}

/**
 * The id of a Workflow run that belongs to one company: org-<orgId>-<kind>-<id>. Workflow ids are
 * one list for the whole Worker, so the company is part of every id, and one purchase order can
 * only ever have one run (a second create with the same id fails). Only letters, digits, - and _.
 */
export function tenantRunId(ctx: Pick<TenantContext, "orgId">, kind: string, id: string | number): string {
  const part = (text: string) => {
    if (!/^[A-Za-z0-9_]+$/.test(text)) throw new Error("tenantRunId needs plain ids");
    return text;
  };
  return `org-${part(ctx.orgId)}-${part(kind)}-${part(String(id))}`;
}

/**
 * What every queue message, Workflow run, task and event carries from step 12
 * on. The handler that receives it must call recheckEnvelope() before it
 * touches data, because the person may have been removed since.
 */
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/** Rebuilds the context from an envelope, re-checking membership and role in D1 NOW. */
export function recheckEnvelope(db: D1Database, envelope: TenantEnvelope): Promise<TenantResult> {
  if (!envelope.orgId || !envelope.userId) {
    return Promise.resolve({ ok: false, reason: "The envelope does not name a company and a user." });
  }
  return lookUp(db, envelope.userId, envelope.orgId, envelope.requestId);
}

/**
 * The server acting as itself, for background work with no person behind it (step 12): writing
 * down that an import was refused, or that its rows failed. It has the lowest role, and a user id
 * that no real person can have.
 */
export async function serviceTenant(db: D1Database, envelope: TenantEnvelope, service: string): Promise<TenantContext> {
  const row = await db.prepare("SELECT tier, database_binding AS binding FROM tenants WHERE org_id = ?1").bind(envelope.orgId).first<{ tier: string; binding: string | null }>();
  const place = placeOf(row);
  if (!place) throw new Error("The company's database is not available");
  return { orgId: envelope.orgId, userId: `service:${service}`, role: "member", ...place, requestId: envelope.requestId, email: "", name: service };
}

// ---------------------------------------------------------------------------
// One company per transaction
// ---------------------------------------------------------------------------

/**
 * forTenant: tells the database which company a transaction is for:
 *
 *   BEGIN;
 *   SELECT set_config('app.tenant_id', $1, true);   -- $1 = the caller's company
 *   ... the tool's queries ...
 *   COMMIT;
 *
 * - The company comes ONLY from the tenant context, never from a tool argument.
 * - It is sent as a parameter ($1), never pasted into the SQL text.
 * - The last argument of set_config is `true`: "for this transaction only".
 *   Hyperdrive lends the same pooled connection to the next request, which may
 *   be another company's; with `true` it starts with no company set, and
 *   row-level security shows it nothing until it sets its own (fail closed).
 *
 * Tools do not call this directly: they call databaseFor(tenant).run() in
 * tenant-router.ts, which first picks the company's database.
 */
export async function forTenant<T>(
  db: Database,
  tenant: Pick<TenantContext, "orgId">,
  work: (query: Query) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  if (!tenant.orgId || tenant.orgId.trim() === "") throw new Error("forTenant needs a company id");
  // Step 17: one span per transaction, so a slow request shows how much was the database.
  return span("db.transaction", { "db.system": "postgresql", "db.read_only": options.readOnly === true, "org.id": tenant.orgId }, () =>
    db.transaction(async (query) => {
      await query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
      return work(query);
    }, options),
  );
}

/**
 * Step 20: a read-only transaction with NO company set, for the Stripe webhook's narrow lookups
 * only. Row-level security shows it no company rows at all; it may only call the two
 * billing_company_for_... functions (migration 0016), which return one company id for one Stripe id.
 */
export async function withoutTenant<T>(db: Database, work: (query: Query) => Promise<T>): Promise<T> {
  return db.transaction(work, { readOnly: true });
}

