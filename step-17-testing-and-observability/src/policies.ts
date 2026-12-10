/**
 * Policy documents and search by meaning: splitting a document into passages,
 * saving them, and finding the nearest ones. The Worker's tools, `npm run embed`
 * and `npm run eval:retrieval` all use this file, so they all behave the same.
 *
 * Every function takes `query`, which is already inside a transaction with the
 * company set (row-level security), and ALSO filters on org_id itself.
 */
import type { Query } from "./db.ts";
import { vectorText } from "./embedding.ts";

/** How many passages a policy search returns at most. */
export const MAX_PASSAGES = 3;
/** Limits for one document. */
export const MAX_DOCUMENT_CHARACTERS = 20_000;
export const MAX_RULES = 100;
export const MAX_RULE_CHARACTERS = 1_500;

export type Passage = { line: number; content: string };

/** A problem with a document that the person who wrote it can fix. */
export class DocumentError extends Error {}

/** The mark in front of a list item: 1. or 1) or 1.2 or a) or - or * */
const LIST_MARK = /^(\d+[.)]|\d+(\.\d+)+[.)]?|[a-z]\)|[-*•])\s+/i;

/**
 * Splits a document into one passage per rule, each with the line it starts on.
 *
 * Every line is a rule of its own, except a line that carries on the one above: an
 * indented line, or a line with no mark ("1." or "-") under one that has a mark.
 * Headings ("# ...") and blank lines are not rules, but they count as lines, so a
 * citation points at the real line.
 */
export function splitIntoPassages(text: string): Passage[] {
  const passages: Passage[] = [];
  let current: Passage | undefined;
  for (const [index, raw] of text.split(/\r\n|\r|\n/).entries()) {
    const line = raw.trim();
    if (line === "" || /^#{1,6}\s/.test(line)) {
      current = undefined;
    } else if (current && !LIST_MARK.test(line) && (/^\s/.test(raw) || LIST_MARK.test(current.content))) {
      current.content += ` ${line}`;
    } else {
      current = { line: index + 1, content: line };
      passages.push(current);
    }
  }
  return passages;
}

/** Splits a document, or explains why it cannot be saved. */
export function passagesOf(text: string): Passage[] {
  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    throw new DocumentError(
      `The document is too large: ${text.length} characters, and the most is ${MAX_DOCUMENT_CHARACTERS}. Split it into smaller documents with different titles.`,
    );
  }
  const passages = splitIntoPassages(text);
  if (passages.length === 0) {
    throw new DocumentError("The document has no rules in it. Write one rule per line, for example: 1. Returns are accepted within 30 days.");
  }
  if (passages.length > MAX_RULES) {
    throw new DocumentError(
      `The document is too large: ${passages.length} rules, and the most is ${MAX_RULES}. Split it into smaller documents with different titles.`,
    );
  }
  const long = passages.find((p) => p.content.length > MAX_RULE_CHARACTERS);
  if (long) {
    throw new DocumentError(`The rule on line ${long.line} is too long: the most is ${MAX_RULE_CHARACTERS} characters. Split it into shorter rules, one per line.`);
  }
  return passages;
}

/** The text we embed for a passage: the title gives the rule its topic, and the "3." in front means nothing. */
export const passageText = (title: string, passage: Passage): string => `${title}: ${passage.content.replace(LIST_MARK, "")}`;

/** The text we embed for a product. */
export const productText = (name: string, description: string): string => `${name}. ${description}`;

/** "Credit terms" -> "credit-terms". Letters of any alphabet are kept. */
export function documentIdOf(title: string): string {
  const id = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  if (!id) throw new DocumentError("The title needs at least one letter or number.");
  return id;
}

const plainTitle = (title: string): string => title.normalize("NFKC").trim().toLowerCase();

export type NewDocument = { title: string; passages: Passage[]; embeddings: number[][]; model: string; updatedBy: string | null };

/** Saves a document, replacing its previous version (`replaced` says if there was one). */
export async function saveDocument(query: Query, orgId: string, doc: NewDocument): Promise<{ documentId: string; replaced: boolean }> {
  const documentId = documentIdOf(doc.title);
  if (doc.embeddings.length !== doc.passages.length) throw new Error("saveDocument needs one embedding per passage");
  // "Fees < 10%" and "Fees > 10%" both become "fees-10". Never wipe out one with the other.
  const [existing] = await query("SELECT title FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  if (existing && plainTitle(String(existing.title)) !== plainTitle(doc.title)) {
    throw new DocumentError(`The title is too much like an existing document, "${String(existing.title)}". Use exactly that title to replace it, or a more different one.`);
  }
  // This also locks the document's row, so two saves of it wait for each other.
  await query(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE SET title = excluded.title, updated_by = excluded.updated_by, updated_at = now()`,
    [orgId, documentId, doc.title, doc.updatedBy],
  );
  const old = await query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2 RETURNING line", [orgId, documentId]);
  for (const [i, passage] of doc.passages.entries()) {
    await query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding_model, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector)",
      [orgId, documentId, passage.line, passage.content, doc.model, vectorText(doc.embeddings[i]!)],
    );
  }
  return { documentId, replaced: old.length > 0 };
}

/** A question's embedding, the model that made it, and the threshold. */
export type SearchBy = { embedding: number[]; model: string; minSimilarity: number };

export type FoundPassage = { document: string; document_id: string; line: number; text: string; similarity: number };
export type PolicySearch = {
  passages: FoundPassage[];
  /** Why there are no passages, when there are none. */
  reason?: "nothing_close" | "no_policies" | "other_model";
};

/** The company's passages nearest in meaning: three at most, none below the threshold. */
export async function searchPolicies(query: Query, orgId: string, by: SearchBy): Promise<PolicySearch> {
  // Only matters for a big table, where Postgres uses the HNSW index: the index
  // finds the nearest rows of ALL companies first, and the company filter then drops
  // the others', which could leave too few. This makes it keep looking.
  await query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)", []);
  // <=> is the cosine distance: 0 is the same meaning. Similarity is 1 minus it.
  // ORDER BY the distance itself: that is the only form the index can serve.
  const rows = await query(
    `SELECT d.title, p.document_id, p.line, p.content, (1 - (p.embedding <=> $2::vector))::float8 AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT ${MAX_PASSAGES}`,
    [orgId, vectorText(by.embedding), by.model],
  );
  const passages = rows
    .filter((r) => Number(r.similarity) >= by.minSimilarity)
    .map((r) => ({
      document: String(r.title),
      document_id: String(r.document_id),
      line: Number(r.line),
      text: String(r.content),
      similarity: round(r.similarity),
    }));
  if (passages.length > 0) return { passages };
  if (rows.length > 0) return { passages, reason: "nothing_close" };
  // No rows at all: either no policies, or they were embedded by another model.
  const [all] = await query("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId]);
  return { passages, reason: Number(all?.n) > 0 ? "other_model" : "no_policies" };
}

export type FoundProduct = { product: string; category: string; list_price: number; description: string; similarity: number };
export type ProductSearch = {
  products: FoundProduct[];
  /** Why there are no products, when there are none. */
  reason?: "nothing_close" | "not_ready";
};

/** The company's products nearest in meaning, none below the threshold. */
export async function searchProducts(query: Query, orgId: string, by: SearchBy, limit: number): Promise<ProductSearch> {
  const rows = await query(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
            (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_embedding_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, vectorText(by.embedding), by.model, limit],
  );
  const products = rows
    .filter((r) => Number(r.similarity) >= by.minSimilarity)
    .map((r) => ({
      product: String(r.name),
      category: String(r.category),
      list_price: Number(r.list_price),
      description: String(r.description),
      similarity: round(r.similarity),
    }));
  if (products.length > 0) return { products };
  return { products, reason: rows.length > 0 ? "nothing_close" : "not_ready" };
}

/** The company's products that have a description to embed. */
export async function productsWithDescriptions(query: Query, orgId: string): Promise<{ name: string; description: string }[]> {
  const rows = await query("SELECT name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY name", [orgId]);
  return rows.map((r) => ({ name: String(r.name), description: String(r.description) }));
}

/** Saves the embeddings of product descriptions. */
export async function saveProductEmbeddings(query: Query, orgId: string, products: { name: string; embedding: number[] }[], model: string): Promise<void> {
  for (const { name, embedding } of products) {
    await query("UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4 WHERE org_id = $1 AND name = $2", [
      orgId,
      name,
      vectorText(embedding),
      model,
    ]);
  }
}

const round = (value: unknown): number => Math.round(Number(value) * 1000) / 1000;
