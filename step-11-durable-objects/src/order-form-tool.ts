/**
 * open_order_form, new in step 9: shows the order form, filled in with what the
 * user already said. It only reads. The form itself calls create_order.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { orderFormData, orderFormShape, type OrderFormData } from "./order-form";
import { databaseError } from "./results";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { showsWidget } from "./widgets";

export function registerOrderForm(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  server.registerTool(
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Shows an order FORM on screen, where the user picks the customer, products and quantities and presses Save. It saves nothing itself. " +
        "Use it when the user wants to enter, add or place an order but has not given every detail, or asks for a form. Pass any details they did give, and the form starts filled in. " +
        "When the user has already given the customer, products and quantities and wants you to record the order, use create_order instead. Never use both for the same order. " +
        "If the user wants to build the order over several messages, or mentions a draft, use add_to_draft instead.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(200).optional().describe("The customer's name or email, if the user said it."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe("The product's name, or part of it."),
              quantity: z.number().int().min(1).max(10_000).default(1).describe("How many units, from 1 to 10,000. Defaults to 1."),
            }),
          )
          .max(20)
          .optional()
          .describe("The products the user mentioned, if any."),
      }),
      outputSchema: orderFormShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("order-form"),
    },
    async ({ customer, items }) => {
      let form: OrderFormData;
      try {
        form = await data.run((query) => orderFormData(query, tenant.orgId, { customer, items }), { readOnly: true });
      } catch (error) {
        return databaseError("open_order_form", tenant, error);
      }
      const { not_found } = form.prefill;
      const text = [
        "The order form is ready for the user to fill in. Nothing is saved yet: the form saves the order itself when the user presses Save, so do not call create_order for it.",
        ...(not_found.length > 0 ? [`Not found, or more than one fits, so the user has to choose: ${not_found.join(", ")}.`] : []),
        "If the user says they see no form, ask them for the customer, products and quantities, and use create_order.",
        `Customers: ${form.customers.map((c) => c.name).join("; ") || "none yet"}.`,
        `Products: ${form.products.map((p) => `${p.name} ($${p.list_price.toFixed(2)})`).join("; ") || "none yet"}.`,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: form };
    },
  );
}
