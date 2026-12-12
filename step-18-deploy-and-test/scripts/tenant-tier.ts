/**
 * Puts a company on the DEDICATED tier: from its next request on, the tenant
 * router sends its queries to its own database instead of the shared one.
 *
 *   npm run tenant:dedicated -- admin@example.com            local sign-in database
 *   npm run tenant:dedicated -- admin@example.com --staging      staging's D1 on Cloudflare
 *   npm run tenant:dedicated -- admin@example.com --production   production's D1 on Cloudflare
 *
 * It picks the company where that person is an admin. If they admin more than
 * one, add --company "<exact company name>".
 *
 * Do this BEFORE the company has any data. It does not move rows that are
 * already in the shared database (a real move is a planned job: copy, check,
 * switch, then delete; see TENANCY.md). So it stops if the company already has
 * orders or policy documents in the shared database.
 */
import { DEDICATED_DATABASES } from "../src/tenant-databases.ts";
import { checkedEmail, d1Query } from "./d1.ts";
import { stageFlag, targetName, withNeon } from "./neon.ts";

const BINDING = "HYPERDRIVE_ENTERPRISE" satisfies keyof typeof DEDICATED_DATABASES;

const args = process.argv.slice(2);
const companyIndex = args.indexOf("--company");
const companyName = companyIndex >= 0 ? args[companyIndex + 1] : undefined;
const email = checkedEmail(args.find((arg, i) => !arg.startsWith("--") && (companyIndex < 0 || i !== companyIndex + 1)));

const companies = d1Query<{ orgId: string; company: string; tier: string | null }>(
  `SELECT m.organizationId AS orgId, o.name AS company, t.tier AS tier
     FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId
     LEFT JOIN tenants t ON t.org_id = m.organizationId
    WHERE lower(u.email) = '${email}' AND (m.role LIKE '%admin%' OR m.role LIKE '%owner%')`,
);
const matches = companyName ? companies.filter((c) => c.company === companyName) : companies;
if (matches.length !== 1) {
  console.error(
    matches.length === 0
      ? `No company found where ${email} is an admin${companyName ? ` named "${companyName}"` : ""}.`
      : `${email} is an admin of more than one company: ${matches.map((c) => `"${c.company}"`).join(", ")}. Add --company "<name>".`,
  );
  process.exit(1);
}
const [target] = matches;
if (!target) process.exit(1);
if (target.tier === "dedicated") {
  console.log(`${target.company} is already on the dedicated tier. Nothing to do.`);
  process.exit(0);
}

// Refuse if the company already has rows in the shared database: they would be left behind.
// (The company is set for this one transaction, like the Worker does, so it works even for an owner held to RLS.)
const [shared] = await withNeon(async (db) => {
  await db.exec("BEGIN READ ONLY");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [target.orgId]);
    return await db.query<{ n: number }>(
      "SELECT ((SELECT count(*) FROM orders WHERE org_id = $1) + (SELECT count(*) FROM policy_documents WHERE org_id = $1))::int AS n",
      [target.orgId],
    );
  } finally {
    await db.exec("COMMIT");
  }
});
if (shared?.n) {
  console.error(`${target.company} already has ${shared.n} orders or policy documents in the shared database on the ${targetName}. Use a new company for the dedicated tier.`);
  process.exit(1);
}

// The org id comes from D1 itself (not from you), and we check it is a plain id before it goes in the SQL text.
if (!/^[A-Za-z0-9_-]+$/.test(target.orgId)) {
  console.error("That company id has unexpected characters. Stopping.");
  process.exit(1);
}
d1Query(`INSERT INTO tenants (org_id, tier, database_binding) VALUES ('${target.orgId}', 'dedicated', '${BINDING}')`);
console.log(`${target.company} is now on the dedicated tier: its data goes to ${DEDICATED_DATABASES[BINDING]} (binding ${BINDING}).`);
console.log(`Next: npm run db:seed -- ${email}${stageFlag}`);
