/**
 * The data behind the company tools (new in step 7):
 *
 *   list_my_companies        the companies the caller belongs to (D1)
 *   get_company_settings     the company's settings (Neon, cached in Workers KV)
 *   update_company_settings  admins only
 *   invite_member            admins only: makes an invitation in D1
 *   remove_member            admins only: removes a membership from D1
 *
 * Every function takes the company from the TenantContext, never from an
 * argument the model wrote. Better Auth's tables (member, invitation) are
 * written through Better Auth's own database adapter, so the rows look
 * exactly like the ones its organization plugin makes.
 */
import type { DBAdapter } from "better-auth";
import type { Query } from "./db";
import { tenantKey, toRole, type Role, type TenantContext } from "./tenant";

/** A mistake the user can fix (not an admin, already a member...). The message is written to be shown. */
export class CompanyError extends Error {}

// ---------------------------------------------------------------------------
// list_my_companies
// ---------------------------------------------------------------------------

export type MyCompany = { name: string; role: Role; current: boolean };

export async function listMyCompanies(db: D1Database, tenant: TenantContext): Promise<MyCompany[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS id, o.name AS name, m.role AS role
         FROM member m JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ?1
        ORDER BY m.createdAt ASC
        LIMIT 100`,
    )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string }>();
  // The company ids stay on the server: no tool takes one, so the model never needs one.
  return results.map((r) => ({ name: r.name, role: toRole(r.role), current: r.id === tenant.orgId }));
}

// ---------------------------------------------------------------------------
// Company settings
// ---------------------------------------------------------------------------

export type CompanySettings = {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
  /** When an admin last changed them, or null if they are still the defaults. */
  updated_at: string | null;
};

export type SettingsChange = Partial<Omit<CompanySettings, "updated_at">>;

export const DEFAULT_SETTINGS: CompanySettings = { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0, updated_at: null };

/** How long a cached copy may be used. A change clears it at once (see clearSettingsCache). */
const CACHE_SECONDS = 300;

/** The KV key of a company's settings: org:<orgId>:settings. Two companies can never share it. */
export const settingsKey = (tenant: Pick<TenantContext, "orgId">) => tenantKey(tenant, "settings");

/** Reads the settings from Postgres (inside forTenant, so RLS applies), or the defaults. */
export async function readSettings(query: Query, orgId: string): Promise<CompanySettings> {
  const [row] = await query(
    `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at::text AS updated_at
       FROM company_settings WHERE org_id = $1`,
    [orgId],
  );
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    currency: String(row.currency),
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    sales_threshold: Number(row.sales_threshold),
    updated_at: row.updated_at == null ? null : new Date(String(row.updated_at)).toISOString(),
  };
}

/** Saves a change (insert or update) and returns the new settings. */
export async function writeSettings(query: Query, tenant: TenantContext, change: SettingsChange): Promise<CompanySettings> {
  const next = { ...(await readSettings(query, tenant.orgId)), ...change };
  await query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (org_id) DO UPDATE
        SET currency = EXCLUDED.currency,
            fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
            sales_threshold = EXCLUDED.sales_threshold,
            updated_at = now(),
            updated_by = EXCLUDED.updated_by`,
    [tenant.orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, tenant.userId],
  );
  return readSettings(query, tenant.orgId);
}

/** The cached copy, if there is one. A broken cache entry counts as "no copy". */
export async function cachedSettings(kv: KVNamespace, tenant: TenantContext): Promise<CompanySettings | undefined> {
  try {
    return (await kv.get<CompanySettings>(settingsKey(tenant), "json")) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function cacheSettings(kv: KVNamespace, tenant: TenantContext, settings: CompanySettings): Promise<void> {
  await kv.put(settingsKey(tenant), JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
}

/**
 * Clears the cached copy after a change. KV is eventually consistent: other
 * Cloudflare locations may still serve the old copy for up to about 60
 * seconds. That is fine for settings; it would NOT be fine for money or
 * permissions, which is why roles are always read from D1.
 */
export async function clearSettingsCache(kv: KVNamespace, tenant: TenantContext): Promise<void> {
  await kv.delete(settingsKey(tenant));
}

// ---------------------------------------------------------------------------
// Members: invite and remove (admins only)
// ---------------------------------------------------------------------------

/** How long an invitation can be accepted. */
export const INVITATION_HOURS = 48;

type MemberRow = { id: string; userId: string; role: string };
type InvitationRow = { id: string; email: string; role: string | null; status: string; expiresAt: Date | string | number };

export type Invitation = { email: string; role: Role; expires_at: string; accept_url: string; already_pending: boolean };

/**
 * Makes (or re-uses) a pending invitation for `email` to the caller's company.
 * The server sends no email: the admin passes the accept link on themselves.
 */
export async function inviteMember(adapter: DBAdapter, tenant: TenantContext, email: string, role: Role, baseURL: string): Promise<Invitation> {
  requireAdmin(tenant, "invite people");
  const address = email.trim().toLowerCase();

  // Already in the company?
  const user = await adapter.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: address }] });
  if (user) {
    const existing = await adapter.findOne<MemberRow>({
      model: "member",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "userId", value: user.id },
      ],
    });
    if (existing) throw new CompanyError(`${address} is already a member of this company. Nothing was changed.`);
  }

  const link = (id: string) => `${baseURL}/accept-invitation?id=${encodeURIComponent(id)}`;

  // A pending, unexpired invitation for the same email and company: give the same link again.
  const pending = await adapter.findMany<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });
  const live = pending.find((i) => new Date(i.expiresAt).getTime() > Date.now());
  if (live) {
    return {
      email: address,
      role: toRole(live.role ?? "member"),
      expires_at: new Date(live.expiresAt).toISOString(),
      accept_url: link(live.id),
      already_pending: true,
    };
  }

  const expiresAt = new Date(Date.now() + INVITATION_HOURS * 60 * 60 * 1000);
  // Better Auth gives the row a long random id, so the link cannot be guessed.
  const created = await adapter.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: { organizationId: tenant.orgId, email: address, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: tenant.userId },
  });
  return { email: address, role, expires_at: expiresAt.toISOString(), accept_url: link(created.id), already_pending: false };
}

/**
 * Removes someone from the caller's company. They lose access on their next call.
 * `confirm` (step 16) runs after every check and before the delete, with who would be removed:
 * if it returns a result, nothing is removed and that result is given back instead.
 */
export async function removeMember(
  adapter: DBAdapter,
  tenant: TenantContext,
  email: string,
  confirm?: (who: { email: string; role: Role }) => Promise<Record<string, unknown> | undefined>,
): Promise<{ email: string; role: Role } | { stopped: Record<string, unknown> }> {
  requireAdmin(tenant, "remove people");
  const address = email.trim().toLowerCase();
  if (address === tenant.email.toLowerCase()) {
    throw new CompanyError("You cannot remove yourself. Ask another admin of this company to do it. Nothing was changed.");
  }
  const user = await adapter.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: address }] });
  // The same answer whether the account does not exist or is in another
  // company, so this tool cannot be used to find out who uses Stockroom.
  const notHere = new CompanyError(`${address} is not a member of this company. Nothing was changed.`);
  if (!user) throw notHere;
  const member = await adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "userId", value: user.id },
    ],
  });
  if (!member) throw notHere;
  const stopped = await confirm?.({ email: address, role: toRole(member.role) });
  if (stopped) return { stopped };
  await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });
  // Cancel any invitation still waiting for them, so the old link cannot bring them back.
  await adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });
  return { email: address, role: toRole(member.role) };
}

/** The role check for the admin-only company tools. The role was read from D1 for THIS request. */
export function requireAdmin(tenant: TenantContext, what: string): void {
  if (tenant.role !== "admin") {
    throw new CompanyError(`403 Forbidden: only company admins can ${what}. You are a member of this company. Ask an admin if you need this.`);
  }
}
