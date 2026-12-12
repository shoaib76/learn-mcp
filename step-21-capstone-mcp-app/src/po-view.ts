/**
 * A purchase order as the tools return it and the purchase-order card draws it. This file imports
 * only Zod, so the widget can borrow its types (import type) without any server code.
 *
 * It holds names, never user ids: who made, approved and received the order.
 */
import { z } from "zod";

export const poLineShape = z.object({
  line_no: z.number(),
  sku: z.string(),
  product: z.string(),
  unit: z.string(),
  quantity: z.number(),
  unit_cost: z.number(),
  line_total: z.number(),
  received_quantity: z.number().nullable(),
});

export const poViewShape = z.object({
  po_no: z.string(),
  supplier: z.string(),
  supplier_email: z.string(),
  status: z.enum(["awaiting_approval", "approved", "sent", "received", "rejected", "cancelled", "expired"]),
  note: z.string(),
  total: z.number(),
  currency: z.string(),
  created_at: z.string(),
  made_by: z.string(),
  decided_by: z.string().nullable(),
  decided_at: z.string().nullable(),
  sent_at: z.string().nullable(),
  expected_by: z.string().nullable(),
  received_at: z.string().nullable(),
  received_by: z.string().nullable(),
  reason: z.string().nullable(),
  reminders: z.number(),
  last_reminder_at: z.string().nullable(),
  overdue: z.boolean(),
  lines: z.array(poLineShape),
  next_step: z.string().describe("What happens next, in words"),
  supplier_message: z.string().nullable().describe("Once approved: the order text to send to the supplier"),
  can_approve: z.boolean().describe("The caller is a manager and the order waits for approval"),
  can_confirm_delivery: z.boolean().describe("The order was sent, so its delivery can be booked"),
});
export type PoView = z.infer<typeof poViewShape>;

/** What create_purchase_orders returns (the reorder form shows it). */
export const createdShape = z.object({
  orders: z.array(z.object({ po_no: z.string(), supplier: z.string(), status: z.string(), total: z.number(), is_new: z.boolean() })),
  currency: z.string(),
});
export type CreatedOrders = z.infer<typeof createdShape>;
