-- Which companies have rows in THIS database, and how many orders each.
-- Run it on both databases to see the tenant router at work:
--   npm run db:sql -- scripts/where-is-the-data.sql --remote
--   npm run db:sql -- scripts/where-is-the-data.sql --remote --enterprise
-- (It runs as the owner, who can see every company. The Worker never can.)
SELECT current_database() AS database, org_id AS company_id, count(*)::int AS orders, max(order_no) AS newest_order
  FROM orders
 WHERE org_id <> 'demo'
 GROUP BY org_id
 ORDER BY org_id;
