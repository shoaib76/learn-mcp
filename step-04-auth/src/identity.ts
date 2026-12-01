/**
 * Who is calling: turns a verified access token into the user, company and
 * role that the tools trust.
 *
 * - The user comes from the token's `sub` claim.
 * - The company comes from the token's `org_id` claim, chosen when the user
 *   connected. No tool argument can change it.
 * - The role is NOT taken from the token. We look it up in D1 on every
 *   request, so if an admin removes or demotes someone, it counts on their
 *   very next call, even though their token has not expired yet.
 */
import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "./auth";

export type Role = "admin" | "member";

export type Identity = {
  userId: string;
  orgId: string;
  role: Role;
  email: string;
  name: string;
};

/** The parts of the verified JWT we read. */
type TokenClaims = { sub?: unknown; azp?: unknown; scope?: unknown; exp?: unknown; [ORG_CLAIM]?: unknown };

export type IdentityResult = { ok: true; identity: Identity } | { ok: false; reason: string };

/** Looks up the caller's CURRENT membership of the company in the token. */
export async function resolveIdentity(db: D1Database, claims: TokenClaims): Promise<IdentityResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? claims[ORG_CLAIM] : "";
  if (!userId || !orgId) {
    return { ok: false, reason: "This token does not name a user and a company. Disconnect and connect again." };
  }

  const row = await db
    .prepare(
      `SELECT m.role AS role, u.email AS email, u.name AS name
         FROM member m JOIN user u ON u.id = m.userId
        WHERE m.userId = ?1 AND m.organizationId = ?2`,
    )
    .bind(userId, orgId)
    .first<{ role: string; email: string; name: string }>();

  if (!row) {
    return { ok: false, reason: "You are no longer a member of this company. Ask its admin to add you again, then reconnect." };
  }
  return { ok: true, identity: { userId, orgId, role: toRole(row.role), email: row.email, name: row.name } };
}

/**
 * Better Auth may store several roles as "admin,member". Anyone holding
 * "admin" (or "owner", Better Auth's default creator role) is an admin here;
 * everyone else is a member, the role with the fewest rights.
 */
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/** Packs the identity into the SDK's AuthInfo, which createMcpHandler hands to our server factory. */
export function toAuthInfo(token: string, claims: TokenClaims, identity: Identity, resource: string): AuthInfo {
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    resource: new URL(resource),
    extra: { identity },
  };
}

/** Reads the identity back out of AuthInfo inside the server factory. */
export function identityFrom(authInfo: AuthInfo | undefined): Identity | undefined {
  const identity = authInfo?.extra?.identity;
  return identity && typeof identity === "object" ? (identity as Identity) : undefined;
}
