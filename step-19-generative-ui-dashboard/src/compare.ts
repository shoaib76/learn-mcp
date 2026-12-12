/**
 * The comparisons behind `compare_designs`: the same question asked of the old
 * flat spreadsheet (staging.flat_sales) and of the normalized tables, side by
 * side, with the differences written out as plain sentences.
 *
 * Fixed SQL again. $1 is always the caller's company, from their verified token.
 */
import type { Query, Row } from "./db";

export const COMPARISON_NAMES = ["customer_cities", "customer_names", "product_prices", "revenue_by_city"] as const;
export type ComparisonName = (typeof COMPARISON_NAMES)[number];

export type Comparison = {
  comparison: ComparisonName;
  title: string;
  flat: Row[];
  normalized: Row[];
  /** What went wrong in the flat design, one sentence each. Empty when the two agree. */
  anomalies: string[];
};

type Definition = {
  title: string;
  flatSql: string;
  normalizedSql: string;
  explain: (flat: Row[], normalized: Row[]) => string[];
};

// A flat row with one product per cell has plain numbers in quantity and unit_price.
const SINGLE_VALUE = `quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$'`;

const DEFINITIONS: Record<ComparisonName, Definition> = {
  customer_cities: {
    title: "Each customer's city",
    flatSql: `
SELECT customer_email AS email, customer_city AS city, count(*)::int AS rows
  FROM staging.flat_sales
 WHERE org_id = $1
 GROUP BY customer_email, customer_city
 ORDER BY email, rows DESC, city`,
    normalizedSql: `
SELECT email, name, city FROM customers WHERE org_id = $1 ORDER BY email`,
    explain: (flat, normalized) =>
      conflicts(flat, "email", "city").map(
        ({ key, values }) =>
          `Update anomaly: the flat table gives ${key} ${values.length} cities (${values.join(", ")}), because the city is copied onto every row and some copies were typed differently. ` +
          `The normalized customers table stores the city once: ${String(find(normalized, "email", key)?.city ?? "not found")}.`,
      ),
  },

  customer_names: {
    title: "Each customer's name",
    flatSql: `
SELECT customer_email AS email, customer_name AS name, count(*)::int AS rows
  FROM staging.flat_sales
 WHERE org_id = $1
 GROUP BY customer_email, customer_name
 ORDER BY email, rows DESC, name`,
    normalizedSql: `
SELECT email, name, city FROM customers WHERE org_id = $1 ORDER BY email`,
    explain: (flat, normalized) =>
      conflicts(flat, "email", "name").map(
        ({ key, values }) =>
          `Update anomaly: the flat table spells the customer with email ${key} in ${values.length} ways (${values.join(", ")}), so counting customers by name counts them more than once. ` +
          `The normalized customers table has one row per email, named ${String(find(normalized, "email", key)?.name ?? "not found")}.`,
      ),
  },

  product_prices: {
    title: "Each product's list price",
    flatSql: `
SELECT product_name AS product, list_price, count(*)::int AS rows,
       min(order_date)::text AS first_seen, max(order_date)::text AS last_seen
  FROM staging.flat_sales
 WHERE org_id = $1 AND ${SINGLE_VALUE}
 GROUP BY product_name, list_price
 ORDER BY product, first_seen`,
    normalizedSql: `
SELECT p.name AS product, p.list_price::float8 AS list_price_today,
       string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS prices_paid
  FROM products p
  LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
 WHERE p.org_id = $1
 GROUP BY p.product_id, p.name, p.list_price
 ORDER BY product`,
    explain: (flat, normalized) =>
      conflicts(flat, "product", "list_price").map(
        ({ key, values }) =>
          `${key} has ${values.length} list prices in the flat table (${values.join(", ")}). Here that is NOT a typing mistake: the price changed during the year. ` +
          `The flat table cannot tell a price change from a mistake. The normalized design keeps today's price once (products.list_price = ${String(find(normalized, "product", key)?.list_price_today ?? "?")}) ` +
          `and the price each customer actually paid on each order line (order_items.unit_price), the copy we keep on purpose.`,
      ),
  },

  revenue_by_city: {
    title: "Revenue per city",
    flatSql: `
SELECT customer_city AS city,
       coalesce(round(sum(CASE WHEN ${SINGLE_VALUE} THEN quantity::numeric * unit_price::numeric END), 2), 0)::float8 AS revenue,
       count(*) FILTER (WHERE NOT (${SINGLE_VALUE}))::int AS rows_not_counted
  FROM staging.flat_sales
 WHERE org_id = $1
 GROUP BY customer_city
 ORDER BY city`,
    normalizedSql: `
SELECT cu.city, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
 WHERE o.org_id = $1
 GROUP BY cu.city
 ORDER BY city`,
    explain: (flat, normalized) => {
      const notes: string[] = [];
      const skipped = flat.reduce((sum, r) => sum + Number(r.rows_not_counted ?? 0), 0);
      if (skipped > 0) {
        notes.push(
          `First normal form: ${skipped} flat row(s) hold several products in one cell (for example "2, 1" as a quantity), so SQL cannot add them up and their revenue is missing from the flat totals.`,
        );
      }
      const cities = new Set([...flat, ...normalized].map((r) => String(r.city)));
      for (const city of [...cities].sort()) {
        const a = Number(find(flat, "city", city)?.revenue ?? 0);
        const b = Number(find(normalized, "city", city)?.revenue ?? 0);
        if (Math.abs(a - b) >= 0.01) {
          notes.push(`${city}: the flat table says ${a.toFixed(2)}, the normalized tables say ${b.toFixed(2)} (a difference of ${(b - a).toFixed(2)}).`);
        }
      }
      return notes;
    },
  },
};

/** Runs one comparison for one company. `orgId` must come from the verified identity. */
export async function compareDesigns(query: Query, orgId: string, comparison: ComparisonName): Promise<Comparison> {
  const { title, flatSql, normalizedSql, explain } = DEFINITIONS[comparison];
  const [flat, normalized] = await Promise.all([query(flatSql, [orgId]), query(normalizedSql, [orgId])]);
  return { comparison, title, flat, normalized, anomalies: explain(flat, normalized) };
}

/** Finds the keys that have more than one value, for example an email with two cities. */
function conflicts(rows: Row[], keyColumn: string, valueColumn: string): { key: string; values: string[] }[] {
  const byKey = new Map<string, string[]>();
  for (const row of rows) {
    const key = String(row[keyColumn]);
    const label = `${String(row[valueColumn])}${row.rows != null ? ` on ${String(row.rows)} rows` : ""}`;
    byKey.set(key, [...(byKey.get(key) ?? []), label]);
  }
  return [...byKey].filter(([, values]) => values.length > 1).map(([key, values]) => ({ key, values }));
}

function find(rows: Row[], column: string, value: string): Row | undefined {
  return rows.find((r) => String(r[column]) === value);
}
