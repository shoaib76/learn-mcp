/**
 * The inventory tools. The data is in inventory.ts.
 *
 *   list_products      anyone    the stock table (a screen): on hand, reorder point, low or out
 *   get_product        anyone    one product: its supplier, recent movements, orders on the way
 *   update_stock       staff     record a sale, a write-off or a count
 *   list_suppliers     anyone    suppliers, lead times and terms
 *   open_reorder_form  anyone    the reorder form (a screen): what needs reordering, ready to order
 *   add_supplier       managers
 *   add_product        managers
 *   update_product     managers  cost, reorder rule, supplier, name
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readSettings } from "./company";
import { markdownTable, money } from "./format";
import {
  addProduct,
  addSupplier,
  getProduct,
  listProducts,
  listSuppliers,
  recordStockChange,
  reorderSuggestions,
  STOCK_CHANGES,
  STOCK_FILTERS,
  updateProduct,
  type ProductRow,
} from "./inventory";
import { productPageShape, productShape, reorderFormShape, type ReorderForm } from "./inventory-view";
import { productInput } from "./po-tools";
import { databaseError, errorResult } from "./results";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { showsWidget } from "./widgets";
import { writeLimit } from "./write-limit";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const PAGE = 25;

const skuInput = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,39}$/, "A SKU is letters, digits and dashes, for example RICE-5.")
  .describe('The product\'s code, for example "RICE-5": letters, digits and dashes.');
const supplierInput = z.string().trim().min(1).max(120).describe("The supplier's exact name, as list_suppliers shows it.");

function productLine(p: ProductRow, currency: string): Record<string, string | number> {
  return {
    sku: p.sku,
    product: p.name,
    on_hand: p.on_hand,
    reorder_point: p.reorder_point,
    status: p.status + (p.on_order ? ` (${p.on_order} on order)` : ""),
    supplier: p.supplier,
    value: money(p.stock_value, currency),
  };
}

export function registerInventoryTools(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  // ---- list_products ----
  server.registerTool(
    "list_products",
    {
      title: "Show the stock table",
      description:
        "Shows the company's products as a STOCK TABLE on screen: units on hand, reorder point, low or out of stock, units already on order, supplier and stock value. " +
        'Use it for "what do we have", "what is low", "what is out of stock" or one supplier\'s products. show: all (default), low (low or out), out, or needs_reorder (low even counting what is on order). ' +
        "search matches the name or SKU. 25 per page: pass next_offset as offset for more. To order what is low, use open_reorder_form instead.",
      inputSchema: z.object({
        show: z.enum(STOCK_FILTERS).default("all").describe("all, low, out or needs_reorder"),
        search: z.string().trim().max(60).optional().describe("Part of a product name or SKU, for example rice"),
        supplier: z.string().trim().max(120).optional().describe("Part of a supplier's name"),
        offset: z.int().min(0).max(10_000).default(0).describe("Skip this many, for the next page (from next_offset)"),
      }),
      outputSchema: productPageShape,
      annotations: READ_ONLY,
      _meta: showsWidget("stock-table"),
    },
    async ({ show, search, supplier, offset }) => {
      try {
        const [page, settings] = await data.run(
          async (query) =>
            [
              await listProducts(query, tenant.orgId, { show, offset, limit: PAGE, ...(search ? { search } : {}), ...(supplier ? { supplier } : {}) }),
              await readSettings(query, tenant.orgId),
            ] as const,
          { readOnly: true },
        );
        const { counts } = page;
        const head = `${counts.products} product(s): ${counts.low} low, ${counts.out} out of stock, ${counts.needs_reorder} need reordering.`;
        const body = page.products.length === 0 ? "No products match." : markdownTable(page.products.map((p) => productLine(p, settings.currency)), PAGE);
        const more = page.next_offset === null ? "" : `\n\n${page.total - page.next_offset} more: call again with offset ${page.next_offset}.`;
        return { content: [{ type: "text", text: `${head}\n\n${body}${more}` }], structuredContent: { ...page, currency: settings.currency } };
      } catch (error) {
        return databaseError("list_products", tenant, error);
      }
    },
  );

  // ---- get_product ----
  server.registerTool(
    "get_product",
    {
      title: "Show one product",
      description:
        "Shows one product: stock on hand, reorder rule, supplier and lead time, units sold in the last 30 days, its last 10 stock movements, and purchase orders still on the way. " +
        "Use it when the user asks about one product in detail.",
      inputSchema: z.object({ product: productInput }),
      outputSchema: productShape.extend({
        supplier_email: z.string(),
        lead_time_days: z.number(),
        sold_last_30_days: z.number(),
        recent_movements: z.array(z.object({ at: z.string(), kind: z.string(), quantity: z.number(), note: z.string(), po_no: z.string().nullable() })),
        open_orders: z.array(z.object({ po_no: z.string(), status: z.string(), quantity: z.number() })),
        currency: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ product }) => {
      try {
        const [detail, settings] = await data.run(async (query) => [await getProduct(query, tenant.orgId, product), await readSettings(query, tenant.orgId)] as const, { readOnly: true });
        const text = [
          `${detail.name} (${detail.sku}): ${detail.on_hand} ${detail.unit}(s) on hand, ${detail.status.toUpperCase()}. Reorder at ${detail.reorder_point}, order ${detail.reorder_qty} at a time.`,
          `Supplier ${detail.supplier} (${detail.lead_time_days} days' lead time). Cost ${money(detail.unit_cost, settings.currency)}; stock value ${money(detail.stock_value, settings.currency)}. Sold in the last 30 days: ${detail.sold_last_30_days}.`,
          detail.open_orders.length ? `On the way: ${detail.open_orders.map((o) => `${o.quantity} on ${o.po_no} (${o.status.replace("_", " ")})`).join(", ")}.` : "Nothing on order.",
          `Recent movements:\n${markdownTable(detail.recent_movements.map((m) => ({ date: m.at.slice(0, 10), kind: m.kind, quantity: m.quantity, note: m.note })))}`,
        ].join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: { ...detail, currency: settings.currency } };
      } catch (error) {
        return databaseError("get_product", tenant, error);
      }
    },
  );

  // ---- update_stock ----
  server.registerTool(
    "update_stock",
    {
      title: "Record a stock change",
      description:
        "Records one change to a product's stock: sold (units went out to a customer), written_off (damaged, expired or lost) or counted (the user counted the shelf: quantity is the COUNT, and the difference is recorded). " +
        "Sales and write-offs cannot take stock below zero. Deliveries are NOT booked here: use confirm_delivery for a purchase order. " +
        "Each call records a new change, so do not repeat a call that worked.",
      inputSchema: z.object({
        product: productInput,
        change: z.enum(STOCK_CHANGES).describe("sold, written_off or counted"),
        quantity: z.int().min(0).max(100_000).describe("Units sold or written off (at least 1), or the number counted on the shelf"),
        note: z.string().trim().max(200).optional().describe("Why, if the user said (for example: water damage)"),
      }),
      outputSchema: z.object({ sku: z.string(), name: z.string(), change: z.enum(STOCK_CHANGES), before: z.number(), after: z.number(), status: z.enum(["ok", "low", "out"]), recorded: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ product, change, quantity, note }) => {
      const limited = await writeLimit("update_stock", tenant);
      if (limited) return limited;
      if (change !== "counted" && quantity === 0) return errorResult("A sale or write-off needs a quantity of at least 1. Nothing was recorded.");
      try {
        const result = await data.run((query) => recordStockChange(query, tenant, { product, change, quantity, ...(note ? { note } : {}) }));
        const what = !result.recorded ? `The count matches: ${result.after} on hand, so nothing changed.` : `Recorded. ${result.name} (${result.sku}): ${result.before} -> ${result.after} on hand.`;
        const warn = result.status === "ok" ? "" : ` It is now ${result.status === "out" ? "OUT OF STOCK" : "LOW"}: the reorder form (open_reorder_form) can order more.`;
        return { content: [{ type: "text", text: what + warn }], structuredContent: result };
      } catch (error) {
        return databaseError("update_stock", tenant, error);
      }
    },
  );

  // ---- list_suppliers ----
  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description: "Lists the company's suppliers: email, lead time in days, payment and delivery terms, how many products each supplies and how many orders to them are open.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        suppliers: z.array(z.object({ name: z.string(), email: z.string(), lead_time_days: z.number(), terms: z.string(), products: z.number(), open_orders: z.number() })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const suppliers = await data.run((query) => listSuppliers(query, tenant.orgId), { readOnly: true });
        const text = suppliers.length === 0 ? "No suppliers yet. A manager can add one with add_supplier." : `${suppliers.length} supplier(s):\n\n${markdownTable(suppliers, 50)}`;
        return { content: [{ type: "text", text }], structuredContent: { suppliers } };
      } catch (error) {
        return databaseError("list_suppliers", tenant, error);
      }
    },
  );

  // ---- open_reorder_form ----
  server.registerTool(
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Shows the REORDER FORM on screen: every product that needs reordering (low or out, counting what is already on order), grouped by supplier, with a suggested quantity the user can change. " +
        "Pressing its button creates the purchase orders, one per supplier. Use it when the user wants to restock, reorder or see what to buy. " +
        "In an app without screens, show the suggestions and use create_purchase_orders when the user agrees.",
      inputSchema: z.object({}),
      outputSchema: reorderFormShape,
      annotations: READ_ONLY,
      _meta: showsWidget("reorder-form"),
    },
    async () => {
      try {
        const [suggestions, settings] = await data.run(async (query) => [await reorderSuggestions(query, tenant.orgId), await readSettings(query, tenant.orgId)] as const, { readOnly: true });
        const form: ReorderForm = { form_id: crypto.randomUUID(), currency: settings.currency, suggestions };
        const text =
          suggestions.length === 0
            ? "Nothing needs reordering: every product is above its reorder point, counting what is on order."
            : `${suggestions.length} product(s) need reordering. Suggested orders (${settings.currency}):\n\n${markdownTable(
                suggestions.map((s) => ({ supplier: s.supplier, sku: s.sku, product: s.name, on_hand: s.on_hand, on_order: s.on_order, order: s.suggested, cost: money(s.suggested * s.unit_cost, settings.currency) })),
                50,
              )}\n\nNothing is ordered until the user presses the form's button (or agrees, in an app without screens).`;
        return { content: [{ type: "text", text }], structuredContent: form };
      } catch (error) {
        return databaseError("open_reorder_form", tenant, error);
      }
    },
  );

  // ---- add_supplier (managers) ----
  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier",
      description: "Adds a supplier the company buys from. Only managers (company admins) may use it; for staff it returns a permission error.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(120).describe("The supplier's name"),
        email: z.email().max(254).describe("Where purchase orders go"),
        lead_time_days: z.int().min(0).max(120).default(7).describe("Days from order to delivery, as the supplier promises. Defaults to 7."),
        terms: z.string().trim().max(500).default("").describe("Payment and delivery terms, if the user gave them"),
      }),
      outputSchema: z.object({ name: z.string(), email: z.string(), lead_time_days: z.number(), terms: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const limited = await writeLimit("add_supplier", tenant);
      if (limited) return limited;
      try {
        const supplier = await data.run((query) => addSupplier(query, tenant.orgId, input));
        return { content: [{ type: "text", text: `Added the supplier ${supplier.name} (${supplier.email}, ${supplier.lead_time_days} days' lead time).` }], structuredContent: supplier };
      } catch (error) {
        return databaseError("add_supplier", tenant, error);
      }
    },
  );

  // ---- add_product (managers) ----
  server.registerTool(
    "add_product",
    {
      title: "Add a product",
      description:
        "Adds a product the company stocks, with its supplier, cost and reorder rule (reorder at reorder_point units, order reorder_qty at a time), and the stock on hand now. " +
        "Only managers (company admins) may use it; for staff it returns a permission error. Ask for anything the user did not give.",
      inputSchema: z.object({
        sku: skuInput,
        name: z.string().trim().min(1).max(120).describe("The product's name, for example Basmati Rice 5kg"),
        unit: z.string().trim().min(1).max(20).default("unit").describe("What one unit is: bag, pack, bottle..."),
        supplier: supplierInput,
        unit_cost: z.number().min(0).max(1_000_000).describe("What one unit costs from the supplier"),
        reorder_point: z.int().min(0).max(1_000_000).describe("At or below this many on hand, it is low"),
        reorder_qty: z.int().min(1).max(100_000).describe("How many to order at a time"),
        opening_stock: z.int().min(0).max(1_000_000).default(0).describe("Units on the shelf now"),
      }),
      outputSchema: productShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const limited = await writeLimit("add_product", tenant);
      if (limited) return limited;
      try {
        const product = await data.run((query) => addProduct(query, tenant, input));
        return { content: [{ type: "text", text: `Added ${product.name} (${product.sku}) from ${product.supplier}, ${product.on_hand} on hand.` }], structuredContent: product };
      } catch (error) {
        return databaseError("add_product", tenant, error);
      }
    },
  );

  // ---- update_product (managers) ----
  server.registerTool(
    "update_product",
    {
      title: "Change a product",
      description:
        "Changes a product's name, unit, supplier, cost or reorder rule. Fields left out stay as they are. Orders already made keep their old cost. " +
        "Stock is never changed here: use update_stock. Only managers (company admins) may use it; tell the user the old and new values first.",
      inputSchema: z.object({
        product: productInput,
        name: z.string().trim().min(1).max(120).optional(),
        unit: z.string().trim().min(1).max(20).optional(),
        supplier: supplierInput.optional(),
        unit_cost: z.number().min(0).max(1_000_000).optional(),
        reorder_point: z.int().min(0).max(1_000_000).optional(),
        reorder_qty: z.int().min(1).max(100_000).optional(),
      }),
      outputSchema: z.object({ before: productShape, after: productShape }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ product, ...change }) => {
      const limited = await writeLimit("update_product", tenant);
      if (limited) return limited;
      const fields = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
      if (Object.keys(fields).length === 0) return errorResult("Say what to change: name, unit, supplier, unit_cost, reorder_point or reorder_qty. Nothing was changed.");
      try {
        const result = await data.run((query) => updateProduct(query, tenant.orgId, product, fields));
        const changed = Object.keys(fields).map((k) => `${k}: ${String(result.before[k as keyof ProductRow])} -> ${String(result.after[k as keyof ProductRow])}`);
        return { content: [{ type: "text", text: `Saved ${result.after.name} (${result.after.sku}). ${changed.join("; ")}.` }], structuredContent: result };
      } catch (error) {
        return databaseError("update_product", tenant, error);
      }
    },
  );
}
