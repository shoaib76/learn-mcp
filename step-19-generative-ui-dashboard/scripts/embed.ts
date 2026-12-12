/**
 * Makes your company searchable by meaning: loads its sample policies and embeds
 * them, and embeds its product descriptions.
 *
 *   npm run embed -- you@example.com            for `npm run dev`: Neon step-19-dev branch
 *   npm run embed -- you@example.com --staging      staging: Neon step-19-staging branch
 *   npm run embed -- you@example.com --production   production: Neon step-19 branch
 *
 * Run `npm run db:seed` FIRST, so the company has products. Like the seed, it works
 * on every company where that person is an admin, in that company's own database.
 *
 * A company on the shared tier gets policies/standard (discounts up to 15%). The
 * dedicated one gets policies/enterprise (up to 5%). Pick another with --set <name>.
 *
 * Safe to run again: each document replaces its previous version.
 */
import { passageText, productsWithDescriptions, productText, saveDocument, saveProductEmbeddings } from "../src/policies.ts";
import { DEDICATED_DATABASES, isDedicatedBinding } from "../src/tenant-databases.ts";
import { checkedEmail, d1Query } from "./d1.ts";
import { scriptEmbedder } from "./embedder.ts";
import type { MigrationDb } from "./migrations.ts";
import { onDatabase, ownerUrl, targetName, withConnection } from "./neon.ts";
import { POLICY_SETS, readPolicySet, type PolicySet } from "./policy-files.ts";

const args = process.argv.slice(2);
const setIndex = args.indexOf("--set");
const chosenSet = setIndex >= 0 ? args[setIndex + 1] : undefined;
if (setIndex >= 0 && !POLICY_SETS.includes(chosenSet as PolicySet)) {
  console.error(`--set must be one of: ${POLICY_SETS.join(", ")}`);
  process.exit(1);
}
const email = checkedEmail(args.find((arg, i) => !arg.startsWith("--") && (setIndex < 0 || i !== setIndex + 1)));
const embedder = scriptEmbedder();

/** Runs `work` in one transaction with the company set, like the Worker does. */
async function asCompany<T>(db: MigrationDb, orgId: string, work: (query: MigrationDb["query"]) => Promise<T>): Promise<T> {
  await db.exec("BEGIN");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(db.query);
    await db.exec("COMMIT");
    return result;
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

// Step 1: which companies is this person an admin of, and where is their data?
const companies = d1Query<{ orgId: string; company: string; tier: string | null; binding: string | null }>(
  `SELECT m.organizationId AS orgId, o.name AS company, t.tier AS tier, t.database_binding AS binding
     FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId
     LEFT JOIN tenants t ON t.org_id = m.organizationId
    WHERE lower(u.email) = '${email}' AND (m.role LIKE '%admin%' OR m.role LIKE '%owner%')`,
);
if (companies.length === 0) {
  console.error(`No company found where ${email} is an admin. Sign up first, then run this again.`);
  process.exit(1);
}

console.log(`Embedding with ${embedder.model} for ${companies.length} company(ies) on the ${targetName}...`);
for (const { orgId, company, tier, binding } of companies) {
  // A dedicated company whose database we do not know must never land in the shared one.
  if (tier === "dedicated" && !isDedicatedBinding(binding)) throw new Error(`${company} is dedicated, but its database "${binding}" is not on the list.`);
  const url = isDedicatedBinding(binding) ? onDatabase(ownerUrl(), DEDICATED_DATABASES[binding]) : ownerUrl();
  const set = (chosenSet as PolicySet | undefined) ?? (tier === "dedicated" ? "enterprise" : "standard");

  // Step 2: the policies, one document at a time. Embed first, then save.
  await withConnection(url, async (db) => {
    for (const { title, passages } of readPolicySet(set)) {
      const embeddings = await embedder.embed(passages.map((p) => passageText(title, p)));
      const { replaced } = await asCompany(db, orgId, (query) => saveDocument(query, orgId, { title, passages, embeddings, model: embedder.model, updatedBy: null }));
      console.log(`  ${company}: ${replaced ? "replaced" : "added"} "${title}" (${passages.length} rules, from policies/${set}).`);
    }

    // Step 3: the product descriptions.
    const products = await asCompany(db, orgId, (query) => productsWithDescriptions(query, orgId));
    if (products.length === 0) {
      console.log(`  ${company}: no product descriptions found. Run npm run db:seed for this company, then run this again.`);
      return;
    }
    const embeddings = await embedder.embed(products.map((p) => productText(p.name, p.description)));
    await asCompany(db, orgId, (query) =>
      saveProductEmbeddings(query, orgId, products.map((p, i) => ({ name: p.name, embedding: embeddings[i]! })), embedder.model),
    );
    console.log(`  ${company}: embedded ${products.length} product descriptions.`);
  });
}
