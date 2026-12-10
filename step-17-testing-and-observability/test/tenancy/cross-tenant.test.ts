import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, tenantKey } from "../../src/tenant";
import {
  addMember,
  authPost,
  browserSession,
  callTool,
  confirmTool,
  connect,
  createUser,
  makeDedicated,
  mcpFetch,
  mcpRequest,
  removeMember,
  setRole,
  textOf,
  type McpReply,
  type TestUser,
} from "../helpers";
import { setWorkerRole, testDatabaseFor, testQueryIn } from "../setup";

// The cross-tenant suite (book lessons 18.13 and 19.12).
//
// Two companies:
//   A  "Alpha": SHARED tier. Its rows live in the shared database, next to other companies'.
//   B  "Zeta":  DEDICATED tier. Its rows live in its own database ("enterprise").
//
// Every test acts as one company and tries to reach the other. Every attempt must FAIL.

let alice: TestUser; // admin of A
let aliceToken: string;
let bob: TestUser; // admin of B
let bobToken: string;

const ZETA_ONLY = { customer: "Zeta Secret Traders", email: "secret@zeta.example" };

const structured = (reply: McpReply) => reply.result?.structuredContent as Record<string, any>; // any: each tool has its own shape
const isRefused = (reply: McpReply) => reply.result?.isError === true;

beforeAll(async () => {
  alice = await createUser("Alice");
  bob = await createUser("Bob");
  // B goes on the dedicated tier BEFORE its first request, then gets its sample data in ITS database.
  await makeDedicated(bob.personalOrgId);
  await testQueryIn("shared", "SELECT copy_demo_data($1)", [alice.personalOrgId]);
  await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [bob.personalOrgId]);
  // A customer that exists only in B.
  await testQueryIn("enterprise", "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, $2, $3, 'Zetaville')", [
    bob.personalOrgId,
    ZETA_ONLY.customer,
    ZETA_ONLY.email,
  ]);
  aliceToken = await connect(alice);
  bobToken = await connect(bob);
});

afterAll(() => setWorkerRole("stockroom_app"));

describe("1. the tenant router sends each company to its own database", () => {
  let bobOrder: string;

  it("B's new order is written to B's dedicated database, and not to the shared one", async () => {
    const reply = await callTool("create_order", { customer: ZETA_ONLY.customer, items: [{ product: "Basmati Rice 5kg", quantity: 2 }] }, bobToken);
    expect(reply.result?.isError).toBeUndefined();
    bobOrder = structured(reply).order_no;
    const [inDedicated] = await testQueryIn("enterprise", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_no = $2", [bob.personalOrgId, bobOrder]);
    const [inShared] = await testQueryIn("shared", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [bob.personalOrgId]);
    expect(inDedicated?.n).toBe(1);
    expect(inShared?.n).toBe(0);
  });

  it("A's rows live only in the shared database", async () => {
    const [inShared] = await testQueryIn("shared", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [alice.personalOrgId]);
    const [inDedicated] = await testQueryIn("enterprise", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [alice.personalOrgId]);
    expect(inShared?.n).toBe(244);
    expect(inDedicated?.n).toBe(0);
  });

  it("A guessing B's order number finds nothing (B's newest order is not in A's company)", async () => {
    const reply = await callTool("get_order", { order_no: bobOrder }, aliceToken);
    expect(isRefused(reply)).toBe(true);
    expect(textOf(reply)).not.toContain("Zeta");
  });

  it("A searching for B's customer by name or email finds nothing", async () => {
    for (const customer of ["Zeta Secret", "secret@zeta"]) {
      const reply = await callTool("list_orders", { customer }, aliceToken);
      expect(structured(reply).orders).toEqual([]);
    }
    const order = await callTool("create_order", { customer: ZETA_ONLY.customer, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }, aliceToken);
    expect(isRefused(order)).toBe(true);
  });

  it("B sees its own order, and the same sample data as its own", async () => {
    const reply = await callTool("get_order", { order_no: bobOrder }, bobToken);
    expect(structured(reply).customer).toBe(ZETA_ONLY.customer);
  });
});

describe("2. a query with its WHERE clause removed: row-level security still blocks it", () => {
  // "The tool forgot `WHERE org_id = $1`": the bare queries below run as
  // stockroom_app, the role the Worker logs in as, with only the company set.
  const orgsSeen = (db: "shared" | "enterprise", orgId: string | null) => {
    setWorkerRole("stockroom_app");
    const database = testDatabaseFor(db);
    const work = async (query: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>) =>
      (await query("SELECT DISTINCT org_id FROM orders UNION SELECT DISTINCT org_id FROM customers", [])).map((r) => r.org_id);
    return orgId === null ? database.transaction(work) : forTenant(database, { orgId }, work);
  };

  it("as A on the shared database: only A's rows", async () => {
    expect(await orgsSeen("shared", alice.personalOrgId)).toEqual([alice.personalOrgId]);
  });

  it("as A on B's dedicated database: nothing at all", async () => {
    expect(await orgsSeen("enterprise", alice.personalOrgId)).toEqual([]);
  });

  it("as B on its dedicated database: only B's rows (not even the demo rows next to them)", async () => {
    expect(await orgsSeen("enterprise", bob.personalOrgId)).toEqual([bob.personalOrgId]);
  });

  it("with no company set, on either database: nothing", async () => {
    expect(await orgsSeen("shared", null)).toEqual([]);
    expect(await orgsSeen("enterprise", null)).toEqual([]);
  });
});

describe("3. settings and KV keys", () => {
  it("A's settings change does not reach B, in Postgres or in the KV cache", async () => {
    // Fill both caches first, so a shared cache key would show up.
    await callTool("get_company_settings", {}, aliceToken);
    await callTool("get_company_settings", {}, bobToken);
    const changed = await callTool("update_company_settings", { currency: "eur", sales_threshold: 5000 }, aliceToken);
    expect(structured(changed)).toMatchObject({ currency: "EUR", sales_threshold: 5000 });

    const bobs = structured(await callTool("get_company_settings", {}, bobToken));
    expect(bobs).toMatchObject({ currency: "USD", sales_threshold: 0 });
    const alices = structured(await callTool("get_company_settings", {}, aliceToken));
    expect(alices).toMatchObject({ currency: "EUR", sales_threshold: 5000, from_cache: false });
    // A second read comes from the cache, still A's own.
    expect(structured(await callTool("get_company_settings", {}, aliceToken))).toMatchObject({ currency: "EUR", from_cache: true });
  });

  it("each company's cache entry sits under its own key, org:<orgId>:settings", async () => {
    const a = await env.CACHE.get<{ currency: string }>(tenantKey({ orgId: alice.personalOrgId }, "settings"), "json");
    const b = await env.CACHE.get<{ currency: string }>(tenantKey({ orgId: bob.personalOrgId }, "settings"), "json");
    expect(a?.currency).toBe("EUR");
    expect(b?.currency).toBe("USD");
    // Nothing is stored under a key that does not start with a company.
    const { keys } = await env.CACHE.list();
    expect(keys.every((k) => k.name.startsWith("org:"))).toBe(true);
  });

  it("B's settings row lives in B's dedicated database, A's in the shared one", async () => {
    await callTool("update_company_settings", { fiscal_year_start_month: 7 }, bobToken);
    const [bInDedicated] = await testQueryIn("enterprise", "SELECT fiscal_year_start_month AS m FROM company_settings WHERE org_id = $1", [bob.personalOrgId]);
    const [bInShared] = await testQueryIn("shared", "SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [bob.personalOrgId]);
    const [aInDedicated] = await testQueryIn("enterprise", "SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [alice.personalOrgId]);
    expect(bInDedicated?.m).toBe(7);
    expect(bInShared?.n).toBe(0);
    expect(aInDedicated?.n).toBe(0);
  });
});

describe("4. the company never comes from tool input", () => {
  it("no tool takes a company, user or tenant as an argument", async () => {
    const reply = await mcpRequest("tools/list", {}, { token: aliceToken });
    for (const tool of reply.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      expect(Object.keys(tool.inputSchema.properties ?? {}).filter((p) => /org|company|tenant|user/i.test(p))).toEqual([]);
    }
  });

  it("a company id slipped into the arguments is ignored: A still sees only A", async () => {
    const reply = await callTool("list_orders", { customer: "Zeta", org_id: bob.personalOrgId, orgId: bob.personalOrgId }, aliceToken);
    expect(structured(reply)?.orders ?? []).toEqual([]);
    const settings = await callTool("get_company_settings", { org_id: bob.personalOrgId }, aliceToken);
    expect(textOf(settings)).not.toContain("July");
  });

  it("nothing with company data can be read by URI or name", async () => {
    // The only resources are step 9's screens: the same three files for every company (test/widgets.test.ts).
    const list = async (token: string) => (await mcpRequest("resources/list", {}, { token })).result?.resources as { uri: string }[];
    const seen = await list(aliceToken);
    expect(seen.every((r) => r.uri.startsWith("ui://stockroom/"))).toBe(true);
    expect(seen).toEqual(await list(bobToken));
    // Step 10: the one template is the skills. test/skills.test.ts proves that each company reads only its own.
    const templates = await mcpFetch("resources/templates/list", {}, { token: aliceToken });
    expect(((await templates.json()) as McpReply).result?.resourceTemplates ?? []).toMatchObject([{ uriTemplate: "skill://stockroom/{+path}" }]);
    for (const method of ["prompts/list"]) {
      const response = await mcpFetch(method, {}, { token: aliceToken });
      const body = (await response.json()) as McpReply;
      expect(body.error?.code, method).toBe(-32601);
    }
  });
});

describe("5. switching to a company you do not belong to", () => {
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

    // In B, Dave sees B's customer; at home he does not.
    expect(structured(await callTool("list_orders", { customer: "Zeta Secret" }, daveInB)).orders.length).toBeGreaterThan(0);
    expect(structured(await callTool("list_orders", { customer: "Zeta Secret" }, daveAtHome)).orders).toEqual([]);
  });
});

describe("6. access after removal or demotion", () => {
  let carol: TestUser;
  let carolInB: string;

  beforeAll(async () => {
    carol = await createUser("Carol");
    await addMember(bob.personalOrgId, carol.userId, "admin");
    carolInB = await connect(carol, bob.personalOrgId);
  });

  it("a demoted admin is refused an admin tool on the very next call", async () => {
    expect(isRefused(await callTool("update_company_settings", { sales_threshold: 1 }, carolInB))).toBe(false);
    await setRole(bob.personalOrgId, carol.userId, "member");
    const refused = await callTool("update_company_settings", { sales_threshold: 2 }, carolInB);
    expect(isRefused(refused)).toBe(true);
    expect(textOf(refused)).toContain("403");
  });

  it("a member is refused every admin tool, with a clear 403-style message", async () => {
    for (const [tool, args] of [
      ["update_company_settings", { currency: "PKR" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: bob.email }],
      ["list_company_members", {}],
      ["update_company_playbook", { sales_targets: ["Planted"] }],
      ["add_policy_document", { title: "Planted", content: "1. Planted rule." }],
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

describe("7. a company whose database cannot be found fails closed", () => {
  it("a dedicated company with an unknown database binding is refused, never sent to the shared database", async () => {
    const lost = await createUser("Lost");
    const token = await connect(lost);
    await makeDedicated(lost.personalOrgId, "HYPERDRIVE"); // not a dedicated binding
    const response = await mcpFetch("tools/call", { name: "list_orders", arguments: {} }, { token });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("database is not available");
  });
});
