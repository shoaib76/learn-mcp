/**
 * Reads a company's members from D1 (Better Auth's `member` and `user` tables).
 * The company ID is always the caller's own, passed in from their identity.
 */
export type CompanyMember = { name: string; email: string; role: "admin" | "member"; joinedAt: string };

export async function listCompanyMembers(db: D1Database, orgId: string, limit: number): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS createdAt
         FROM member m JOIN user u ON u.id = m.userId
        WHERE m.organizationId = ?1
        ORDER BY m.createdAt ASC
        LIMIT ?2`,
    )
    .bind(orgId, limit)
    .all<{ name: string; email: string; role: string; createdAt: string | number }>();

  return results.map((r) => ({
    name: r.name,
    email: r.email,
    role: r.role.split(",").some((x) => x.trim() === "admin" || x.trim() === "owner") ? "admin" : "member",
    // Better Auth saves dates as text or as a number of milliseconds, depending on the driver.
    joinedAt: new Date(typeof r.createdAt === "number" ? r.createdAt : String(r.createdAt)).toISOString(),
  }));
}

/**
 * The names of some users, for showing who made or approved a purchase order. Only people who are
 * STILL members of this company are named, so a list of ids can never reveal anyone else's name.
 * 'auto' (approved under the company's limit) and 'sample' (sample data) get words instead.
 */
export async function namesOf(db: D1Database, orgId: string, ids: (string | null)[]): Promise<Map<string, string>> {
  const names = new Map<string, string>([
    ["auto", "approved automatically (under the company's approval limit)"],
    ["sample", "sample data"],
  ]);
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string" && !names.has(id)))].slice(0, 20);
  if (wanted.length === 0) return names;
  const marks = wanted.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(`SELECT u.id AS id, u.name AS name FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ?1 AND u.id IN (${marks})`)
    .bind(orgId, ...wanted)
    .all<{ id: string; name: string }>();
  for (const r of results) names.set(r.id, r.name);
  for (const id of wanted) if (!names.has(id)) names.set(id, "a former member");
  return names;
}

/** The company's name, for the order text sent to a supplier. */
export async function companyName(db: D1Database, orgId: string): Promise<string> {
  const row = await db.prepare("SELECT name FROM organization WHERE id = ?1").bind(orgId).first<{ name: string }>();
  return row?.name ?? "our company";
}
