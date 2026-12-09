/**
 * The ten business questions behind `answer_business_question`.
 *
 * Each one is FIXED SQL that we wrote and reviewed. The model only picks a
 * question by name and fills in a few checked values; it never writes SQL.
 *
 * Every query takes the same four parameters:
 *   $1 the caller's company (org_id), from their verified token, never from the model
 *   $2 the first day to include, $3 the last day to include
 *   $4 the most rows to return
 *
 * Money is rounded and returned as a plain number (float8), counts as integers
 * and dates as text, so every Postgres driver returns the same JavaScript values.
 */
import type { Query, Row } from "./db";

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "slow_movers",
  "sold_vs_list_price",
  "recent_orders",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

type Question = { title: string; sql: string };

// Most questions read order lines (orders joined to their items)...
const FROM_LINES = `
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
// ...of the caller's company only, inside the date range.
const IN_RANGE = `
 WHERE o.org_id = $1
   AND o.order_date BETWEEN $2::date AND $3::date`;

const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue and number of orders per month",
    // The newest months, shown oldest first so the trend reads left to right.
    sql: `
SELECT month, orders, revenue FROM (
  SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
         count(DISTINCT o.order_id)::int AS orders,
         ${REVENUE} AS revenue
  ${FROM_LINES}
  ${IN_RANGE}
   GROUP BY 1
   ORDER BY 1 DESC
   LIMIT $4::int
) AS recent
ORDER BY month`,
  },

  top_products: {
    title: "Products that brought in the most revenue",
    sql: `
SELECT p.name AS product, c.name AS category,
       sum(i.quantity)::int AS units_sold,
       ${REVENUE} AS revenue
  ${FROM_LINES}
  JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  ${IN_RANGE}
 GROUP BY p.product_id, p.name, c.name
 ORDER BY revenue DESC, product
 LIMIT $4::int`,
  },

  best_customers: {
    title: "Customers who spent the most",
    sql: `
SELECT cu.name AS customer, cu.city,
       count(DISTINCT o.order_id)::int AS orders,
       ${REVENUE} AS revenue
  ${FROM_LINES}
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  ${IN_RANGE}
 GROUP BY cu.customer_id, cu.name, cu.city
 ORDER BY revenue DESC, customer
 LIMIT $4::int`,
  },

  revenue_by_category: {
    title: "Revenue per product category",
    sql: `
SELECT c.name AS category,
       sum(i.quantity)::int AS units_sold,
       ${REVENUE} AS revenue
  ${FROM_LINES}
  JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  ${IN_RANGE}
 GROUP BY c.category_id, c.name
 ORDER BY revenue DESC, category
 LIMIT $4::int`,
  },

  revenue_by_city: {
    title: "Revenue per customer city",
    sql: `
SELECT cu.city,
       count(DISTINCT cu.customer_id)::int AS customers,
       ${REVENUE} AS revenue
  ${FROM_LINES}
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  ${IN_RANGE}
 GROUP BY cu.city
 ORDER BY revenue DESC, city
 LIMIT $4::int`,
  },

  average_order_value: {
    title: "Number of orders, total revenue and average order value",
    sql: `
SELECT count(*)::int AS orders,
       coalesce(round(sum(total), 2), 0)::float8 AS revenue,
       coalesce(round(avg(total), 2), 0)::float8 AS average_order_value
  FROM (
    SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
    ${FROM_LINES}
  ${IN_RANGE}
     GROUP BY o.order_id
  ) AS per_order
 LIMIT $4::int`,
  },

  repeat_customers: {
    title: "Customers who ordered more than once",
    sql: `
SELECT cu.name AS customer,
       count(DISTINCT o.order_id)::int AS orders,
       min(o.order_date)::text AS first_order,
       max(o.order_date)::text AS last_order
  ${FROM_LINES}
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  ${IN_RANGE}
 GROUP BY cu.customer_id, cu.name
HAVING count(DISTINCT o.order_id) > 1
 ORDER BY orders DESC, customer
 LIMIT $4::int`,
  },

  slow_movers: {
    title: "Products that sold the fewest units (including none)",
    // LEFT JOIN keeps products with no sales in the range, with 0 units.
    sql: `
SELECT p.name AS product, c.name AS category,
       coalesce(sum(sold.quantity), 0)::int AS units_sold
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  LEFT JOIN (
    SELECT i.org_id, i.product_id, i.quantity
    ${FROM_LINES}
  ${IN_RANGE}
  ) AS sold ON sold.org_id = p.org_id AND sold.product_id = p.product_id
 WHERE p.org_id = $1
 GROUP BY p.product_id, p.name, c.name
 ORDER BY units_sold, product
 LIMIT $4::int`,
  },

  sold_vs_list_price: {
    title: "Today's list price next to the prices customers actually paid",
    // This is why order_items keeps unit_price (the copy on purpose).
    sql: `
SELECT p.name AS product,
       p.list_price::float8 AS list_price_today,
       round(sum(i.quantity * i.unit_price) / sum(i.quantity), 2)::float8 AS average_price_paid,
       min(i.unit_price)::float8 AS lowest_price_paid,
       max(i.unit_price)::float8 AS highest_price_paid
  ${FROM_LINES}
  JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
  ${IN_RANGE}
 GROUP BY p.product_id, p.name, p.list_price
 ORDER BY (p.list_price - sum(i.quantity * i.unit_price) / sum(i.quantity)) DESC, product
 LIMIT $4::int`,
  },

  recent_orders: {
    title: "The most recent orders",
    sql: `
SELECT o.order_no, o.order_date::text AS order_date, cu.name AS customer,
       count(*)::int AS lines,
       ${REVENUE} AS total
  ${FROM_LINES}
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  ${IN_RANGE}
 GROUP BY o.order_id, o.order_no, o.order_date, cu.name
 ORDER BY o.order_date DESC, o.order_no DESC
 LIMIT $4::int`,
  },
};

export type Answer = { question: QuestionName; title: string; from: string; to: string; rows: Row[] };

/** Runs one named question for one company. `orgId` must come from the verified identity. */
export async function answerQuestion(
  query: Query,
  orgId: string,
  question: QuestionName,
  options: { from?: string; to?: string; limit: number },
): Promise<Answer> {
  // No dates means "all time". These limits are far outside any real sale.
  const from = options.from ?? "1900-01-01";
  const to = options.to ?? "9999-12-31";
  const { title, sql } = QUESTIONS[question];
  const rows = await query(sql, [orgId, from, to, options.limit]);
  return { question, title, from, to, rows };
}
