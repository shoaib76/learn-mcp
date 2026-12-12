import { beforeAll, describe, expect, it } from "vitest";
import { callTool, makeDedicated, mcpFetch, mcpRequest, newSignedInUser, removeMember, textOf, type McpReply } from "./helpers";
import { testQuery, testQueryIn } from "./setup";

// Step 9: the screens. These tests check what the SERVER gives a host: the
// files, the links from tools to files, and data of the right company only.

type Resource = { uri: string; mimeType?: string; _meta?: { ui?: { csp?: unknown } } };
type Tool = { name: string; _meta?: { ui?: { resourceUri?: string } } };

const MIME = "text/html;profile=mcp-app";
// any: each tool has its own shape, so the tests read fields by name.
const structured = (reply: McpReply): any => reply.result?.structuredContent;

let token: string;
let orgId: string;
let otherToken: string;

beforeAll(async () => {
  const one = await newSignedInUser("Widget");
  const other = await newSignedInUser("Other");
  token = one.token;
  orgId = one.user.personalOrgId;
  otherToken = other.token;
  await testQuery("SELECT copy_demo_data($1)", [orgId]);
});

const listed = async (t: string) => (await mcpRequest("resources/list", {}, { token: t })).result?.resources as Resource[];
const read = async (uri: string, t: string) => (await mcpRequest("resources/read", { uri }, { token: t })).result?.contents?.[0];

describe("the screens' files", () => {
  it("lists six screens, as MCP Apps pages", async () => {
    const resources = await listed(token);
    expect(resources.map((r) => r.uri).sort()).toEqual([
      "ui://stockroom/dashboard.v3.html",
      "ui://stockroom/order-form.v3.html",
      "ui://stockroom/orders-table.v3.html",
      "ui://stockroom/plan.v3.html",
      "ui://stockroom/sales-chart.v3.html",
      "ui://stockroom/task-status.v3.html",
    ]);
    for (const r of resources) expect(r.mimeType).toBe(MIME);
  });

  it("each is one complete page that loads nothing from the network", async () => {
    for (const { uri } of await listed(token)) {
      const page = await read(uri, token);
      expect(page.mimeType).toBe(MIME);
      expect(page._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [] });
      const html = page.text as string;
      expect(html).toContain('<div id="root"></div>');
      // One script, in the page itself, and one closing tag: nothing in the code ends it early.
      expect(html.match(/<script[ >]/g)?.length).toBeGreaterThanOrEqual(1);
      expect(html.split("</script>")).toHaveLength(2);
      expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import/);
      // Only the standard library: nothing made for ChatGPT alone.
      expect(html).not.toContain("window.openai");
      // Small enough to send comfortably.
      expect(html.length).toBeLessThan(1_000_000);
    }
  });

  it("is the same file for every company, so it cannot hold company data", async () => {
    for (const { uri } of await listed(token)) {
      expect((await read(uri, token)).text).toBe((await read(uri, otherToken)).text);
    }
  });

  it("needs a sign-in like everything else", async () => {
    const response = await mcpFetch("resources/read", { uri: "ui://stockroom/orders-table.v3.html" }, { token: "" });
    expect(response.status).toBe(401);
  });

  it("refuses an address it does not know", async () => {
    const response = await mcpFetch("resources/read", { uri: "ui://stockroom/secret.html" }, { token });
    const body = (await response.json()) as McpReply;
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
  });
});

describe("which tool shows which screen", () => {
  it("links six tools, and every link points at a real file", async () => {
    const tools = (await mcpRequest("tools/list", {}, { token })).result?.tools as Tool[];
    const links = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri!]));
    expect(links).toEqual({
      list_orders: "ui://stockroom/orders-table.v3.html",
      get_sales_summary: "ui://stockroom/sales-chart.v3.html",
      get_report_status: "ui://stockroom/task-status.v3.html",
      open_order_form: "ui://stockroom/order-form.v3.html",
      show_dashboard: "ui://stockroom/dashboard.v3.html",
      get_my_plan: "ui://stockroom/plan.v3.html",
    });
    const files = (await listed(token)).map((r) => r.uri);
    for (const uri of Object.values(links)) expect(files).toContain(uri);
  });

  it("still gives a text answer, for apps that show no screens", async () => {
    expect(textOf(await callTool("list_orders", { limit: 3 }, token))).toContain("| order_no |");
    expect(textOf(await callTool("get_sales_summary", { group_by: "month" }, token))).toContain("By month:");
    const form = textOf(await callTool("open_order_form", {}, token));
    expect(form).toContain("use create_order");
    expect(form).toContain("Basmati Rice 5kg");
  });
});

describe("what the orders table needs", () => {
  it("gets its filters back, so Show more keeps them", async () => {
    const first = structured(await callTool("list_orders", { customer: "karachi", limit: 3 }, token));
    expect(first.filters).toEqual({ customer: "karachi", limit: 3 });
    const second = structured(await callTool("list_orders", { ...first.filters, cursor: first.next_cursor }, token));
    expect(second.orders).toHaveLength(3);
    for (const order of second.orders) expect(order.customer.toLowerCase()).toContain("karachi");
    const numbers = [...first.orders, ...second.orders].map((o: { order_no: string }) => o.order_no);
    expect(new Set(numbers).size).toBe(6);
  });
});

describe("open_order_form", () => {
  it("lists the company's customers and products, and saves nothing", async () => {
    const count = async () => (await testQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0]?.n;
    const before = await count();
    const form = structured(await callTool("open_order_form", {}, token));
    expect(form.customers.length).toBeGreaterThan(0);
    expect(form.products).toContainEqual({ name: "Basmati Rice 5kg", list_price: expect.any(Number) });
    expect(form.prefill).toEqual({ items: [], not_found: [] });
    expect(form.truncated).toBe(false);
    expect(form.form_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await count()).toBe(before);
  });

  it("starts filled in with what the user said, and says what it could not match", async () => {
    const { prefill, customers } = structured(
      await callTool("open_order_form", { customer: "karachi foods", items: [{ product: "basmati rice 5KG", quantity: 4 }, { product: "unicorn" }] }, token),
    );
    const karachi = customers.find((c: { name: string }) => c.name === "Karachi Foods");
    expect(prefill).toEqual({ customer_email: karachi.email, items: [{ product: "Basmati Rice 5kg", quantity: 4 }], not_found: ["unicorn"] });
  });

  it("leaves the choice to the user when more than one product fits", async () => {
    const { prefill } = structured(await callTool("open_order_form", { items: [{ product: "tea" }] }, token));
    expect(prefill).toEqual({ items: [], not_found: ["tea"] });
  });

  it("lists at most 200 choices, and says when there are more", async () => {
    const { user, token: big } = await newSignedInUser("Big");
    await testQuery("INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, n, 'C' || n, 'c' || n || '@big.example', 'X' FROM generate_series(1, 201) n", [
      user.personalOrgId,
    ]);
    const form = structured(await callTool("open_order_form", {}, big));
    expect(form.customers).toHaveLength(200);
    expect(form.truncated).toBe(true);
  });

  it("adds up a product that was mentioned twice", async () => {
    const { prefill } = structured(await callTool("open_order_form", { items: [{ product: "Basmati Rice 5kg", quantity: 10 }, { product: "basmati rice 5kg", quantity: 5 }] }, token));
    expect(prefill.items).toEqual([{ product: "Basmati Rice 5kg", quantity: 15 }]);
  });

  it("the same form never records two orders, but another form or another company can", async () => {
    const { form_id } = structured(await callTool("open_order_form", {}, token));
    const save = (key: string, t = token) =>
      callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 1 }], request_key: key }, t).then(structured);
    // Twice at the same moment, like a double click, and once more later.
    const [one, two] = await Promise.all([save(form_id), save(form_id)]);
    const three = await save(form_id);
    expect(new Set([one.order_no, two.order_no, three.order_no]).size).toBe(1);
    expect([one, two].filter((o) => o.already_saved)).toHaveLength(1);
    expect(three.already_saved).toBe(true);

    const another = structured(await callTool("open_order_form", {}, token)).form_id;
    expect((await save(another)).order_no).not.toBe(one.order_no);

    // The key is per company: B using A's key gets its own new order, never A's.
    const b = await newSignedInUser("Keyed");
    await testQuery("SELECT copy_demo_data($1)", [b.user.personalOrgId]);
    expect((await save(form_id, b.token)).already_saved).toBeUndefined();
  });

  it("what the form sends is accepted by create_order", async () => {
    const form = structured(await callTool("open_order_form", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 2 }] }, token));
    const saved = await callTool("create_order", { customer: form.prefill.customer_email, items: form.prefill.items, order_date: "2026-11-30" }, token);
    expect(saved.result?.isError).toBeFalsy();
    expect(structured(saved).order_no).toMatch(/^SO-\d+$/);
  });
});

describe("tenant isolation", () => {
  it("a company with no data gets empty screens, never another company's rows", async () => {
    expect(structured(await callTool("list_orders", {}, otherToken)).orders).toEqual([]);
    expect(structured(await callTool("get_sales_summary", { group_by: "customer" }, otherToken)).rows).toEqual([]);
    const form = structured(await callTool("open_order_form", { customer: "Karachi Foods" }, otherToken));
    expect(form.customers).toEqual([]);
    expect(form.products).toEqual([]);
  });

  it("a dedicated company's form reads its own database", async () => {
    const { user, token: rich } = await newSignedInUser("Rich");
    await makeDedicated(user.personalOrgId);
    await testQueryIn("enterprise", "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Only Enterprise', 'only@ent.example', 'X')", [
      user.personalOrgId,
    ]);
    expect(structured(await callTool("open_order_form", {}, rich)).customers).toEqual([{ name: "Only Enterprise", email: "only@ent.example" }]);
  });

  it("a screen left open stops working once its user is removed from the company", async () => {
    const { user, token: leaver } = await newSignedInUser("Leaver");
    expect((await mcpFetch("tools/call", { name: "open_order_form", arguments: {} }, { token: leaver })).status).toBe(200);
    await removeMember(user.personalOrgId, user.userId);
    for (const name of ["list_orders", "get_order", "get_sales_summary", "open_order_form", "create_order"]) {
      expect((await mcpFetch("tools/call", { name, arguments: {} }, { token: leaver })).status, name).toBe(403);
    }
  });
});
