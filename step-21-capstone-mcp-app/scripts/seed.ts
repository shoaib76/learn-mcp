/**
 * Gives your own company the sample inventory (suppliers, products, stock history and one
 * delivered purchase order), so your signed-in account has something to work with.
 *
 *   npm run db:seed -- you@example.com                 for `npm run dev`: local sign-in database + Neon dev branch
 *   npm run db:seed -- you@example.com --staging       staging: its D1 on Cloudflare + Neon staging branch
 *   npm run db:seed -- you@example.com --production    production: its D1 on Cloudflare + Neon production branch
 *
 * Sign up through Claude (or the local sign-in page) FIRST, so your account and company exist.
 * It copies the demo company's data into every company where you are the admin (owner).
 * Running it twice does nothing the second time.
 */
import { checkedEmail, d1Query } from "./d1.ts";
import { isRemote, ownerUrl, settings, targetName, withConnection } from "./neon.ts";

const email = checkedEmail(process.argv.slice(2).find((arg) => !arg.startsWith("--")));

// Step 1: ask the sign-in database (D1) which companies this person is admin of.
const companies = d1Query<{ orgId: string; company: string }>(
  `SELECT m.organizationId AS orgId, o.name AS company
     FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId
    WHERE lower(u.email) = '${email}' AND (m.role LIKE '%admin%' OR m.role LIKE '%owner%')`,
);
if (companies.length === 0) {
  console.error(`No company found where ${email} is an admin. Sign up first (${isRemote ? `through Claude or ChatGPT, at ${settings.url}/mcp` : "at http://localhost:8787/sign-up"}), then run this again.`);
  process.exit(1);
}

// Step 2: copy the demo data into each company.
console.log(`Copying the sample inventory into ${companies.length} company(ies) on the ${targetName}...`);
await withConnection(ownerUrl(), async (db) => {
  for (const { orgId, company } of companies) {
    const [row] = await db.query<{ products: number }>("SELECT copy_demo_data($1) AS products", [orgId]);
    console.log(row?.products ? `  ${company}: copied ${row.products} products.` : `  ${company}: already has products, nothing copied.`);
  }
});
