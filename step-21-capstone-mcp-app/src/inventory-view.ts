/**
 * The stock table's and the reorder form's data, as the tools return it. This file imports only
 * Zod, so the widgets can borrow its types (import type) without any server code.
 */
import { z } from "zod";

export const STOCK_FILTERS = ["all", "low", "out", "needs_reorder"] as const;

export const productShape = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  supplier: z.string(),
  on_hand: z.number(),
  on_order: z.number().describe("Units on purchase orders that are still open"),
  reorder_point: z.number(),
  reorder_qty: z.number(),
  unit_cost: z.number(),
  stock_value: z.number(),
  status: z.enum(["ok", "low", "out"]),
  needs_reorder: z.boolean().describe("Low or out, even counting what is on order"),
});

export const productPageShape = z.object({
  products: z.array(productShape),
  total: z.number(),
  next_offset: z.number().nullable(),
  counts: z.object({ products: z.number(), low: z.number(), out: z.number(), needs_reorder: z.number() }),
  filters: z.object({ search: z.string().optional(), supplier: z.string().optional(), show: z.enum(STOCK_FILTERS) }),
  currency: z.string(),
});

export const reorderFormShape = z.object({
  form_id: z.string().describe("Sent back with create_purchase_orders, so a retry never orders twice"),
  currency: z.string(),
  suggestions: z.array(
    z.object({ sku: z.string(), name: z.string(), unit: z.string(), supplier: z.string(), on_hand: z.number(), on_order: z.number(), reorder_point: z.number(), suggested: z.number(), unit_cost: z.number() }),
  ),
});
export type ReorderForm = z.infer<typeof reorderFormShape>;

