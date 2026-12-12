/**
 * Gives your own company the sample sales data, so your signed-in account sees it.
 *
 *   npm run db:seed -- you@example.com            for `npm run dev`: local sign-in database + Neon step-19-dev branch
 *   npm run db:seed -- you@example.com --staging      staging: its D1 on Cloudflare + Neon step-19-staging branch
 *   npm run db:seed -- you@example.com --production   production: its D1 on Cloudflare + Neon step-19 branch
 *
 * Sign up through Claude (or the local sign-in page) FIRST, so your account and company exist.
 * It copies the demo company's data into every company where you are the admin,
 * into THAT company's database: the shared one, or its dedicated one if
 * `npm run tenant:dedicated` put it on the dedicated tier. (Make a company
 * dedicated BEFORE you seed it.) Running it twice does nothing the second time.
 */
import { DEDICATED_DATABASES, isDedicatedBinding } from "../src/tenant-databases.ts";
import { checkedEmail, d1Query } from "./d1.ts";
import { isRemote, onDatabase, ownerUrl, settings, targetName, withConnection } from "./neon.ts";

const email = checkedEmail(process.argv.slice(2).find((arg) => !arg.startsWith("--")));

// Step 1: ask the sign-in database (D1) which companies this person is admin of, and their tier.
const companies = d1Query<{ orgId: string; company: string; tier: string | null; binding: string | null }>(
  `SELECT m.organizationId AS orgId, o.name AS company, t.tier AS tier, t.database_binding AS binding
     FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId
     LEFT JOIN tenants t ON t.org_id = m.organizationId
    WHERE lower(u.email) = '${email}' AND (m.role LIKE '%admin%' OR m.role LIKE '%owner%')`,
);
if (companies.length === 0) {
  console.error(`No company found where ${email} is an admin. Sign up first (${isRemote ? `through Claude or ChatGPT, at ${settings.url}/mcp` : "at http://localhost:8787/sign-up"}), then run this again.`);
  process.exit(1);
}

// Step 2: copy the demo data into each company, in its own database.
console.log(`Copying the sample sales into ${companies.length} company(ies) on the ${targetName}...`);
for (const { orgId, company, tier, binding } of companies) {
  const dedicated = tier === "dedicated" && isDedicatedBinding(binding);
  const url = dedicated ? onDatabase(ownerUrl(), DEDICATED_DATABASES[binding]) : ownerUrl();
  const where = dedicated ? `dedicated database ${DEDICATED_DATABASES[binding]}` : "shared database";
  await withConnection(url, async (db) => {
    const [row] = await db.query<{ orders: number }>("SELECT copy_demo_data($1) AS orders", [orgId]);
    console.log(row?.orders ? `  ${company} (${where}): copied ${row.orders} orders.` : `  ${company} (${where}): already has sales data, nothing copied.`);
  });
}
