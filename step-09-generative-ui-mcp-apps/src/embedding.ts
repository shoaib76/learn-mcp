/**
 * What the Worker, the scripts and the tests all need to know about embeddings.
 * This file uses nothing from Cloudflare or Node.js, so all three can import it.
 *
 * The question and the passages MUST be embedded by the same model. Each model
 * invents its own meaning for its 1,024 numbers, so numbers from two models
 * cannot be compared, even when the lists are equally long.
 */

/** How many numbers are in one embedding. The columns are vector(1024). */
export const DIMENSIONS = 1024;

/** The most texts to send to the model in one call. */
export const BATCH_SIZE = 50;

/** The real model, on Cloudflare Workers AI. */
export const REAL_MODEL = "@cf/baai/bge-m3";

/** Something that turns texts into embeddings. */
export type Embedder = {
  /** The model's name, saved beside every embedding it makes. */
  model: string;
  /**
   * The threshold: the lowest similarity a search result may have (1 = same
   * meaning, 0 = unrelated). Below it, the search abstains. Each model spreads
   * its scores differently, so each has its own thresholds.
   */
  minSimilarity: { policy: number; product: number };
  embed(texts: string[]): Promise<number[][]>;
};

/** bge-m3's thresholds, tuned with `npm run eval:retrieval`. 0.5 is the book's starting point. */
export const REAL_MIN_SIMILARITY = { policy: 0.5, product: 0.5 };

/** Making embeddings failed. Its message never holds the text that was sent. */
export class EmbeddingError extends Error {}

/** Splits the texts into batches, embeds each, and checks every embedding. */
export async function embedInBatches(texts: string[], embedBatch: (batch: string[]) => Promise<unknown>): Promise<number[][]> {
  const all: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    all.push(...checkEmbeddings(await embedBatch(batch), batch.length));
  }
  return all;
}

/** Fails loudly unless there is one embedding per text, each of exactly 1,024 normal numbers. */
export function checkEmbeddings(value: unknown, expected: number): number[][] {
  if (!Array.isArray(value) || value.length !== expected) {
    throw new EmbeddingError(`Expected ${expected} embedding(s) from the model, got ${Array.isArray(value) ? value.length : "none"}.`);
  }
  for (const vector of value) {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((n) => Number.isFinite(n))) {
      throw new EmbeddingError(`Expected every embedding to be ${DIMENSIONS} numbers, got ${Array.isArray(vector) ? vector.length : typeof vector}.`);
    }
  }
  return value as number[][];
}

/** An embedding the way pgvector reads it: "[0.1,-0.2,...]". */
export const vectorText = (embedding: number[]): string => `[${embedding.join(",")}]`;
