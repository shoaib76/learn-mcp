/**
 * Gives your own company the sample sales data, so your signed-in account sees it.
 *
 *   npm run db:seed -- you@example.com            for `npm run dev`: local sign-in database + Neon dev branch
 *   npm run db:seed -- you@example.com --remote   for the deployed Worker: Cloudflare D1 + Neon step-05 branch
 *
 * Sign up through Claude (or the local sign-in page) FIRST, so your account and company exist.
 * It copies the demo company's data into every company where you are the admin.
 * Running it twice does nothing the second time.
 */
import { execFileSync } from "node:child_process";
import { isRemote, targetName, withNeon } from "./neon.ts";

const email = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
// The email goes into the SQL below, so allow only plain email characters.
if (!email || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) {
  console.error("Give the email you signed up with, for example: npm run db:seed -- john@example.com");
  process.exit(1);
}

// Step 1: ask the sign-in database (D1) which companies this person is admin of.
const sql = `SELECT m.organizationId AS orgId, o.name AS company FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId WHERE u.email = '${email}' AND (m.role LIKE '%admin%' OR m.role LIKE '%owner%')`;
// We start wrangler with Node directly (no shell), so each argument is passed
// as it is and nothing in it can be read as an extra command.
const output = execFileSync(
  process.execPath,
  ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", "learn-mcp-step-05-auth", isRemote ? "--remote" : "--local", "--json", "--command", sql],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const companies = (JSON.parse(output) as { results: { orgId: string; company: string }[] }[])[0]?.results ?? [];
if (companies.length === 0) {
  console.error(`No company found where ${email} is an admin. Sign up first (${isRemote ? "through Claude" : "at http://localhost:8787/sign-up"}), then run this again.`);
  process.exit(1);
}

// Step 2: copy the demo data into each of those companies in Neon.
console.log(`Copying the sample sales into ${companies.length} company(ies) on the ${targetName}...`);
await withNeon(async (db) => {
  for (const { orgId, company } of companies) {
    const [row] = await db.query<{ orders: number }>("SELECT copy_demo_data($1) AS orders", [orgId]);
    console.log(row?.orders ? `  ${company}: copied ${row.orders} orders.` : `  ${company}: already has sales data, nothing copied.`);
  }
});
