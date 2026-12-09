/**
 * The embedder the scripts use on your computer (npm run embed and eval:retrieval):
 *   the real model, through Cloudflare's web API, with WORKERS_AI_API_TOKEN from .dev.vars
 *   the test embedder, with --test (or the environment variable EMBEDDINGS=test)
 *
 * The token is NOT named CLOUDFLARE_API_TOKEN on purpose: Wrangler would pick
 * that one up and use it for deploys too.
 */
import { existsSync } from "node:fs";
import { EmbeddingError, embedInBatches, REAL_MIN_SIMILARITY, REAL_MODEL, type Embedder } from "../src/embedding.ts";
import { testEmbedder } from "../src/test-embedder.ts";

export function scriptEmbedder(): Embedder {
  if (process.argv.includes("--test") || (process.env.EMBEDDINGS as string | undefined) === "test") return testEmbedder;

  if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");
  const account = process.env.WORKERS_AI_ACCOUNT_ID ?? "";
  const token = process.env.WORKERS_AI_API_TOKEN ?? "";
  if (!/^[0-9a-f]{32}$/i.test(account) || token.length < 20) {
    console.error("WORKERS_AI_ACCOUNT_ID or WORKERS_AI_API_TOKEN is missing from .dev.vars. See .dev.vars.example for what goes there.");
    process.exit(1);
  }

  return {
    model: REAL_MODEL,
    minSimilarity: REAL_MIN_SIMILARITY,
    embed: (texts) =>
      embedInBatches(texts, async (batch) => {
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${REAL_MODEL}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        if (!response.ok) {
          const hint = response.status === 401 || response.status === 403 ? " Check the token: it needs Workers AI Read and Workers AI Edit." : "";
          throw new EmbeddingError(`Workers AI answered HTTP ${response.status}.${hint}`);
        }
        const body = (await response.json()) as { result?: { data?: unknown } };
        return body.result?.data;
      }),
  };
}
