-- How does Postgres run a search by meaning? EXPLAIN shows its plan.
--
--   npm run db:sql -- scripts/explain-search.sql --remote
--
-- Read-only: it changes nothing. The "question" is a passage that is stored already,
-- so no AI call is needed. Predict first: will it use the HNSW index?

-- 0. How many passages are there, and which company has the most?
SELECT org_id, count(*)::int AS passages, pg_size_pretty(sum(pg_column_size(embedding))) AS embeddings
  FROM policy_passages GROUP BY org_id ORDER BY 2 DESC;

-- 1. The plan Postgres picks on its own. With a few dozen rows it does not use the
--    HNSW index: reading them all is faster, and exact.
EXPLAIN (ANALYZE, COSTS OFF)
SELECT document_id, line FROM policy_passages
 WHERE org_id = (SELECT org_id FROM policy_passages ORDER BY org_id LIMIT 1)
 ORDER BY embedding <=> (SELECT embedding FROM policy_passages ORDER BY org_id, document_id, line LIMIT 1)
 LIMIT 3;

-- 2. The same search, with the other ways switched off, to show the index does work.
--    (SET LOCAL lasts until COMMIT.)
BEGIN READ ONLY;
SET LOCAL enable_seqscan = off;
SET LOCAL enable_bitmapscan = off;
SET LOCAL enable_sort = off;
EXPLAIN (ANALYZE, COSTS OFF)
SELECT document_id, line FROM policy_passages
 ORDER BY embedding <=> (SELECT p.embedding FROM policy_passages p LIMIT 1)
 LIMIT 3;
COMMIT;
