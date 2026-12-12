-- npm run db:sql -- scripts/stock-check.sql
-- As the owner (no row-level security): how many products, low products and open orders each company has.
-- Useful after the seed, to see that every company got its own copy of the demo data.
SELECT p.org_id,
       count(*)                                                        AS products,
       count(*) FILTER (WHERE coalesce(m.on_hand, 0) <= p.reorder_point) AS at_or_below_reorder_point,
       (SELECT count(*) FROM purchase_orders o
         WHERE o.org_id = p.org_id AND o.status IN ('awaiting_approval', 'approved', 'sent')) AS open_orders
  FROM products p
  LEFT JOIN (SELECT org_id, product_id, sum(quantity) AS on_hand FROM stock_movements GROUP BY org_id, product_id) m
         ON m.org_id = p.org_id AND m.product_id = p.product_id
 GROUP BY p.org_id
 ORDER BY p.org_id;
