/**
 * Extra B: a purchase-order draft built over several messages ("add 20 rice... and 10 tea...
 * actually make the rice 30... ok send it"). The draft lives in the person's UserState Durable
 * Object (user-state.ts), named from the verified company and user, never from tool input.
 *
 *   add_to_po_draft    put products on the draft (quantities add up), and a note
 *   view_po_draft      show it with today's costs, grouped by supplier
 *   clear_po_draft     throw it away (the user types "clear" first)
 *   submit_po_draft    turn it into purchase orders, one per supplier
 *
 * Submitting uses the draft's id as the request key, so a retry after a lost answer finds the
 * orders it already made instead of ordering twice.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readSettings } from "./company";
import { confirmationInput, confirmerOf } from "./confirm";
import { cents, markdownTable, money } from "./format";
import { findProducts } from "./inventory";
import { startRun } from "./po-runs";
import { itemsInput } from "./po-tools";
import { createdShape } from "./po-view";
import { createPurchaseOrders } from "./purchase-orders";
import { databaseError, errorResult, UserFacingError } from "./results";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { MAX_PRODUCTS, userStateOf, WRITE_LIMIT, type AddResult, type Draft, type SubmitStart } from "./user-state";
import { writeLimit } from "./write-limit";

const draftShape = z.object({
  empty: z.boolean(),
  note: z.string().optional(),
  items: z.array(z.object({ sku: z.string(), product: z.string(), supplier: z.string(), quantity: z.number(), unit_cost: z.number().nullable(), line_total: z.number().nullable() })),
  total: z.number().nullable().describe("null when a cost is not known"),
  currency: z.string(),
  submit_unfinished: z.boolean().describe("true when the last submit did not finish, so orders may already exist: call submit_po_draft again before anything else"),
});
type DraftView = z.infer<typeof draftShape>;

const UNSURE =
  "The last submit did not finish, so its purchase orders may or may not exist. Call submit_po_draft again: it never orders twice. Or check list_purchase_orders, then clear the draft.";

export function registerPoDraftTools(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  const logDraftError = (tool: string) => console.error(JSON.stringify({ event: "draft_error", tool, requestId: tenant.requestId, orgId: tenant.orgId }));

  /** The draft with today's costs and suppliers. The draft keeps only SKUs and quantities, so costs are never stale. */
  async function priced(draft: Draft): Promise<DraftView> {
    const { products, currency } = await data.run(
      async (query) => {
        const settings = await readSettings(query, tenant.orgId);
        const found = await findProducts(query, tenant.orgId, draft.items.map((i) => i.product)).catch(() => new Map());
        return { products: found, currency: settings.currency };
      },
      { readOnly: true },
    );
    const items = draft.items.map((i) => {
      const p = products.get(i.product);
      return {
        sku: i.product,
        product: p?.name ?? "(no longer in the catalogue)",
        supplier: p?.supplier ?? "",
        quantity: i.quantity,
        unit_cost: p ? p.unit_cost : null,
        line_total: p ? cents(p.unit_cost * i.quantity) : null,
      };
    });
    const known = items.every((i) => i.line_total !== null);
    return {
      empty: false,
      ...(draft.note ? { note: draft.note } : {}),
      items: items.sort((a, b) => a.supplier.localeCompare(b.supplier) || a.sku.localeCompare(b.sku)),
      total: known ? cents(items.reduce((sum, i) => sum + (i.line_total ?? 0), 0)) : null,
      currency,
      submit_unfinished: draft.submitting,
    };
  }

  const describe = (v: DraftView) =>
    [
      `Draft purchase order (${v.items.length} product(s), becomes one order per supplier):`,
      markdownTable(v.items.map((i) => ({ supplier: i.supplier, sku: i.sku, product: i.product, quantity: i.quantity, cost: i.line_total === null ? "?" : money(i.line_total, v.currency) })), MAX_PRODUCTS),
      `Total: ${v.total === null ? "not known (a product is missing)" : money(v.total, v.currency)}.${v.note ? ` Note: ${v.note}` : ""}`,
    ].join("\n\n");

  // ---- add_to_po_draft ----
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to the purchase-order draft",
      description:
        "Adds products to the signed-in user's purchase-order draft, which is remembered between messages. Use it when the user builds a restock order bit by bit. " +
        "Nothing is ordered until submit_po_draft. Quantities ADD UP: 10 and then 5 more of one product makes 15. To lower one, use clear_po_draft and add again. " +
        `At most ${MAX_PRODUCTS} products. Each user has one draft; it is deleted after 24 hours without a change. Put several products in ONE call: at most ${WRITE_LIMIT} changes a minute.`,
      inputSchema: z.object({
        items: itemsInput.max(MAX_PRODUCTS).default([]).describe("The products to add"),
        note: z.string().trim().max(500).optional().describe("A note for the orders, if the user gave one (replaces the old note)"),
      }),
      outputSchema: draftShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ items, note }) => {
      const limited = await writeLimit("add_to_po_draft", tenant);
      if (limited) return limited;
      if (!note && items.length === 0) return errorResult("Say what to add: products, a note, or both. The draft was not changed.");
      // Check the products now, so the user hears about a wrong one at once, and store the SKU.
      let skus: Map<string, string>;
      try {
        skus = await data.run(async (query) => {
          const found = await findProducts(query, tenant.orgId, items.map((i) => i.product));
          return new Map([...found].map(([named, p]) => [named, p.sku]));
        }, { readOnly: true });
      } catch (error) {
        if (error instanceof UserFacingError) return errorResult(`${error.message} The draft was not changed.`);
        return databaseError("add_to_po_draft", tenant, error);
      }
      let added: AddResult;
      try {
        added = await userStateOf(tenant).addToDraft({ items: items.map((i) => ({ product: skus.get(i.product)!, quantity: i.quantity })), ...(note ? { note } : {}) });
      } catch {
        logDraftError("add_to_po_draft");
        return errorResult("The draft could not be reached. Use view_po_draft to see whether the products were added before you try again.");
      }
      if (!added.ok) return errorResult(added.reason);
      const { draft } = added;
      const view = await priced(draft).catch(() => ({ empty: false, items: [], total: null, currency: "USD", submit_unfinished: false }) satisfies DraftView);
      return { content: [{ type: "text", text: `Added to the draft.\n\n${describe(view)}` }], structuredContent: view };
    },
  );

  // ---- view_po_draft ----
  server.registerTool(
    "view_po_draft",
    {
      title: "Show the purchase-order draft",
      description: "Shows the signed-in user's purchase-order draft with today's costs, grouped by supplier. Use it to check the draft with the user before submit_po_draft.",
      inputSchema: z.object({}),
      outputSchema: draftShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let draft: Draft | null;
      try {
        draft = await userStateOf(tenant).getDraft();
      } catch {
        logDraftError("view_po_draft");
        return errorResult("The draft could not be read just now. Wait a moment and try again.");
      }
      if (!draft) {
        return { content: [{ type: "text", text: "There is no purchase-order draft. Use add_to_po_draft to start one." }], structuredContent: { empty: true, items: [], total: 0, currency: "USD", submit_unfinished: false } };
      }
      try {
        const view = await priced(draft);
        return { content: [{ type: "text", text: draft.submitting ? `${UNSURE}\n\n${describe(view)}` : describe(view) }], structuredContent: view };
      } catch (error) {
        return databaseError("view_po_draft", tenant, error);
      }
    },
  );

  // ---- clear_po_draft ----
  server.registerTool(
    "clear_po_draft",
    {
      title: "Throw away the purchase-order draft",
      description:
        "Deletes everything on the signed-in user's purchase-order draft. It cannot be undone; purchase orders already made are not touched. The user confirms by typing clear. " +
        "Not needed after submit_po_draft: the draft is already gone.",
      inputSchema: z.object({ confirmation: confirmationInput }),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation }, ctx) => {
      const limited = await writeLimit("clear_po_draft", tenant);
      if (limited) return limited;
      let current: Draft | null;
      try {
        current = await userStateOf(tenant).getDraft();
      } catch {
        logDraftError("clear_po_draft");
        return errorResult("The draft could not be reached. Use view_po_draft to see whether it is still there.");
      }
      if (current && current.items.length > 0) {
        const lines = current.items.map((i) => `${i.quantity} × ${i.product}`).join(", ");
        const stuck = current.submitting ? " It was being submitted, so its orders may already exist: check list_purchase_orders first." : "";
        // Bound to THIS draft as the user saw it, so it cannot clear a newer or bigger one.
        const check = await confirmerOf(server).confirm(ctx, "clear_po_draft", { draft: current.id, changed: current.updatedAt, items: current.items.map((i) => [i.product, i.quantity]) }, {
          summary: `Throw away the purchase-order draft: ${lines}.${stuck} It cannot be undone. Orders already made are not touched.`,
          word: "clear",
        }, confirmation);
        if (!check.ok) return check.result as never;
      }
      let old: Draft | null;
      try {
        old = await userStateOf(tenant).clearDraft();
      } catch {
        logDraftError("clear_po_draft");
        return errorResult("The draft could not be reached. Use view_po_draft to see whether it is still there.");
      }
      const text = !old ? "There was no draft to clear." : old.submitting ? "The draft is cleared. It was being submitted, so check list_purchase_orders before ordering again." : "The draft is cleared. Nothing was ordered.";
      return { content: [{ type: "text", text }], structuredContent: { cleared: old !== null } };
    },
  );

  // ---- submit_po_draft ----
  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit the purchase-order draft",
      description:
        "Turns the signed-in user's draft into purchase orders, one per supplier, at today's costs, and empties the draft. Each order then waits for a manager's approval (unless under the company's auto-approve limit). " +
        "Show the draft with view_po_draft and get the user's OK first. If it fails, the draft is kept; calling it again is safe, because one draft never orders twice.",
      inputSchema: z.object({}),
      outputSchema: createdShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const limited = await writeLimit("submit_po_draft", tenant);
      if (limited) return limited;
      const state = userStateOf(tenant);
      let start: SubmitStart;
      try {
        start = await state.beginSubmit();
      } catch {
        logDraftError("submit_po_draft");
        return errorResult("The draft could not be reached. Nothing was ordered. Wait a moment and try again.");
      }
      if ("missing" in start) {
        return errorResult(start.missing === "draft" ? "There is no draft to submit. Use add_to_po_draft first." : "The draft has no products. Add some with add_to_po_draft.");
      }
      const draft = start.ready;
      let result: { created: Awaited<ReturnType<typeof createPurchaseOrders>>; currency: string };
      try {
        result = await data.run(async (query) => {
          const settings = await readSettings(query, tenant.orgId);
          // The draft's id is the request key: a second submit finds these orders instead of making more.
          const created = await createPurchaseOrders(query, tenant, { items: draft.items, note: draft.note ?? "", requestKey: draft.id, autoApproveBelow: settings.auto_approve_below });
          return { created, currency: settings.currency };
        });
      } catch (error) {
        if (error instanceof UserFacingError) {
          await state.endSubmit(draft.id, false).catch(() => logDraftError("submit_po_draft"));
          return errorResult(`${error.message} Nothing was ordered, and the draft is kept.`);
        }
        // The connection may have broken just AFTER the save, so we cannot say "not saved".
        databaseError("submit_po_draft", tenant, error);
        return errorResult(UNSURE);
      }
      // Every order gets its run, also on a retry: a run that exists already is simply kept.
      for (const order of result.created) await startRun(tenant, order.po_id);
      await state.endSubmit(draft.id, true).catch(() => logDraftError("submit_po_draft"));
      const rows = result.created.map((o) => ({ po: o.po_no, supplier: o.supplier, status: o.status, total: o.total }));
      return {
        content: [{ type: "text", text: `Submitted. ${result.created.length} purchase order(s), amounts in ${result.currency}:\n\n${markdownTable(rows)}\n\nThe draft is now empty.` }],
        structuredContent: { orders: result.created.map(({ po_id: _id, ...o }) => o), currency: result.currency },
      };
    },
  );
}
