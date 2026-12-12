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
