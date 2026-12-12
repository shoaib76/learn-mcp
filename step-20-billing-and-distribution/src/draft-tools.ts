/**
 * The draft order tools, new in step 11. The draft lives in the person's UserState
 * object (user-state.ts). Names and prices come from the company's database.
 *
 * - add_to_draft   puts products on the draft, and sets its customer
 * - view_draft     shows it with today's prices
 * - clear_draft    throws it away
 * - submit_draft   records it as a real order in Neon, with the same code as create_order
 */
import { confirmationInput, confirmerOf } from "./confirm";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkOrderDate, describeOrder, markdownTable, orderDateInput, orderDetailShape } from "./order-output";
import { publishEvents } from "./event-queue";
import { createOrder, findCustomer, findProducts, UserFacingError, type OrderDetail } from "./orders";
import { databaseError, errorResult } from "./results";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { MAX_PRODUCTS, MAX_QUANTITY, userStateOf, WRITE_LIMIT, type AddResult, type Draft, type DraftChange, type SubmitStart } from "./user-state";
import { writeLimit } from "./write-limit";

const draftShape = z.object({
  empty: z.boolean(),
  customer: z.string().optional(),
  customer_email: z.string().optional(),
  items: z.array(
    z.object({
      product: z.string(),
      quantity: z.number(),
      unit_price: z.number().nullable().describe("Today's list price, or null when it is not known"),
      line_total: z.number().nullable(),
    }),
  ),
  total: z.number().nullable().describe("null when a price is not known"),
  submit_unfinished: z.boolean().describe("true when the last submit did not finish, so the order may already be recorded: call submit_draft again before anything else"),
});
type DraftView = z.infer<typeof draftShape>;

export function registerDraftTools(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  /** Logs that the Durable Object could not be reached. No draft text goes in the log. */
  const logDraftError = (tool: string) => console.error(JSON.stringify({ event: "draft_error", tool, requestId: tenant.requestId, orgId: tenant.orgId }));

  /** The draft with today's prices. The draft keeps no prices, so they are never out of date. */
  async function priced(draft: Draft): Promise<DraftView> {
    const names = draft.items.map((item) => item.product);
    const rows = await data.run(
      (query) => query("SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 AND name = ANY ($2::text[])", [tenant.orgId, names]),
      { readOnly: true },
    );
    return viewOf(draft, new Map(rows.map((r) => [String(r.name), Number(r.list_price)])));
  }

  // ---- add_to_draft ----
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Adds products to the signed-in user's draft order, sets its customer, or both. The draft is remembered between messages, so use it when the user builds an order bit by bit or mentions a draft. Do not also use create_order or open_order_form for that order. " +
        "Nothing is recorded as a sale until submit_draft. Quantities ADD UP: 2 and then 3 more of one product makes 5. Giving another customer replaces the customer. " +
        "To take a product off or lower a quantity, use clear_draft and add the right products again. " +
        `At most ${MAX_PRODUCTS} products. The customer and products must already exist. Each user has one draft, and it is deleted after 24 hours without a change. ` +
        `Put several products in ONE call: each user may make at most ${WRITE_LIMIT} changes a minute.`,
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(200).optional().describe('The customer\'s exact name or email, for example "Karachi Foods". Not case-sensitive.'),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe('The exact product name, for example "Basmati Rice 5kg". Not case-sensitive.'),
              quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("How many units to add, from 1 to 10,000."),
            }),
          )
          .max(MAX_PRODUCTS)
          .default([])
          .describe("The products to add, each once. Leave out to set only the customer."),
      }),
      outputSchema: draftShape,
      // It adds to a draft and records no sale. Each call adds again, so it is not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items }) => {
      const limited = await writeLimit("add_to_draft", tenant);
      if (limited) return limited;
      if (!customer && items.length === 0) return errorResult("Say what to add: a customer, products, or both. The draft was not changed.");

      // Check the names now, so the user hears about a wrong one at once and not at the end.
      let change: DraftChange;
      try {
        change = await data.run(
          async (query) => {
            const who = customer ? await findCustomer(query, tenant.orgId, customer) : undefined;
            const products = await findProducts(query, tenant.orgId, items);
            return {
              ...(who ? { customer: { name: who.name, email: who.email } } : {}),
              items: items.map((i) => ({ product: products.get(i.product.toLowerCase())!.name, quantity: i.quantity })),
            };
          },
          { readOnly: true },
        );
      } catch (error) {
        if (error instanceof UserFacingError) return errorResult(`${error.message} The draft was not changed.`);
        return databaseError("add_to_draft", tenant, error);
      }

      let added: AddResult;
      try {
        added = await userStateOf(tenant).addToDraft(change);
      } catch {
        logDraftError("add_to_draft");
        return errorResult("The draft could not be reached. Use view_draft to see whether the products were added before you try again.");
      }
      if (!added.ok) return errorResult(added.reason);

      // The products ARE on the draft now, so a failure here must not say "nothing was changed".
      const { draft } = added;
      const view = await priced(draft).catch(() => viewOf(draft, new Map()));
      return { content: [{ type: "text", text: `Added to the draft.\n\n${describeDraft(view)}` }], structuredContent: view };
    },
  );

  // ---- view_draft ----
  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description:
        "Shows the signed-in user's draft order: the customer, the products and quantities, and the total at today's list prices in US dollars. " +
        "Use it when the user asks what is on their draft, and to check it with them before submit_draft.",
      inputSchema: z.object({}),
      outputSchema: draftShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let draft: Draft | null;
      try {
        draft = await userStateOf(tenant).getDraft();
      } catch {
        logDraftError("view_draft");
        return errorResult("The draft could not be read just now. Wait a moment and try again.");
      }
      if (!draft) {
        return { content: [{ type: "text", text: "There is no draft order. Use add_to_draft to start one." }], structuredContent: { empty: true, items: [], total: 0, submit_unfinished: false } };
      }
      let view: DraftView;
      try {
        view = await priced(draft);
      } catch (error) {
        return databaseError("view_draft", tenant, error);
      }
      return { content: [{ type: "text", text: draft.submitting ? `${UNSURE}\n\n${describeDraft(view)}` : describeDraft(view) }], structuredContent: view };
    },
  );

  // ---- clear_draft ----
  server.registerTool(
    "clear_draft",
    {
      title: "Throw away the draft order",
      description:
        "Deletes everything on the signed-in user's draft order. It cannot be undone. It never touches orders that are already recorded. " +
        "Use it only when the user wants to start again or drop the draft. After submit_draft it is not needed: the draft is already gone.",
      inputSchema: z.object({ confirmation: confirmationInput }),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation }, ctx) => {
      const limited = await writeLimit("clear_draft", tenant);
      if (limited) return limited;
      // Step 16: a draft with items is only thrown away after the user types "clear", even one
      // stuck while being submitted (its order may never have been recorded). The confirmation is
      // for THIS draft as the user saw it (its id and its last change), so it cannot clear a newer
      // draft, or this one after more items were added.
      let current: Draft | null;
      try {
        current = await userStateOf(tenant).getDraft();
      } catch {
        logDraftError("clear_draft");
        return errorResult("The draft could not be reached. Use view_draft to see whether it is still there.");
      }
      if (current && current.items.length > 0) {
        const lines = current.items.map((i) => `${i.quantity} × ${i.product}`).join(", ");
        const stuck = current.submitting ? " It was being submitted, so its order may or may not be recorded: check list_orders first." : "";
        const check = await confirmerOf(server).confirm(ctx, "clear_draft", { draft: current.id, changed: current.updatedAt, items: current.items.map((i) => [i.product, i.quantity]) }, {
          summary: `Throw away the draft order${current.customer ? ` for ${current.customer.name}` : ""}: ${lines}.${stuck} It cannot be undone. Orders already recorded are not touched.`,
          word: "clear",
        }, confirmation);
        if (!check.ok) return check.result as never;
      }
      let old: Draft | null;
      try {
        old = await userStateOf(tenant).clearDraft();
      } catch {
        logDraftError("clear_draft");
        return errorResult("The draft could not be reached. Use view_draft to see whether it is still there.");
      }
      const text = !old
        ? "There was no draft order to clear."
        : old.submitting
          ? "The draft is cleared. It was being submitted, so its order may already be recorded: check with list_orders before making the order again."
          : "The draft is cleared. No order was recorded.";
      return { content: [{ type: "text", text }], structuredContent: { cleared: old !== null } };
    },
  );

  // ---- submit_draft ----
  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Records the signed-in user's draft as a real sales order, at today's list prices, and then empties the draft. The draft needs a customer and at least one product. " +
        "Show the user the draft with view_draft and get their OK before calling it. If it fails, the draft is kept. Calling it again after a failure is safe: one draft never records two orders.",
      inputSchema: z.object({ order_date: orderDateInput }),
      outputSchema: orderDetailShape,
      // Idempotent: a draft becomes one order, however often it is submitted.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_date }) => {
      const limited = await writeLimit("submit_draft", tenant);
      if (limited) return limited;
      const checked = checkOrderDate(order_date);
      if ("problem" in checked) return errorResult(`${checked.problem} The draft is kept.`);

      const state = userStateOf(tenant);
      let start: SubmitStart;
      try {
        start = await state.beginSubmit();
      } catch {
        logDraftError("submit_draft");
        return errorResult("The draft could not be reached. No order was recorded. Wait a moment and try again.");
      }
      if ("missing" in start) return errorResult(WHAT_IS_MISSING[start.missing]);
      const draft = start.ready;

      let order: OrderDetail;
      try {
        order = await data.run((query) =>
          // The draft's id is the request_key: the database refuses a second order with the same one.
          createOrder(query, tenant.orgId, { customer: draft.customer!.email, items: draft.items, order_date: checked.date, request_key: draft.id }, tenant.userId),
        );
      } catch (error) {
        if (error instanceof UserFacingError) {
          // Surely not saved, so the user can change the draft again.
          await state.endSubmit(draft.id, false).catch(() => logDraftError("submit_draft"));
          return errorResult(`${error.message} No order was recorded, and the draft is kept.`);
        }
        // The connection may have broken just AFTER the save, so we cannot say "not saved".
        // The draft stays frozen: the user can only submit it again (safe) or clear it.
        databaseError("submit_draft", tenant, error); // for its log line
        return errorResult(UNSURE);
      }
      // Only now, with the order safely in Neon, does the draft go. If this fails, the
      // frozen draft stays, and submitting it again finds the order and clears it.
      if (!order.already_saved) await publishEvents(tenant);
      let emptied = "The draft is now empty.";
      await state.endSubmit(draft.id, true).catch(() => {
        logDraftError("submit_draft");
        emptied = "The draft could not be emptied: use clear_draft before starting a new one.";
      });
      const saved = order.already_saved ? "This draft was already recorded, so no second order was made." : "Saved.";
      return { content: [{ type: "text", text: `${saved} ${emptied} ${describeOrder(order)}` }], structuredContent: order };
    },
  );
}

const UNSURE =
  "The last submit of this draft did not finish, so its order may or may not be recorded. Wait a moment, then call submit_draft again: it never records the order twice. " +
  "If that fails too, stop and tell the user. To drop the draft instead, check list_orders for the order first, then use clear_draft.";

const WHAT_IS_MISSING = {
  draft: "There is no draft order to submit. It may already be submitted (check with list_orders), or use add_to_draft to start one.",
  customer: "The draft has no customer yet. Ask the user who it is for, add them with add_to_draft, and submit again.",
  products: "The draft has no products yet. Add some with add_to_draft, and submit again.",
} as const;

const cents = (amount: number) => Math.round(amount * 100) / 100;

function viewOf(draft: Draft, priceOf: Map<string, number>): DraftView {
  const items = draft.items.map(({ product, quantity }) => {
    const unit_price = priceOf.get(product) ?? null;
    return { product, quantity, unit_price, line_total: unit_price === null ? null : cents(unit_price * quantity) };
  });
  const allKnown = items.every((i) => i.line_total !== null);
  return {
    empty: false,
    ...(draft.customer ? { customer: draft.customer.name, customer_email: draft.customer.email } : {}),
    items,
    total: allKnown ? cents(items.reduce((sum, i) => sum + (i.line_total ?? 0), 0)) : null,
    submit_unfinished: draft.submitting,
  };
}

function describeDraft(view: DraftView): string {
  const who = view.customer ? `Draft order for ${view.customer} (${view.customer_email}).` : "Draft order with no customer yet.";
  if (view.items.length === 0) return `${who} No products yet. Not recorded as a sale.`;
  const rows = view.items.map((i) => ({ product: i.product, quantity: i.quantity, unit_price: i.unit_price ?? "not known", line_total: i.line_total ?? "not known" }));
  const total = view.total === null ? "Some prices are not known just now." : `Total $${view.total.toFixed(2)} at today's prices.`;
  return `${who} ${total} Not recorded as a sale yet.\n\n${markdownTable(rows)}`;
}
