/**
 * The purchase-order tools. The data is in purchase-orders.ts, the waiting in po-workflow.ts.
 *
 *   list_purchase_orders     anyone        the company's orders, open ones first
 *   get_purchase_order       anyone        one order on the purchase-order card (a screen)
 *   create_purchase_orders   staff         orders for some products, one per supplier
 *   approve_purchase_order   managers      approve an order that waits (the Workflow then sends it)
 *   reject_purchase_order    managers      reject it, with a reason
 *   cancel_purchase_order    maker/manager stop an open order (the user types the PO number first)
 *   confirm_delivery         staff         book a delivery: the stock goes up
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { readSettings } from "./company";
import { confirmationInput, confirmerOf } from "./confirm";
import { markdownTable, money, poIdOf, poNo } from "./format";
import { companyName, namesOf } from "./members";
import { createdShape, poViewShape, type PoView } from "./po-view";
import { startRun, wakeRun } from "./po-runs";
import { APPROVAL_REMINDERS } from "./po-workflow";
import {
  approve,
  cancel,
  confirmDelivery,
  createPurchaseOrders,
  listPurchaseOrders,
  MAX_LINES,
  MAX_QUANTITY,
  mustRead,
  PO_STATUSES,
  reject,
  supplierMessage,
  type Change,
  type PurchaseOrder,
} from "./purchase-orders";
import { databaseError, errorResult, UserFacingError } from "./results";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { showsWidget } from "./widgets";
import { writeLimit } from "./write-limit";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const poNoInput = z.string().trim().min(4).max(20).describe('The purchase order number, for example "PO-1002".');
export const productInput = z.string().trim().min(1).max(120).describe('The product\'s SKU, for example "RICE-5", or its exact name.');
export const itemsInput = z
  .array(z.object({ product: productInput, quantity: z.int().min(1).max(MAX_QUANTITY).describe("How many units to order") }))
  .min(1)
  .max(MAX_LINES * 2);

/** The order as the card shows it: names instead of ids, and what happens next. */
export async function viewOf(order: PurchaseOrder, tenant: TenantContext): Promise<PoView> {
  const names = await namesOf(env.DB, tenant.orgId, [order.created_by, order.decided_by, order.received_by]);
  const nameOf = (id: string | null) => (id ? (id === tenant.userId ? "you" : (names.get(id) ?? "a former member")) : null);
  const { created_by, decided_by, received_by, ...rest } = order;
  const showMessage = order.status === "approved" || order.status === "sent";
  return {
    ...rest,
    made_by: nameOf(created_by)!,
    decided_by: nameOf(decided_by),
    received_by: nameOf(received_by),
    next_step: nextStep(order),
    supplier_message: showMessage ? supplierMessage(order, await companyName(env.DB, tenant.orgId)) : null,
    can_approve: order.status === "awaiting_approval" && tenant.role === "admin",
    can_confirm_delivery: order.status === "sent",
  };
}

function nextStep(o: PurchaseOrder): string {
  switch (o.status) {
    case "awaiting_approval":
      return `Waiting for a manager to approve or reject it${o.reminders ? ` (reminded ${o.reminders} time(s); it expires after ${APPROVAL_REMINDERS} reminders)` : ""}.${o.reason ? ` ${o.reason}` : ""}`;
    case "approved":
      return "Approved. It is being sent to the supplier now: check again in a few seconds.";
    case "sent":
      return o.overdue
        ? `OVERDUE: it was expected by ${o.expected_by}${o.reminders ? `, and ${o.reminders} reminder(s) went out` : ""}. Chase ${o.supplier}, then book the delivery with confirm_delivery when it arrives.`
        : `Sent to ${o.supplier.replace(/\.$/, "")}. Expected by ${o.expected_by}. When it arrives, book it with confirm_delivery.`;
    case "received":
      return `Delivered on ${o.received_at?.slice(0, 10)}. The stock was added.`;
    default:
      return `Closed (${o.status}).${o.reason ? ` ${o.reason}` : ""}`;
  }
}

export function describeOrder(view: PoView): string {
  const lines = view.lines.map((l) => ({
    sku: l.sku,
    product: l.product,
    quantity: l.quantity,
    unit_cost: l.unit_cost,
    line_total: l.line_total,
    ...(view.status === "received" ? { received: l.received_quantity } : {}),
  }));
  return [
    `${view.po_no} to ${view.supplier}: ${view.status.replace("_", " ")}. Total ${money(view.total, view.currency)}. Made by ${view.made_by} on ${view.created_at.slice(0, 10)}${view.decided_by ? `; decided by ${view.decided_by}` : ""}.`,
    view.note ? `Note: ${view.note}` : "",
    markdownTable(lines, 30),
    `Next: ${view.next_step}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function registerPurchaseOrderTools(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  /** The PO number the user gave, or a clear error. */
  const idOf = (text: string): number => {
    const id = poIdOf(text);
    if (id === undefined) throw new UserFacingError(`"${text}" is not a purchase order number. They look like PO-1002.`);
    return id;
  };

  /** A tool's answer with the order on the card. */
  const answer = async (order: PurchaseOrder, lead: string) => {
    const view = await viewOf(order, tenant);
    return { content: [{ type: "text" as const, text: `${lead}\n\n${describeOrder(view)}` }], structuredContent: view };
  };

  // ---- list_purchase_orders ----
  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "Lists the company's purchase orders, newest first, with their supplier, status, total and whether a delivery is overdue. " +
        'status "open" (the default) shows orders still waiting for approval, approved or sent; use "all" or one status to see others. ' +
        "For one order's lines and history, use get_purchase_order.",
      inputSchema: z.object({
        status: z.enum(["open", "all", ...PO_STATUSES]).default("open").describe("Which orders: open (default), all, or one status"),
        offset: z.int().min(0).max(100_000).default(0).describe("Skip this many, for the next page (from next_offset)"),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({ po_no: z.string(), supplier: z.string(), status: z.string(), total: z.number(), created_at: z.string(), expected_by: z.string().nullable(), overdue: z.boolean(), reminders: z.number(), mine: z.boolean() }),
        ),
        total: z.number(),
        next_offset: z.number().nullable(),
        currency: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ status, offset }) => {
      try {
        const [page, settings] = await data.run(async (query) => [await listPurchaseOrders(query, tenant, { status, offset, limit: 25 }), await readSettings(query, tenant.orgId)] as const, { readOnly: true });
        const rows = page.orders.map((o) => ({ po: o.po_no, supplier: o.supplier, status: o.status + (o.overdue ? " (OVERDUE)" : ""), total: o.total, made: o.created_at.slice(0, 10), expected_by: o.expected_by ?? "" }));
        const more = page.next_offset === null ? "" : `\n\nMore: call again with offset ${page.next_offset}.`;
        const text = page.total === 0 ? `No ${status === "all" ? "" : `${status.replace("_", " ")} `}purchase orders.` : `${page.total} purchase order(s), amounts in ${settings.currency}:\n\n${markdownTable(rows, 25)}${more}`;
        return { content: [{ type: "text", text }], structuredContent: { ...page, currency: settings.currency } };
      } catch (error) {
        return databaseError("list_purchase_orders", tenant, error);
      }
    },
  );

  // ---- get_purchase_order ----
  server.registerTool(
    "get_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Shows one purchase order on SCREEN (the purchase-order card): its supplier, products, total, who made and approved it, where it is (waiting for approval, sent, overdue, received...) and what happens next. " +
        "Once approved it also gives the order text to send to the supplier. Use it whenever the user asks about one order, and after creating, approving or receiving one.",
      inputSchema: z.object({ po_no: poNoInput }),
      outputSchema: poViewShape,
      annotations: READ_ONLY,
      _meta: showsWidget("po-card"),
    },
    async ({ po_no }) => {
      try {
        const order = await data.run((query) => mustRead(query, tenant.orgId, idOf(po_no)), { readOnly: true });
        return await answer(order, `Purchase order ${order.po_no}.`);
      } catch (error) {
        return databaseError("get_purchase_order", tenant, error);
      }
    },
  );

  // ---- create_purchase_orders ----
  server.registerTool(
    "create_purchase_orders",
    {
      title: "Create purchase orders",
      description:
        "Creates purchase orders for the products and quantities given, ONE ORDER PER SUPPLIER, at each product's cost today. " +
        "Each order then waits for a manager's approval (unless its total is under the company's auto-approve limit), is sent to the supplier once approved, and waits for the delivery; reminders go out while it waits. " +
        "Show the user what will be ordered and get their OK before calling it. If the user is building an order over several messages, use the draft tools (add_to_po_draft, submit_po_draft) instead. " +
        "request_key is only for the reorder form: a retry with the same key never orders twice.",
      inputSchema: z.object({
        items: itemsInput.describe(`The products and quantities, at most ${MAX_LINES} per supplier`),
        note: z.string().trim().max(500).default("").describe("A short note for the managers and the supplier, if the user gave one"),
        request_key: z.uuid().optional().describe("Only the reorder form sends this"),
      }),
      outputSchema: createdShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ items, note, request_key }) => {
      const limited = await writeLimit("create_purchase_orders", tenant);
      if (limited) return limited;
      try {
        const { created, currency } = await data.run(async (query) => {
          const settings = await readSettings(query, tenant.orgId);
          return {
            created: await createPurchaseOrders(query, tenant, { items, note, autoApproveBelow: settings.auto_approve_below, ...(request_key ? { requestKey: request_key } : {}) }),
            currency: settings.currency,
          };
        });
        // The orders are safely in Neon. Now each gets its run (approval, sending, delivery).
        let missing = 0;
        for (const order of created) if (!(await startRun(tenant, order.po_id))) missing += 1;
        const rows = created.map((o) => ({ po: o.po_no, supplier: o.supplier, status: o.status, total: o.total }));
        const again = created.every((o) => !o.is_new) ? "These orders were already made from this form, so nothing new was ordered.\n\n" : "";
        const waiting = created.some((o) => o.status === "awaiting_approval") ? " Orders awaiting approval need a manager (approve_purchase_order)." : "";
        const late = missing ? " (The approval step will start the next time someone opens or approves the order.)" : "";
        const text = `${again}Created ${created.length} purchase order(s), one per supplier, amounts in ${currency}:\n\n${markdownTable(rows)}\n\nUse get_purchase_order to show one.${waiting}${late}`;
        return { content: [{ type: "text", text }], structuredContent: { orders: created.map(({ po_id: _id, ...o }) => o), currency } };
      } catch (error) {
        return databaseError("create_purchase_orders", tenant, error);
      }
    },
  );

  /** approve, reject and confirm_delivery share this: write to Neon, then wake the run. */
  const decide = async (tool: string, poText: string, work: (poId: number) => Promise<Change>, done: string, unchanged: (o: PurchaseOrder) => string) => {
    const limited = await writeLimit(tool, tenant);
    if (limited) return limited;
    try {
      const poId = idOf(poText);
      const result = await work(poId);
      if (!result.changed) return errorResult(unchanged(result.order));
      await wakeRun(tenant, poId, result.order.created_by);
      return await answer(result.order, done);
    } catch (error) {
      return databaseError(tool, tenant, error);
    }
  };

  const notWaiting = (o: PurchaseOrder) =>
    `${o.po_no} is ${o.status.replace("_", " ")}, not waiting for approval, so nothing was changed.${o.reason ? ` ${o.reason}` : ""} Show it with get_purchase_order.`;

  // ---- approve_purchase_order (managers) ----
  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approves a purchase order that is waiting for approval; it is then sent to the supplier within seconds. Only managers (company admins) may use it; for staff it returns a permission error, so do not retry it. " +
        "Use it ONLY when the user has seen the order and clearly says to approve it. Never approve by yourself.",
      inputSchema: z.object({ po_no: poNoInput }),
      outputSchema: poViewShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("po-card"),
    },
    ({ po_no }) => decide("approve_purchase_order", po_no, (poId) => data.run((query) => approve(query, tenant, poId)), "Approved. It is sent to the supplier in a few seconds.", notWaiting),
  );

  // ---- reject_purchase_order (managers) ----
  server.registerTool(
    "reject_purchase_order",
    {
      title: "Reject a purchase order",
      description:
        "Rejects a purchase order that is waiting for approval, with the reason the user gives; it is never sent. Only managers (company admins) may use it; for staff it returns a permission error. " +
        "Use it only when the user clearly says to reject it, and ask them for the reason if they gave none.",
      inputSchema: z.object({ po_no: poNoInput, reason: z.string().trim().min(3).max(300).describe("Why it is rejected, in the user's words") }),
      outputSchema: poViewShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ po_no, reason }) => decide("reject_purchase_order", po_no, (poId) => data.run((query) => reject(query, tenant, poId, reason)), "Rejected. It will not be sent.", notWaiting),
  );

  // ---- confirm_delivery ----
  server.registerTool(
    "confirm_delivery",
    {
      title: "Book a delivery",
      description:
        "Books the delivery of a purchase order that was sent: what arrived is added to stock and the order is closed as received. " +
        "By default everything arrived as ordered. If some products arrived short (or not at all), give them in `received` with the quantity that really arrived. " +
        "Ask the user what arrived before calling it. Booking the same order twice is harmless: the second time nothing changes.",
      inputSchema: z.object({
        po_no: poNoInput,
        received: z
          .array(z.object({ product: productInput, quantity: z.int().min(0).max(MAX_QUANTITY).describe("How many really arrived (0 = none)") }))
          .max(MAX_LINES)
          .default([])
          .describe("Only products that did NOT arrive as ordered. Leave out when everything arrived."),
      }),
      outputSchema: poViewShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("po-card"),
    },
    ({ po_no, received }) =>
      decide(
        "confirm_delivery",
        po_no,
        (poId) => data.run((query) => confirmDelivery(query, tenant, poId, received)),
        "Delivery booked: the stock is updated.",
        (o) => `${o.po_no} was already received on ${o.received_at?.slice(0, 10)}, so nothing was booked again.`,
      ),
  );

  // ---- cancel_purchase_order (the maker or a manager) ----
  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancels an open purchase order (waiting for approval, approved or sent) so it is never sent or received. It cannot be undone; a cancelled order would have to be made again. " +
        "Only the person who made it or a manager may cancel it. The user must confirm by typing the order number. Tell the supplier yourself if it was already sent.",
      inputSchema: z.object({ po_no: poNoInput, reason: z.string().trim().min(3).max(300).describe("Why it is cancelled, in the user's words"), confirmation: confirmationInput }),
      outputSchema: poViewShape,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_no, reason, confirmation }, ctx) => {
      const limited = await writeLimit("cancel_purchase_order", tenant);
      if (limited) return limited;
      let order: PurchaseOrder;
      try {
        order = await data.run((query) => mustRead(query, tenant.orgId, idOf(po_no)), { readOnly: true });
      } catch (error) {
        return databaseError("cancel_purchase_order", tenant, error);
      }
      if (order.created_by !== tenant.userId && tenant.role !== "admin") {
        return errorResult(`403 Forbidden: only the person who made ${order.po_no} or a manager can cancel it. Nothing was changed.`);
      }
      if (!["awaiting_approval", "approved", "sent"].includes(order.status)) return errorResult(`${order.po_no} is already ${order.status}, so there is nothing to cancel.`);
      // Step 16: cancelling cannot be undone, so the user types the order number first.
      const check = await confirmerOf(server).confirm(ctx, "cancel_purchase_order", { po: order.po_no, reason }, {
        summary: `Cancel ${order.po_no} to ${order.supplier} (${money(order.total, order.currency)}, now ${order.status.replace("_", " ")}). It cannot be undone.${order.status === "sent" ? " It was already sent: tell the supplier yourself." : ""}`,
        word: order.po_no,
      }, confirmation);
      if (!check.ok) return check.result as never;
      try {
        const result = await data.run((query) => cancel(query, tenant.orgId, idOf(order.po_no), reason));
        if (!result.changed) return errorResult(`${order.po_no} changed while you were confirming: it is now ${result.order.status}. Nothing was cancelled.`);
        await wakeRun(tenant, idOf(order.po_no), order.created_by);
        return await answer(result.order, "Cancelled.");
      } catch (error) {
        return databaseError("cancel_purchase_order", tenant, error);
      }
    },
  );
}

export { poNo };
