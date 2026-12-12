/**
 * The embedder the Worker uses. The EMBEDDINGS variable picks it:
 *   "workers-ai"  the real model, through the AI binding (cloudflare.config.ts)
 *   "test"        the test embedder (vitest.config.ts), with no network
 */
import { env } from "cloudflare:workers";
import { EmbeddingError, embedInBatches, REAL_MIN_SIMILARITY, REAL_MODEL, type Embedder } from "./embedding.ts";
import { testEmbedder } from "./test-embedder.ts";

const workersAi: Embedder = {
  model: REAL_MODEL,
  minSimilarity: REAL_MIN_SIMILARITY,
  embed: (texts) =>
    embedInBatches(texts, async (batch) => {
      try {
        const output = await env.AI.run(REAL_MODEL, { text: batch });
        return "data" in output ? output.data : undefined;
      } catch {
        // Cloudflare's own message may quote what we sent, so it goes no further.
        throw new EmbeddingError("The Workers AI call failed.");
      }
    }),
};

export function workerEmbedder(): Embedder {
  // string: `cf workers types` may give the variable the one value in cloudflare.config.ts, but the tests set another.
  const choice: string = env.EMBEDDINGS;
  if (choice === "workers-ai") return workersAi;
  if (choice === "test") return testEmbedder;
  // Never guess: the wrong model would give confident nonsense.
  throw new EmbeddingError('EMBEDDINGS must be "workers-ai" or "test".');
}
