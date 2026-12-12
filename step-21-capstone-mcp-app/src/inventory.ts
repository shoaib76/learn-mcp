/**
 * The inventory data: products, suppliers and the stock ledger (migration 0002).
 *
 * Every function takes the company as `orgId` from the tenant context and filters on it
 * (org_id = $1), and runs inside databaseFor(tenant).run(), where row-level security ALSO holds
 * the transaction to that company. Two guards: if one query forgets its filter, RLS still hides
 * every other company's rows.
 *
 * Stock on hand is never stored: it is the sum of the product's movements (STOCK below).
 */
import type { Query } from "./db";
import { cents } from "./format";
import { UserFacingError } from "./results";
import type { TenantContext } from "./tenant";

export type StockStatus = "ok" | "low" | "out";

import { STOCK_FILTERS } from "./inventory-view";

export { STOCK_FILTERS };
export type StockFilter = (typeof STOCK_FILTERS)[number];

/** The statuses of a purchase order that is still on its way, so its units are "on order". */
export const OPEN_PO = ["awaiting_approval", "approved", "sent"] as const;

/**
 * On hand and on order per product, for one company. $1 is always the company.
 * A product with no movements has 0 on hand.
 */
const STOCK = `
  products p
  JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
  LEFT JOIN (SELECT product_id, sum(quantity)::int AS on_hand FROM stock_movements WHERE org_id = $1 GROUP BY product_id) m
         ON m.product_id = p.product_id
  LEFT JOIN (SELECT l.product_id, sum(l.quantity)::int AS on_order
               FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
              WHERE l.org_id = $1 AND o.status IN ('awaiting_approval', 'approved', 'sent')
              GROUP BY l.product_id) oo
         ON oo.product_id = p.product_id`;

const PRODUCT_COLUMNS = `
  p.product_id, p.sku, p.name, p.unit, s.name AS supplier, p.unit_cost::float8 AS unit_cost,
  p.reorder_point, p.reorder_qty, coalesce(m.on_hand, 0) AS on_hand, coalesce(oo.on_order, 0) AS on_order`;

export type ProductRow = {
  sku: string;
  name: string;
  unit: string;
  supplier: string;
  on_hand: number;
  on_order: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  status: StockStatus;
  /** Low or out, and what is already on order does not lift it above the reorder point. */
  needs_reorder: boolean;
};

export function statusOf(onHand: number, reorderPoint: number): StockStatus {
  return onHand <= 0 ? "out" : onHand <= reorderPoint ? "low" : "ok";
}

function toProduct(row: Record<string, unknown>): ProductRow & { product_id: number } {
  const onHand = Number(row.on_hand);
  const onOrder = Number(row.on_order);
  const reorderPoint = Number(row.reorder_point);
  const unitCost = Number(row.unit_cost);
  return {
    product_id: Number(row.product_id),
    sku: String(row.sku),
    name: String(row.name),
    unit: String(row.unit),
    supplier: String(row.supplier),
    on_hand: onHand,
    on_order: onOrder,
    reorder_point: reorderPoint,
    reorder_qty: Number(row.reorder_qty),
    unit_cost: unitCost,
    stock_value: cents(Math.max(0, onHand) * unitCost),
    status: statusOf(onHand, reorderPoint),
    needs_reorder: onHand + onOrder <= reorderPoint,
  };
}

const publicProduct = ({ product_id: _id, ...rest }: ProductRow & { product_id: number }): ProductRow => rest;

// ---------------------------------------------------------------------------
// Finding products by SKU or name
// ---------------------------------------------------------------------------

/** One product the user named: by SKU (RICE-5) or by its exact name, either case. */
export async function findProduct(query: Query, orgId: string, named: string): Promise<ProductRow & { product_id: number }> {
  const found = await findProducts(query, orgId, [named]);
  return found.get(named)!;
}

/**
 * Many products at once. Every name must match exactly one product of the company, or a
 * UserFacingError lists the ones that do not (so the user can fix them all at once).
 */
export async function findProducts(query: Query, orgId: string, names: string[]): Promise<Map<string, ProductRow & { product_id: number }>> {
  const wanted = [...new Set(names.map((n) => n.trim()))];
  const rows = await query(
    `SELECT ${PRODUCT_COLUMNS} FROM ${STOCK}
      WHERE p.org_id = $1 AND (upper(p.sku) = ANY ($2::text[]) OR lower(p.name) = ANY ($3::text[]))`,
    [orgId, wanted.map((n) => n.toUpperCase()), wanted.map((n) => n.toLowerCase())],
  );
  const products = rows.map(toProduct);
  const result = new Map<string, ProductRow & { product_id: number }>();
  const missing: string[] = [];
  for (const name of names) {
    const key = name.trim();
    const match = products.find((p) => p.sku === key.toUpperCase()) ?? products.find((p) => p.name.toLowerCase() === key.toLowerCase());
    if (match) result.set(name, match);
    else missing.push(name);
  }
  if (missing.length > 0) {
    throw new UserFacingError(
      `No product with the SKU or name ${missing.map((m) => `"${m}"`).join(", ")} in your company. Use list_products to find the right SKU.`,
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// list_products and get_product
// ---------------------------------------------------------------------------

export type ProductPage = {
  products: ProductRow[];
  total: number;
  next_offset: number | null;
  counts: { products: number; low: number; out: number; needs_reorder: number };
  filters: { search?: string; supplier?: string; show: StockFilter };
};

export async function listProducts(
  query: Query,
  orgId: string,
  filters: { search?: string; supplier?: string; show: StockFilter; offset: number; limit: number },
): Promise<ProductPage> {
  const rows = (
    await query(
      `SELECT ${PRODUCT_COLUMNS} FROM ${STOCK}
        WHERE p.org_id = $1
          AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
          AND ($3::text IS NULL OR s.name ILIKE '%' || $3 || '%')
        ORDER BY p.name`,
      [orgId, escapeLike(filters.search), escapeLike(filters.supplier)],
    )
  ).map(toProduct);
  const counts = {
    products: rows.length,
    low: rows.filter((r) => r.status === "low").length,
    out: rows.filter((r) => r.status === "out").length,
    needs_reorder: rows.filter((r) => r.needs_reorder).length,
  };
  const shown = rows.filter((r) =>
    filters.show === "all" ? true : filters.show === "low" ? r.status !== "ok" : filters.show === "out" ? r.status === "out" : r.needs_reorder,
  );
  // Worst first when filtering for problems, so the most urgent rows are on the first page.
  if (filters.show !== "all") shown.sort((a, b) => a.on_hand - a.reorder_point - (b.on_hand - b.reorder_point) || a.name.localeCompare(b.name));
  const page = shown.slice(filters.offset, filters.offset + filters.limit);
  const end = filters.offset + page.length;
  return {
    products: page.map(publicProduct),
    total: shown.length,
    next_offset: end < shown.length ? end : null,
    counts,
    filters: { show: filters.show, ...(filters.search ? { search: filters.search } : {}), ...(filters.supplier ? { supplier: filters.supplier } : {}) },
  };
}

/** Text the user typed, made safe for ILIKE: % and _ match themselves, not "anything". */
function escapeLike(text: string | undefined): string | null {
  return text ? text.replace(/[\\%_]/g, (c) => `\\${c}`) : null;
}

export type Movement = { at: string; kind: string; quantity: number; note: string; po_no: string | null };

export type ProductDetail = ProductRow & {
  supplier_email: string;
  lead_time_days: number;
  sold_last_30_days: number;
  recent_movements: Movement[];
  open_orders: { po_no: string; status: string; quantity: number }[];
};

export async function getProduct(query: Query, orgId: string, named: string): Promise<ProductDetail> {
  const product = await findProduct(query, orgId, named);
  const [supplier] = await query(
    "SELECT s.email, s.lead_time_days FROM products p JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id WHERE p.org_id = $1 AND p.product_id = $2",
    [orgId, product.product_id],
  );
  const moves = await query(
    `SELECT created_at, kind, quantity, note, po_id FROM stock_movements
      WHERE org_id = $1 AND product_id = $2 ORDER BY created_at DESC, movement_id DESC LIMIT 10`,
    [orgId, product.product_id],
  );
  const [sold] = await query(
    "SELECT coalesce(-sum(quantity), 0)::int AS units FROM stock_movements WHERE org_id = $1 AND product_id = $2 AND kind = 'sold' AND created_at > now() - interval '30 days'",
    [orgId, product.product_id],
  );
  const open = await query(
    `SELECT o.po_id, o.status, l.quantity FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
      WHERE l.org_id = $1 AND l.product_id = $2 AND o.status IN ('awaiting_approval', 'approved', 'sent') ORDER BY o.po_id`,
    [orgId, product.product_id],
  );
  return {
    ...publicProduct(product),
    supplier_email: String(supplier?.email ?? ""),
    lead_time_days: Number(supplier?.lead_time_days ?? 0),
    sold_last_30_days: Number(sold?.units ?? 0),
    recent_movements: moves.map((m) => ({
      at: new Date(String(m.created_at)).toISOString(),
      kind: String(m.kind),
      quantity: Number(m.quantity),
      note: String(m.note),
      po_no: m.po_id == null ? null : `PO-${Number(m.po_id)}`,
    })),
    open_orders: open.map((o) => ({ po_no: `PO-${Number(o.po_id)}`, status: String(o.status), quantity: Number(o.quantity) })),
  };
}

// ---------------------------------------------------------------------------
// update_stock: a sale, a write-off or a count
// ---------------------------------------------------------------------------

export const STOCK_CHANGES = ["sold", "written_off", "counted"] as const;
export type StockChange = (typeof STOCK_CHANGES)[number];

export type StockUpdate = { sku: string; name: string; change: StockChange; before: number; after: number; status: StockStatus; recorded: boolean };

/**
 * Records one change to a product's stock. The product's row is locked first (FOR UPDATE), so two
 * sales at the same moment cannot both see 5 on hand and both sell 5: the second waits, then sees 0.
 * - sold, written_off: `quantity` units go out. Refused if fewer are on hand.
 * - counted: `quantity` is what was COUNTED on the shelf; the difference is recorded.
 */
export async function recordStockChange(
  query: Query,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: { product: string; change: StockChange; quantity: number; note?: string },
): Promise<StockUpdate> {
  const product = await findProduct(query, tenant.orgId, input.product);
  await query("SELECT 1 FROM products WHERE org_id = $1 AND product_id = $2 FOR UPDATE", [tenant.orgId, product.product_id]);
  const [row] = await query("SELECT coalesce(sum(quantity), 0)::int AS on_hand FROM stock_movements WHERE org_id = $1 AND product_id = $2", [
    tenant.orgId,
    product.product_id,
  ]);
  const before = Number(row?.on_hand ?? 0);
  let delta: number;
  if (input.change === "counted") {
    delta = input.quantity - before;
  } else {
    if (input.quantity > before) {
      throw new UserFacingError(
        `Only ${before} ${product.unit}(s) of ${product.name} (${product.sku}) are on hand, so ${input.quantity} cannot be ${input.change === "sold" ? "sold" : "written off"}. ` +
          "Nothing was recorded. If the shelf really has more, record a count first (change: counted).",
      );
    }
    delta = -input.quantity;
  }
  const after = before + delta;
  if (delta !== 0) {
    await query("INSERT INTO stock_movements (org_id, product_id, kind, quantity, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)", [
      tenant.orgId,
      product.product_id,
      input.change,
      delta,
      (input.note ?? (input.change === "counted" ? `Counted ${input.quantity}` : "")).slice(0, 300),
      tenant.userId,
    ]);
  }
  return { sku: product.sku, name: product.name, change: input.change, before, after, status: statusOf(after, product.reorder_point), recorded: delta !== 0 };
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

export type SupplierRow = { name: string; email: string; lead_time_days: number; terms: string; products: number; open_orders: number };

export async function listSuppliers(query: Query, orgId: string): Promise<SupplierRow[]> {
  const rows = await query(
    `SELECT s.name, s.email, s.lead_time_days, s.terms,
            (SELECT count(*) FROM products p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id)::int AS products,
            (SELECT count(*) FROM purchase_orders o WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id
               AND o.status IN ('awaiting_approval', 'approved', 'sent'))::int AS open_orders
       FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name LIMIT 200`,
    [orgId],
  );
  return rows.map((r) => ({
    name: String(r.name),
    email: String(r.email),
    lead_time_days: Number(r.lead_time_days),
    terms: String(r.terms),
    products: Number(r.products),
    open_orders: Number(r.open_orders),
  }));
}

/** A supplier by its exact name (either case), or a clear error. */
export async function findSupplier(query: Query, orgId: string, name: string): Promise<{ supplier_id: number; name: string }> {
  const [row] = await query("SELECT supplier_id, name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name.trim()]);
  if (!row) throw new UserFacingError(`No supplier called "${name}" in your company. Use list_suppliers to see their names, or add_supplier to add one.`);
  return { supplier_id: Number(row.supplier_id), name: String(row.name) };
}

/** The next id in one company's table, under a lock, so two adds at once cannot take the same id. */
async function nextId(query: Query, orgId: string, table: "suppliers" | "products", column: "supplier_id" | "product_id"): Promise<number> {
  await query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${table}:${orgId}`]);
  const [row] = await query(`SELECT coalesce(max(${column}), 0) + 1 AS id FROM ${table} WHERE org_id = $1`, [orgId]);
  return Number(row?.id ?? 1);
}

export type NewSupplier = { name: string; email: string; lead_time_days: number; terms: string };

export async function addSupplier(query: Query, orgId: string, input: NewSupplier): Promise<NewSupplier> {
  const [same] = await query("SELECT 1 FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, input.name.trim()]);
  if (same) throw new UserFacingError(`There is already a supplier called "${input.name}". Nothing was added.`);
  const id = await nextId(query, orgId, "suppliers", "supplier_id");
  await query("INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5, $6)", [
    orgId,
    id,
    input.name.trim(),
    input.email.trim().toLowerCase(),
    input.lead_time_days,
    input.terms.trim(),
  ]);
  return { ...input, name: input.name.trim(), email: input.email.trim().toLowerCase(), terms: input.terms.trim() };
}

// ---------------------------------------------------------------------------
// Adding and changing products (managers)
// ---------------------------------------------------------------------------

export type NewProduct = {
  sku: string;
  name: string;
  unit: string;
  supplier: string;
  unit_cost: number;
  reorder_point: number;
  reorder_qty: number;
  opening_stock: number;
};

export async function addProduct(query: Query, tenant: Pick<TenantContext, "orgId" | "userId">, input: NewProduct): Promise<ProductRow> {
  const supplier = await findSupplier(query, tenant.orgId, input.supplier);
  const [same] = await query("SELECT sku, name FROM products WHERE org_id = $1 AND (sku = $2 OR lower(name) = lower($3))", [tenant.orgId, input.sku, input.name.trim()]);
  if (same) throw new UserFacingError(`There is already a product ${String(same.sku)} called "${String(same.name)}". Use update_product to change it. Nothing was added.`);
  const id = await nextId(query, tenant.orgId, "products", "product_id");
  await query(
    "INSERT INTO products (org_id, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    [tenant.orgId, id, input.sku, input.name.trim(), input.unit.trim(), supplier.supplier_id, input.unit_cost, input.reorder_point, input.reorder_qty],
  );
  if (input.opening_stock > 0) {
    await query("INSERT INTO stock_movements (org_id, product_id, kind, quantity, note, created_by) VALUES ($1, $2, 'opening', $3, 'Opening stock', $4)", [
      tenant.orgId,
      id,
      input.opening_stock,
      tenant.userId,
    ]);
  }
  return publicProduct(await findProduct(query, tenant.orgId, input.sku));
}

export type ProductChange = { name?: string; unit?: string; supplier?: string; unit_cost?: number; reorder_point?: number; reorder_qty?: number };

export async function updateProduct(query: Query, orgId: string, named: string, change: ProductChange): Promise<{ before: ProductRow; after: ProductRow }> {
  const product = await findProduct(query, orgId, named);
  const supplierId = change.supplier ? (await findSupplier(query, orgId, change.supplier)).supplier_id : undefined;
  if (change.name) {
    const [same] = await query("SELECT sku FROM products WHERE org_id = $1 AND lower(name) = lower($2) AND product_id <> $3", [orgId, change.name.trim(), product.product_id]);
    if (same) throw new UserFacingError(`Another product (${String(same.sku)}) is already called "${change.name}". Nothing was changed.`);
  }
  await query(
    `UPDATE products SET name = coalesce($3, name), unit = coalesce($4, unit), supplier_id = coalesce($5, supplier_id),
            unit_cost = coalesce($6, unit_cost), reorder_point = coalesce($7, reorder_point), reorder_qty = coalesce($8, reorder_qty)
      WHERE org_id = $1 AND product_id = $2`,
    [orgId, product.product_id, change.name?.trim() ?? null, change.unit?.trim() ?? null, supplierId ?? null, change.unit_cost ?? null, change.reorder_point ?? null, change.reorder_qty ?? null],
  );
  return { before: publicProduct(product), after: publicProduct(await findProduct(query, orgId, product.sku)) };
}

// ---------------------------------------------------------------------------
// Reorder suggestions (the reorder form)
// ---------------------------------------------------------------------------

export type Suggestion = { sku: string; name: string; unit: string; supplier: string; on_hand: number; on_order: number; reorder_point: number; suggested: number; unit_cost: number };

/**
 * Every product that needs reordering: what is on hand plus what is already on order is at or
 * below its reorder point. The suggestion is the product's reorder quantity, or more if even that
 * would leave it at or below the reorder point.
 */
export async function reorderSuggestions(query: Query, orgId: string): Promise<Suggestion[]> {
  const rows = (await query(`SELECT ${PRODUCT_COLUMNS} FROM ${STOCK} WHERE p.org_id = $1 ORDER BY s.name, p.name`, [orgId])).map(toProduct);
  return rows
    .filter((r) => r.needs_reorder)
    .map((r) => ({
      sku: r.sku,
      name: r.name,
      unit: r.unit,
      supplier: r.supplier,
      on_hand: r.on_hand,
      on_order: r.on_order,
      reorder_point: r.reorder_point,
      suggested: Math.max(r.reorder_qty, r.reorder_point - Math.max(0, r.on_hand) - r.on_order + 1),
      unit_cost: r.unit_cost,
    }));
}
