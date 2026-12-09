/**
 * What the order form (step 9) needs: the company's customers and products, and
 * the choices the user already made. The tool is in order-form-tool.ts; the form
 * itself, in widgets/order-form.tsx, uses the type below.
 */
import { z } from "zod";
import type { Query } from "./db";

/** The most customers, and the most products, the form lists. */
const MAX_CHOICES = 200;

export const orderFormShape = z.object({
  form_id: z.string().describe("This form's own id. It keeps one form from recording two orders."),
  customers: z.array(z.object({ name: z.string(), email: z.string() })),
  products: z.array(z.object({ name: z.string(), list_price: z.number() })),
  truncated: z.boolean().describe("true when the company has more customers or products than the form lists"),
  prefill: z.object({
    customer_email: z.string().optional(),
    items: z.array(z.object({ product: z.string(), quantity: z.number() })),
    not_found: z.array(z.string()),
  }),
});
export type OrderFormData = z.infer<typeof orderFormShape>;

type Asked = { customer?: string; items?: { product: string; quantity: number }[] };

/** The choices for the form, and the ones the user already made. $1 is always the caller's company. */
export async function orderFormData(query: Query, orgId: string, asked: Asked): Promise<OrderFormData> {
  const customerRows = await query("SELECT name, email FROM customers WHERE org_id = $1 ORDER BY name, customer_id LIMIT $2", [orgId, MAX_CHOICES + 1]);
  const productRows = await query("SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name, product_id LIMIT $2", [
    orgId,
    MAX_CHOICES + 1,
  ]);
  const customers = customerRows.slice(0, MAX_CHOICES).map((r) => ({ name: String(r.name), email: String(r.email) }));
  const products = productRows.slice(0, MAX_CHOICES).map((r) => ({ name: String(r.name), list_price: Number(r.list_price) }));

  const prefill: OrderFormData["prefill"] = { items: [], not_found: [] };
  if (asked.customer) {
    const customer = bestMatch(customers, asked.customer, (c) => [c.name, c.email]);
    if (customer) prefill.customer_email = customer.email;
    else prefill.not_found.push(asked.customer);
  }
  for (const item of asked.items ?? []) {
    const product = bestMatch(products, item.product, (p) => [p.name]);
    if (!product) prefill.not_found.push(item.product);
    else {
      // Each product can be on an order once, so a repeat adds to its quantity.
      const same = prefill.items.find((i) => i.product === product.name);
      if (same) same.quantity = Math.min(10_000, same.quantity + item.quantity);
      else prefill.items.push({ product: product.name, quantity: item.quantity });
    }
  }
  return { form_id: crypto.randomUUID(), customers, products, truncated: customerRows.length > MAX_CHOICES || productRows.length > MAX_CHOICES, prefill };
}

/** The one choice with exactly these words, or else the only one that contains them. Two that fit is no match: the user picks. */
function bestMatch<T>(choices: T[], words: string, namesOf: (choice: T) => string[]): T | undefined {
  const wanted = words.trim().toLowerCase();
  const fitting = (test: (name: string) => boolean) => choices.filter((c) => namesOf(c).some((name) => test(name.toLowerCase())));
  const exact = fitting((name) => name === wanted);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
  const partial = fitting((name) => name.includes(wanted));
  return partial.length === 1 ? partial[0] : undefined;
}
