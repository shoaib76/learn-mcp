# Step 08 notes

**Live server:** https://learn-mcp-step-08.shoaib76.workers.dev/mcp

**Project defence video:** (add the link here)

The step 7 sales server, plus search by meaning. People ask in their own words. The server finds the closest rule in their own company's policies and says which document and line it came from. If no rule is close enough, it says so.

## What I built

- **Two new tables in Neon**, `policy_documents` and `policy_passages`, with forced row-level security (`db/migrations/0009_search_by_meaning.sql`). Each rule is one passage, with its own embedding.
- **`search_sales_policy`**: returns up to 3 rules with document, line and similarity, or abstains.
- **`find_products`**: finds products that fit a description.
- **`add_policy_document`** (admins only): adds or replaces a document.
- **A question set**, `evals/retrieval.json`, run by `npm run eval:retrieval`, and in CI by `.github/workflows/step-08.yml`.

## Words to know

- **Embedding**: a list of 1,024 numbers that stands for the meaning of a text.
- **Passage**: one piece of a document. Here, one rule.
- **Similarity**: how close two meanings are. Closer to 1 is a better match.
- **Threshold**: the lowest similarity we accept.
- **Abstain**: say "not covered" instead of guessing.

## Retrieval results

Model: `@cf/baai/bge-m3` on Workers AI.

| Measure | Result | Pass mark |
| --- | --- | --- |
| Right rule found in the top three | **10 of 10** | 10 |
| Abstained when the policies do not cover it | **2 of 2** | 2 |

**Threshold: 0.5**, for policies and for products.

| | Highest off-topic score | Lowest right score |
| --- | --- | --- |
| Policies | 0.373 | 0.557 |
| Products | 0.452 | 0.632 |

0.5 sits between the two in both rows. This is a small set of questions, so the threshold should be checked again when there are more documents.

- **Passage size matters.** With one passage per whole document, the score fell from 10 of 10 to 0 of 10 (measured with the test embedder).
- **No hybrid search.** All 3 product-code searches were found by meaning alone, so keyword search was not needed.
- **CI uses a test embedder** that matches words, so it needs no API key. It checks the code, not the real model. The numbers above come from the real model, run by hand.

## Speed and cost

- **EXPLAIN:** with 15 passages, Postgres finds the company's rows with the primary key and sorts them (0.226 ms on the shared database). It does not need the HNSW index for a table this small. With the other plans turned off, it can use the index `policy_passages_embedding_idx` (0.071 ms).
- **Storage:** 15 embeddings take 60 kB, so 1,000 passages are about 4 MB, plus the index.
- **Embedding (an estimate):** about 43 neurons for 1,000 short passages. The free plan has 10,000 neurons a day.

## Tenant isolation

- The company comes only from the verified token, never from tool input.
- Row-level security is forced on both new tables, and each search also filters on `org_id`.
- The connector role `stockroom_app` cannot skip row-level security (`npm run db:check:remote` passes on both databases).
- A test proves one company's search never returns another company's passage. I checked that it can fail: with the company filter removed, the leak test failed.

## Test results

**Automated:** `npm test` passes **231 tests in 9 files**. The typecheck is clean.

**Live, on the deployed server** (8 December 2026):

| Question | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Can I give 12% off without asking my manager? | Yes, up to 15% (Discounts, line 3) | No, up to 5% (line 4), and never above 8% (line 6) |
| How many vacation days do I get? | Not covered | Not covered (`abstained: true`) |
| Products good to dip in tea | Digestive Biscuits 24 pack | Digestive Biscuits 24 pack |

The same question gives each company its own rule. Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png). In ChatGPT the connector still has its old name, "Stockroom step 07", but the answers come from step 8: the step 7 server has no policy search.

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-08` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-08-auth` |
| KV (settings cache) | binding `CACHE` |
| Neon branches | `step-08` and `step-08-dev`, each with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |
| Workers AI | binding `AI` |

## Commands new in this step

| Command | What it does |
| --- | --- |
| `npm run embed -- <email> --remote` | Loads a company's policies and makes the embeddings |
| `npm run eval:retrieval` | Runs the question set with the real model |
| `npm run eval:retrieval:test` | The same with the test embedder (used in CI) |
| `npm run db:sql -- scripts/explain-search.sql --remote` | Shows how Postgres runs the search |

## Review

Problems found in the code review, and fixed:

- Two documents with similar titles could overwrite each other.
- Rules written as plain lines, `1.1` or `a)` were joined into one passage.
- The dedicated-tier script read its email argument wrongly, and did not count policy documents before moving a company.

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
