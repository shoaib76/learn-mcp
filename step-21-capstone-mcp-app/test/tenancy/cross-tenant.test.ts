import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/tenant";
import {
  addMember,
  authPost,
  browserSession,
  callTool,
  confirmTool,
  connect,
  createUser,
  mcpFetch,
  mcpRequest,
  removeMember,
  seedInventory,
  setRole,
  textOf,
  type McpReply,
  type TestUser,
} from "../helpers";
import { setWorkerRole, testDatabase, testQuery } from "../setup";

// The cross-tenant suite (book lessons 18.13 and 19.12).
//
// Two companies on the shared tier, A "Alpha" and B "Zeta", their rows side by side in the same
// tables. Every test acts as one company and tries to reach the other. Every attempt must FAIL.
// (test/data-matrix.test.ts goes through every table and every tool the same way.)

let alice: TestUser; // manager of A
let aliceToken: string;
let bob: TestUser; // manager of B
let bobToken: string;

const ZETA_ONLY = { supplier: "Zeta Secret Traders", email: "secret@zeta.example", sku: "ZETA-ONLY", product: "Zeta Only Pistachios" };

const structured = (reply: McpReply) => reply.result?.structuredContent as Record<string, any>; // any: each tool has its own shape
const isRefused = (reply: McpReply) => reply.result?.isError === true;

beforeAll(async () => {
  alice = await createUser("Alice");
  bob = await createUser("Bob");
  await seedInventory(alice.personalOrgId);
  await seedInventory(bob.personalOrgId);
  // A supplier and a product that exist only in B.
  await testQuery("INSERT INTO suppliers (org_id, supplier_id, name, email) VALUES ($1, 90, $2, $3)", [bob.personalOrgId, ZETA_ONLY.supplier, ZETA_ONLY.email]);
  await testQuery(
    "INSERT INTO products (org_id, product_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, 90, $2, $3, 90, 12, 5, 10)",
    [bob.personalOrgId, ZETA_ONLY.sku, ZETA_ONLY.product],
  );
  aliceToken = await connect(alice);
  bobToken = await connect(bob);
});

afterAll(() => setWorkerRole("stockroom_app"));

describe("1. each company's writes land in its own company", () => {
  let bobPo: string;

  it("B's new purchase order is saved under B, and A's numbering does not move", async () => {
    const before = await testQuery("SELECT max(po_id) AS n FROM purchase_orders WHERE org_id = $1", [alice.personalOrgId]);
    const reply = await callTool("create_purchase_orders", { items: [{ product: ZETA_ONLY.sku, quantity: 5 }] }, bobToken);
    expect(reply.result?.isError, textOf(reply)).toBeUndefined();
    bobPo = structured(reply).orders[0].po_no;
    const [mine] = await testQuery("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [bob.personalOrgId, Number(bobPo.slice(3))]);
    expect(mine?.n).toBe(1);
    expect(await testQuery("SELECT max(po_id) AS n FROM purchase_orders WHERE org_id = $1", [alice.personalOrgId])).toEqual(before);
  });

  it("A asking for B's order number gets 'not found', with nothing of B in it", async () => {
    // Both companies number from PO-1001, so A asks for a number only B has.
    const [top] = await testQuery("SELECT max(po_id) AS n FROM purchase_orders WHERE org_id = $1", [alice.personalOrgId]);
    expect(Number(bobPo.slice(3))).toBeGreaterThan(Number(top?.n));
    const reply = await callTool("get_purchase_order", { po_no: bobPo }, aliceToken);
    expect(isRefused(reply)).toBe(true);
    expect(JSON.stringify(reply)).not.toContain("Zeta");
  });

  it("A cannot find, order, sell or approve B's product or order", async () => {
    expect(JSON.stringify(await callTool("list_suppliers", {}, aliceToken))).not.toContain(ZETA_ONLY.email);
    expect(isRefused(await callTool("get_product", { product: ZETA_ONLY.sku }, aliceToken))).toBe(true);
    expect(isRefused(await callTool("create_purchase_orders", { items: [{ product: ZETA_ONLY.sku, quantity: 1 }] }, aliceToken))).toBe(true);
    expect(isRefused(await callTool("update_stock", { product: ZETA_ONLY.sku, change: "sold", quantity: 1 }, aliceToken))).toBe(true);
    expect(isRefused(await callTool("approve_purchase_order", { po_no: bobPo }, aliceToken))).toBe(true);
    const [still] = await testQuery("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [bob.personalOrgId, Number(bobPo.slice(3))]);
    expect(still?.status).toBe("awaiting_approval");
  });

  it("B sees its own order and product", async () => {
    expect(structured(await callTool("get_purchase_order", { po_no: bobPo }, bobToken)).supplier).toBe(ZETA_ONLY.supplier);
    expect(JSON.stringify(await callTool("get_product", { product: ZETA_ONLY.sku }, bobToken))).toContain(ZETA_ONLY.product);
  });

  it("A's settings change does not reach B", async () => {
    const changed = await callTool("update_company_settings", { currency: "gbp", auto_approve_below: 5000 }, aliceToken);
    expect(structured(changed)).toMatchObject({ currency: "GBP", auto_approve_below: 5000 });
    expect(structured(await callTool("get_company_settings", {}, bobToken))).toMatchObject({ currency: "USD", auto_approve_below: 0 });
  });
});

describe("2. a query with its WHERE clause removed: row-level security still blocks it", () => {
  // "The tool forgot `WHERE org_id = $1`": the bare queries below run as
  // stockroom_app, the role the Worker logs in as, with only the company set.
  const orgsSeen = (orgId: string | null) => {
    setWorkerRole("stockroom_app");
    const work = async (query: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>) =>
      (
        await query(
          "SELECT DISTINCT org_id FROM products UNION SELECT DISTINCT org_id FROM suppliers UNION SELECT DISTINCT org_id FROM purchase_orders UNION SELECT DISTINCT org_id FROM stock_movements",
          [],
        )
      ).map((r) => r.org_id);
    return orgId === null ? testDatabase.transaction(work) : forTenant(testDatabase, { orgId }, work);
  };

  it("as A: only A's rows (not even the demo rows next to them)", async () => {
    expect(await orgsSeen(alice.personalOrgId)).toEqual([alice.personalOrgId]);
  });

  it("as B: only B's rows", async () => {
    expect(await orgsSeen(bob.personalOrgId)).toEqual([bob.personalOrgId]);
  });

  it("with no company set: nothing", async () => {
    expect(await orgsSeen(null)).toEqual([]);
  });
});

describe("3. the company never comes from tool input", () => {
  it("no tool takes a company, user or tenant as an argument", async () => {
    const reply = await mcpRequest("tools/list", {}, { token: aliceToken });
    for (const tool of reply.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      expect(Object.keys(tool.inputSchema.properties ?? {}).filter((p) => /org|company|tenant|user/i.test(p))).toEqual([]);
    }
  });

  it("a company id slipped into the arguments is ignored: A still sees only A", async () => {
    const reply = await callTool("list_products", { search: "Zeta", org_id: bob.personalOrgId, orgId: bob.personalOrgId }, aliceToken);
    expect(JSON.stringify(reply)).not.toContain(ZETA_ONLY.sku);
    const settings = await callTool("get_company_settings", { org_id: bob.personalOrgId }, aliceToken);
    expect(structured(settings).currency).toBe("GBP"); // still her own settings, not B's USD
  });

  it("nothing with company data can be read by URI or name", async () => {
    // The only resources are the screens: the same files for every company.
    const list = async (token: string) => (await mcpRequest("resources/list", {}, { token })).result?.resources as { uri: string }[];
    const seen = await list(aliceToken);
    expect(seen.every((r) => r.uri.startsWith("ui://stockroom/"))).toBe(true);
    expect(seen).toEqual(await list(bobToken));
    const templates = await mcpFetch("resources/templates/list", {}, { token: aliceToken });
    expect(((await templates.json()) as McpReply).result?.resourceTemplates ?? []).toEqual([]);
    for (const method of ["prompts/list"]) {
      const response = await mcpFetch(method, {}, { token: aliceToken });
      const body = (await response.json()) as McpReply;
      expect(body.error?.code, method).toBe(-32601);
    }
  });
});

describe("4. switching to a company you do not belong to", () => {
  it("Better Auth refuses to make B active for Alice, so no token for B can be made", async () => {
    const cookie = await browserSession(alice.email, alice.password);
    const response = await authPost("/api/auth/organization/set-active", { organizationId: bob.personalOrgId }, cookie);
    expect(response.ok).toBe(false);
    expect([400, 403]).toContain(response.status);
  });

  it("the connect flow fails the same way when Alice picks B on the company page", async () => {
    // Give Alice a second company, so she gets the company page, then pick B.
    const other = await createUser("Olga");
    await addMember(other.personalOrgId, alice.userId, "member");
    await expect(connect(alice, bob.personalOrgId)).rejects.toThrow(/set-active failed/);
    await removeMember(other.personalOrgId, alice.userId);
  });

  it("a user in two companies picks each in turn, and each token speaks for one company only", async () => {
    const dave = await createUser("Dave");
    await addMember(bob.personalOrgId, dave.userId, "member");
    const daveInB = await connect(dave, bob.personalOrgId);
    const daveAtHome = await connect(dave, dave.personalOrgId);

    const inB = structured(await callTool("list_my_companies", {}, daveInB)).companies as { name: string; current: boolean }[];
    const atHome = structured(await callTool("list_my_companies", {}, daveAtHome)).companies as { name: string; current: boolean }[];
    expect(inB).toHaveLength(2);
    expect(inB.find((c) => c.current)?.name).toBe("Bob's company");
    expect(atHome.find((c) => c.current)?.name).toBe("Dave's company");
    // Company ids never reach the model.
    expect(JSON.stringify(inB)).not.toContain(bob.personalOrgId);

    // In B, Dave sees B's product; at home he does not.
    expect(JSON.stringify(await callTool("get_product", { product: ZETA_ONLY.sku }, daveInB))).toContain(ZETA_ONLY.product);
    expect(JSON.stringify(await callTool("get_product", { product: ZETA_ONLY.sku }, daveAtHome))).not.toContain(ZETA_ONLY.product);
  });
});

describe("5. access after removal or demotion", () => {
  let carol: TestUser;
  let carolInB: string;

  beforeAll(async () => {
    carol = await createUser("Carol");
    await addMember(bob.personalOrgId, carol.userId, "admin");
    carolInB = await connect(carol, bob.personalOrgId);
  });

  it("a demoted admin is refused an admin tool on the very next call", async () => {
    expect(isRefused(await callTool("update_company_settings", { auto_approve_below: 1 }, carolInB))).toBe(false);
    await setRole(bob.personalOrgId, carol.userId, "member");
    const refused = await callTool("update_company_settings", { auto_approve_below: 2 }, carolInB);
    expect(isRefused(refused)).toBe(true);
    expect(textOf(refused)).toContain("403");
  });

  it("a member is refused every admin tool, with a clear 403-style message", async () => {
    for (const [tool, args] of [
      ["update_company_settings", { currency: "PKR" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: bob.email }],
      ["list_company_members", {}],
      ["approve_purchase_order", { po_no: "PO-1001" }],
      ["add_product", { sku: "PLANT", name: "Planted", supplier: "Indus Oils", unit_cost: 1, reorder_point: 1, reorder_qty: 1 }],
    ] as const) {
      const reply = await callTool(tool, args, carolInB);
      expect(isRefused(reply), tool).toBe(true);
      expect(textOf(reply), tool).toContain("403 Forbidden");
    }
    // And nothing changed: Bob is still in his company.
    const members = await env.DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ?1 AND userId = ?2").bind(bob.personalOrgId, bob.userId).first<{ n: number }>();
    expect(members?.n).toBe(1);
  });

  it("a removed member's unexpired token stops working on the next call", async () => {
    expect((await mcpFetch("tools/call", { name: "get_company_settings", arguments: {} }, { token: carolInB })).status).toBe(200);
    const removed = await confirmTool("remove_member", { email: carol.email }, bobToken);
    expect(removed.result?.isError).toBeUndefined();
    const after = await mcpFetch("tools/call", { name: "get_company_settings", arguments: {} }, { token: carolInB });
    expect(after.status).toBe(403);
    expect(await after.text()).toContain("no longer a member");
  });
});

describe("6. a company whose database cannot be found fails closed", () => {
  it("a company marked dedicated, with a binding this server does not have, is refused, never sent to the shared database", async () => {
    const lost = await createUser("Lost");
    const token = await connect(lost);
    await env.DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(lost.personalOrgId).run();
    const response = await mcpFetch("tools/call", { name: "list_products", arguments: {} }, { token });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("database is not available");
  });
});
