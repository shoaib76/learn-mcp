/**
 * Measures the search by meaning with the fixed question set in evals/retrieval.json.
 *
 *   npm run eval:retrieval        with the real model (bge-m3 on Workers AI)
 *   npm run eval:retrieval:test   with the test embedder: no network. CI runs this one.
 *
 * It never touches Neon. It builds a Postgres in memory with the real migrations,
 * loads both companies' policies side by side in the same tables, and asks every
 * question as its company, as stockroom_app, so row-level security is on.
 *
 * Two numbers decide pass or fail (pass_mark in the JSON file):
 *   found in the top three   the right rule was among the passages returned
 *   abstained                an off-topic question got no passages
 *
 * The similarity columns are for choosing the threshold: it should sit below the
 * lowest "right rule" and above the highest "off-topic" score.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { Query } from "../src/db.ts";
import { passageText, productsWithDescriptions, productText, saveDocument, saveProductEmbeddings, searchPolicies, searchProducts } from "../src/policies.ts";
import { scriptEmbedder } from "./embedder.ts";
import { applyMigrations } from "./migrations.ts";
import { POLICY_SETS, readPolicySet, type PolicySet } from "./policy-files.ts";

type Question = { company: PolicySet; question: string; expect: "abstain" | { document: string; line: number } };
type ProductQuestion = { looking_for: string; expect: string };
const suite = JSON.parse(readFileSync(join(import.meta.dirname, "..", "evals", "retrieval.json"), "utf8")) as {
  pass_mark: { found_in_top_three: number; abstained: number };
  questions: Question[];
  products: ProductQuestion[];
  product_codes: ProductQuestion[];
};

const embedder = scriptEmbedder();
const pg = await PGlite.create({ extensions: { vector } });
const ownerQuery = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
await applyMigrations({ exec: async (sql) => void (await pg.exec(sql)), query: ownerQuery });

/** One transaction as the connector role, with the company set, like the Worker. */
async function asCompany<T>(orgId: string, work: (query: Query) => Promise<T>): Promise<T> {
  await pg.exec("BEGIN; SET LOCAL ROLE stockroom_app");
  try {
    await pg.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(async (sql, params) => (await pg.query<Record<string, unknown>>(sql, params)).rows);
    await pg.exec("COMMIT");
    return result;
  } catch (error) {
    await pg.exec("ROLLBACK");
    throw error;
  }
}

// ---- Load both companies ----
for (const set of POLICY_SETS) {
  await ownerQuery("SELECT copy_demo_data($1)", [set]);
  for (const { title, passages } of readPolicySet(set)) {
    const embeddings = await embedder.embed(passages.map((p) => passageText(title, p)));
    await asCompany(set, (query) => saveDocument(query, set, { title, passages, embeddings, model: embedder.model, updatedBy: null }));
  }
}
const products = await asCompany("standard", (query) => productsWithDescriptions(query, "standard"));
const productEmbeddings = await embedder.embed(products.map((p) => productText(p.name, p.description)));
await asCompany("standard", (query) =>
  saveProductEmbeddings(query, "standard", products.map((p, i) => ({ name: p.name, embedding: productEmbeddings[i]! })), embedder.model),
);

// ---- The twelve policy questions ----
// Each search runs twice: once with the threshold (what a user gets), and once without (to show the scores).
const NO_THRESHOLD = -1;
let found = 0;
let abstained = 0;
const rightScores: number[] = [];
const offTopicScores: number[] = [];
const table: Record<string, unknown>[] = [];
for (const { company, question, expect } of suite.questions) {
  const [embedding] = await embedder.embed([question]);
  const search = (minSimilarity: number) =>
    asCompany(company, (query) => searchPolicies(query, company, { embedding: embedding!, model: embedder.model, minSimilarity }));
  const answer = (await search(embedder.minSimilarity.policy)).passages;
  const nearest = (await search(NO_THRESHOLD)).passages;

  let ok: boolean;
  if (expect === "abstain") {
    ok = answer.length === 0;
    if (ok) abstained++;
    offTopicScores.push(nearest[0]?.similarity ?? 0);
  } else {
    const isRight = (p: { document_id: string; line: number }) => p.document_id === expect.document && p.line === expect.line;
    ok = answer.some(isRight);
    if (ok) found++;
    rightScores.push(nearest.find(isRight)?.similarity ?? 0);
  }
  table.push({
    company,
    question: question.slice(0, 48),
    expected: expect === "abstain" ? "abstain" : `${expect.document}:${expect.line}`,
    got: answer.map((p) => `${p.document_id}:${p.line}`).join(" ") || "abstain",
    top: nearest[0]?.similarity,
    pass: ok ? "yes" : "NO",
  });
}
console.log(`\nPolicy questions, with ${embedder.model} and threshold ${embedder.minSimilarity.policy}:`);
console.table(table);
console.log(`Lowest score of a right rule: ${Math.min(...rightScores)}. Highest score of an off-topic question: ${Math.max(...offTopicScores)}.`);

// ---- Products by meaning, and by words (a report: it does not decide pass or fail) ----
async function productReport(list: ProductQuestion[]): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (const { looking_for, expect } of list) {
    const [embedding] = await embedder.embed([looking_for]);
    const search = (minSimilarity: number) =>
      asCompany("standard", (query) => searchProducts(query, "standard", { embedding: embedding!, model: embedder.model, minSimilarity }, 3));
    const answer = (await search(embedder.minSimilarity.product)).products.map((p) => p.product);
    const nearest = (await search(NO_THRESHOLD)).products[0];
    // Search by WORDS: Postgres full-text search on the same text, every word must match.
    const byWords = await asCompany("standard", (query) =>
      query(
        `SELECT name FROM products
          WHERE org_id = $1 AND to_tsvector('english', name || ' ' || coalesce(description, '')) @@ plainto_tsquery('english', $2)
          ORDER BY name LIMIT 3`,
        ["standard", looking_for],
      ),
    );
    const right = (names: string[]) => (expect === "abstain" ? names.length === 0 : names.includes(expect));
    rows.push({
      looking_for,
      expected: expect,
      nearest: `${nearest?.product} (${nearest?.similarity})`,
      by_meaning: right(answer) ? "yes" : "NO",
      by_words: right(byWords.map((r) => String(r.name))) ? "yes" : "NO",
    });
  }
  return rows;
}
console.log(`\nProducts by description, threshold ${embedder.minSimilarity.product}:`);
console.table(await productReport(suite.products));
console.log("\nProducts by code or size (is search by words worth adding?):");
console.table(await productReport(suite.product_codes));

// ---- Pass or fail ----
const answerable = suite.questions.filter((q) => q.expect !== "abstain").length;
const offTopic = suite.questions.length - answerable;
console.log(`\nFound in the top three: ${found} of ${answerable} (pass mark ${suite.pass_mark.found_in_top_three}).`);
console.log(`Abstained when it should: ${abstained} of ${offTopic} (pass mark ${suite.pass_mark.abstained}).`);
await pg.close();
if (found < suite.pass_mark.found_in_top_three || abstained < suite.pass_mark.abstained) {
  console.error("FAILED: the search got worse.");
  process.exitCode = 1;
} else {
  console.log("PASSED.");
}
