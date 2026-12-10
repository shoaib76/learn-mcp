import { createExecutionContext, createMessageBatch, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companyEventsOf } from "../src/company-events";
import type { EventMessage } from "../src/event-queue";
import worker from "../src/index";
import { userStateOf } from "../src/user-state";
import { isPrivateIp, sign } from "../src/webhooks";
import { addMember, callTool, connect, createUser, makeDedicated, mcpFetch, newSignedInUser, removeMember, textOf, type McpReply, type TestUser } from "./helpers";
import { testQuery, testQueryIn } from "./setup";

// Step 15: business events. The queue is replaced by a list (`queued`), and each test delivers the
// messages itself. Outgoing HTTP is replaced too: DNS answers come from `dns`, and every webhook
// call is recorded in `posts`. Nothing leaves the test.

const QUEUE = "learn-mcp-step-18-events";
const HOOK = "https://hooks.example.com/stockroom";
const SECRET = `whsec_${btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1)))}`;
const SECRET_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const ORDER = { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 2 }], order_date: "2026-11-20" };

type Post = { url: string; headers: Record<string, string>; raw: string; body: Record<string, any>; redirect?: string }; // any: what we sent
let user: TestUser;
let token: string;
let queued: EventMessage[] = [];
let posts: Post[] = [];
let dns: Map<string, string>;
/** How the webhook answers an event (not the verification). */
let answer: (post: Post) => Response = () => new Response("ok");
/** How it answers the verification challenge. */
let verify: (challenge: string) => Response = (challenge) => Response.json({ challenge });

async function send(method: string, params: Record<string, unknown>, t = token): Promise<McpReply> {
  return (await (await mcpFetch(method, params, { token: t })).json()) as McpReply;
}
const poll = (params: Record<string, unknown>, t = token) => send("events/poll", { name: "order.created", ...params }, t);
const subscribe = (params: Record<string, unknown> = {}, t = token) =>
  send("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK, secret: SECRET }, cursor: null, ...params }, t);
const order = (t = token, change: Record<string, unknown> = {}) => callTool("create_order", { ...ORDER, ...change }, t);
const eventsOf = async (orgId = user.personalOrgId) => testQuery("SELECT name, data, fact FROM events WHERE org_id = $1 ORDER BY seq", [orgId]);

/** Runs the queued messages through the Worker, as Cloudflare would, until none are left. */
async function drain(limit = 10): Promise<{ acked: number; again: number }> {
  let acked = 0;
  let again = 0;
  for (let round = 0; queued.length > 0 && round < limit; round++) {
    const bodies = queued;
    queued = [];
    const result = await deliver(bodies);
    acked += result.acked.length;
    again += result.again.length;
  }
  return { acked, again };
}
async function deliver(bodies: unknown[]) {
  const batch = createMessageBatch(QUEUE, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks, again: result.retryMessages.map((m) => m.msgId) };
}
const eventPosts = () => posts.filter((p) => p.body.type !== "verification");

beforeAll(async () => {
  ({ user, token } = await newSignedInUser("Esha"));
  await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
});

beforeEach(async () => {
  queued = [];
  // The rate limit has its own tests (rate-limit.test.ts). Here it would only make the test depend on how fast CI runs.
  vi.spyOn(env.CALL_LIMIT, "limit").mockResolvedValue({ success: true });
  posts = [];
  answer = () => new Response("ok");
  verify = (challenge) => Response.json({ challenge });
  dns = new Map([["hooks.example.com", "93.184.216.34"], ["other.example.com", "93.184.216.35"], ["sneaky.example.com", "192.168.1.5"]]);
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body) => {
    queued.push(body as EventMessage);
    return undefined as never;
  });
  vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) queued.push(m.body as EventMessage);
    return undefined as never;
  });
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const ip = dns.get(url.searchParams.get("name") ?? "");
      return Response.json({ Answer: ip && url.searchParams.get("type") === "A" ? [{ type: 1, data: ip }] : [] });
    }
    if (!url.hostname.endsWith("example.com") && !/^[\d.[\]:]+$/.test(url.hostname)) return realFetch(input, init);
    const raw = await request.text();
    const post: Post = { url: url.href, headers: Object.fromEntries(request.headers), raw, body: JSON.parse(raw), redirect: init?.redirect };
    posts.push(post);
    return post.body.type === "verification" ? verify(post.body.challenge) : answer(post);
  });
  for (const who of [user]) {
    await runInDurableObject(userStateOf({ orgId: who.personalOrgId, userId: who.userId }), (_o, state) => state.storage.kv.delete("writes"));
  }
  await runInDurableObject(companyEventsOf({ orgId: user.personalOrgId }), (_o, state) => {
    for (const [key] of state.storage.kv.list()) state.storage.kv.delete(key);
  });
  await testQuery("UPDATE events SET published_at = now() WHERE org_id = $1", [user.personalOrgId]);
  await testQuery("INSERT INTO company_settings (org_id, sales_threshold) VALUES ($1, 0) ON CONFLICT (org_id) DO UPDATE SET sales_threshold = 0", [user.personalOrgId]);
});
afterEach(() => vi.restoreAllMocks());

describe("the extension", () => {
  it("is announced, under its own key and under the plain key ChatGPT reads", async () => {
    const { result } = await send("server/discover", {});
    expect(result?.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);
    expect(result?.capabilities).toHaveProperty("events");
  });

  it("events/list describes both events, delivered by poll or webhook", async () => {
    const { result } = await send("events/list", {});
    expect(result?.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of result!.events) {
      expect(e.delivery).toEqual(["poll", "webhook"]);
      expect(e.payloadSchema.type).toBe("object");
      expect(JSON.stringify(e.payloadSchema)).not.toContain("email");
    }
  });

  it("push is refused with the extension's own error, so an app knows to poll", async () => {
    expect((await send("events/stream", { name: "order.created", cursor: null })).error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
  });
});

describe("events/poll", () => {
  it("starts from now, then gives each new order once, with no personal data", async () => {
    const first = (await poll({ cursor: null })).result!;
    expect(first).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30_000 });
    const saved = (await order()).result!.structuredContent!;
    const next = (await poll({ cursor: first.cursor })).result!;
    expect(next.events).toEqual([
      {
        eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        name: "order.created",
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        data: { order_no: saved.order_no, order_date: "2026-11-20", customer: "Karachi Foods", total: saved.total, currency: "USD", lines: 1 },
      },
    ]);
    expect(JSON.stringify(next)).not.toContain("@");
    expect((await poll({ cursor: next.cursor })).result!.events).toEqual([]);
  });

  it("an order that is not saved has no event", async () => {
    const before = (await eventsOf()).length;
    expect((await order(token, { items: [{ product: "No Such Thing", quantity: 1 }] })).result?.isError).toBe(true);
    expect(await eventsOf()).toHaveLength(before);
  });

  it("the same form saved twice is one order and one event", async () => {
    const before = (await eventsOf()).length;
    const request_key = crypto.randomUUID();
    await order(token, { request_key });
    await order(token, { request_key });
    expect(await eventsOf()).toHaveLength(before + 1);
  });

  it("a draft order makes an event too", async () => {
    const before = (await eventsOf()).length;
    await callTool("add_to_draft", { customer: "Lahore Mart", items: [{ product: "Black Tea 950g", quantity: 1 }] }, token);
    expect((await callTool("submit_draft", { order_date: "2026-11-21" }, token)).result?.isError).toBeUndefined();
    expect((await eventsOf()).slice(before)).toMatchObject([{ name: "order.created", data: { customer: "Lahore Mart" } }]);
    expect(queued).toContainEqual(expect.objectContaining({ kind: "publish" }));
  });

  it("min_total leaves small orders out", async () => {
    const { cursor } = (await poll({ cursor: null })).result!;
    await order(token, { items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    await order(token, { items: [{ product: "Basmati Rice 5kg", quantity: 40 }] });
    const big = (await poll({ cursor, arguments: { min_total: 100 } })).result!.events;
    expect(big).toHaveLength(1);
    expect(big[0].data.total).toBeGreaterThanOrEqual(100);
  });

  it("pages with hasMore, and never skips or repeats", async () => {
    const { cursor } = (await poll({ cursor: null })).result!;
    for (let i = 0; i < 3; i++) await order();
    const one = (await poll({ cursor, maxEvents: 2 })).result!;
    expect(one).toMatchObject({ hasMore: true });
    const two = (await poll({ cursor: one.cursor, maxEvents: 2 })).result!;
    expect(two).toMatchObject({ hasMore: false });
    const numbers = [...one.events, ...two.events].map((e) => e.data.order_no);
    expect(new Set(numbers).size).toBe(3);
  });

  it("refuses an unknown event, bad arguments and a made-up cursor", async () => {
    expect((await poll({ name: "order.deleted", cursor: null })).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await poll({ cursor: null, arguments: { company: "x" } })).error).toMatchObject({ code: -32602 });
    expect((await poll({ name: "sales.threshold_reached", cursor: null, arguments: { min_total: 1 } })).error).toMatchObject({ code: -32602 });
    expect((await poll({ cursor: "e1.abc" })).error).toMatchObject({ code: -32602 });
  });
});

describe("sales.threshold_reached", () => {
  const setThreshold = (n: number) => testQuery("UPDATE company_settings SET sales_threshold = $2 WHERE org_id = $1", [user.personalOrgId, n]);
  const monthTotal = async (month: string) =>
    Number((await testQuery(
      "SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS t FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2",
      [user.personalOrgId, month],
    ))[0]!.t);

  it("is sent once, when an order takes the month over the threshold", async () => {
    const month = "2026-07";
    await setThreshold((await monthTotal(month)) + 20); // one rice bag (13.75) stays under, five go over
    const { cursor } = (await poll({ name: "sales.threshold_reached", cursor: null })).result!;
    await order(token, { order_date: `${month}-15`, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }); // still under
    expect((await poll({ name: "sales.threshold_reached", cursor })).result!.events).toEqual([]);
    await order(token, { order_date: `${month}-16`, items: [{ product: "Basmati Rice 5kg", quantity: 5 }] }); // over
    await order(token, { order_date: `${month}-17` }); // further over: no second event
    const events = (await poll({ name: "sales.threshold_reached", cursor })).result!.events;
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ month, threshold: expect.any(Number), currency: "USD" });
    expect(events[0].data.total).toBeGreaterThanOrEqual(events[0].data.threshold);
  });

  it("is sent again when the target is raised mid-month and the new one is reached", async () => {
    const month = "2026-06";
    const start = await monthTotal(month);
    await setThreshold(start + 20);
    const { cursor } = (await poll({ name: "sales.threshold_reached", cursor: null })).result!;
    await order(token, { order_date: `${month}-10`, items: [{ product: "Basmati Rice 5kg", quantity: 2 }] }); // first target
    await setThreshold(start + 100); // raised
    await order(token, { order_date: `${month}-11`, items: [{ product: "Basmati Rice 5kg", quantity: 2 }] }); // still under the new one
    await order(token, { order_date: `${month}-12`, items: [{ product: "Basmati Rice 5kg", quantity: 6 }] }); // new one reached
    await order(token, { order_date: `${month}-13`, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }); // nothing new
    const events = (await poll({ name: "sales.threshold_reached", cursor })).result!.events;
    expect(events.map((e: { data: { threshold: number } }) => e.data.threshold)).toEqual([start + 20, start + 100].map((n) => Math.round(n * 100) / 100));
  });

  it("is not sent with no threshold, or for a month that was over it already", async () => {
    const before = (await eventsOf()).length;
    await order(token, { order_date: "2026-08-10" }); // threshold 0 = off
    await setThreshold(1); // every month is far over 1 already
    await order(token, { order_date: "2026-08-11" });
    expect((await eventsOf()).slice(before).map((e) => e.name)).toEqual(["order.created", "order.created"]);
  });
});

describe("list_recent_events, for apps without the extension", () => {
  it("shows the same events, and a cursor for only newer ones", async () => {
    const saved = (await order()).result!.structuredContent!;
    const reply = await callTool("list_recent_events", { limit: 5 }, token);
    const { events, cursor } = reply.result!.structuredContent as { events: { data: { order_no: string } }[]; cursor: string };
    expect(events.at(-1)!.data.order_no).toBe(saved.order_no);
    expect(textOf(reply)).toContain('for "Karachi Foods"');
    expect((await callTool("list_recent_events", { after: cursor }, token)).result!.structuredContent).toMatchObject({ events: [] });
    await order();
    expect(((await callTool("list_recent_events", { after: cursor }, token)).result!.structuredContent as { events: unknown[] }).events).toHaveLength(1);
    expect((await callTool("list_recent_events", { after: "nope" }, token)).result?.isError).toBe(true);
  });
});

describe("companies stay apart", () => {
  it("another company polls and lists none of these events, even from cursor 0", async () => {
    await order();
    const { user: other, token: otherToken } = await newSignedInUser("Faraz");
    expect((await poll({ cursor: "e1.0" }, otherToken)).result!.events).toEqual([]);
    expect((await poll({ name: "sales.threshold_reached", cursor: "e1.0" }, otherToken)).result!.events).toEqual([]);
    expect((await callTool("list_recent_events", {}, otherToken)).result!.structuredContent).toMatchObject({ events: [] });
    expect(await eventsOf(other.personalOrgId)).toEqual([]);
  });

  it("a webhook gets only its own company's events", async () => {
    const { user: other, token: otherToken } = await newSignedInUser("Gul");
    await testQuery("SELECT copy_demo_data($1)", [other.personalOrgId]);
    expect((await subscribe({ delivery: { mode: "webhook", url: "https://other.example.com/hook", secret: SECRET } }, otherToken)).error).toBeUndefined();
    await order(); // in OUR company
    await drain();
    expect(eventPosts()).toEqual([]);
    await order(otherToken);
    await drain();
    expect(eventPosts().map((p) => p.url)).toEqual(["https://other.example.com/hook"]);
  });

  it("a dedicated company's events live in its own database", async () => {
    const boss = await createUser("Hamid");
    await makeDedicated(boss.personalOrgId);
    await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [boss.personalOrgId]);
    const bossToken = await connect(boss);
    const { cursor } = (await poll({ cursor: null }, bossToken)).result!;
    await order(bossToken);
    expect((await poll({ cursor }, bossToken)).result!.events).toHaveLength(1);
    expect(await eventsOf(boss.personalOrgId)).toEqual([]);
    expect(await testQueryIn("enterprise", "SELECT name FROM events WHERE org_id = $1", [boss.personalOrgId])).toEqual([{ name: "order.created" }]);
  });
});

describe("webhooks", () => {
  it("checks the URL with a signed challenge, then sends each event once, signed", async () => {
    const reply = await subscribe({ ttlMs: 60 * 60 * 1000 });
    expect(reply.result).toMatchObject({ id: expect.stringMatching(/^sub_[0-9a-f]{32}$/), cursor: null, truncated: false });
    const refreshBefore = Date.parse(reply.result!.refreshBefore);
    expect(refreshBefore - Date.now()).toBeGreaterThan(59 * 60 * 1000);
    expect(refreshBefore - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
    const [check] = posts;
    expect(check!.body).toEqual({ type: "verification", challenge: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(check!.headers["webhook-id"]).toMatch(/^msg_verification_/);

    const saved = (await order()).result!.structuredContent!;
    expect(eventPosts()).toEqual([]); // not inside create_order
    await drain();
    const [post] = eventPosts();
    expect(post).toMatchObject({ url: HOOK, redirect: "manual", body: { name: "order.created", data: { order_no: saved.order_no }, cursor: null } });
    expect(post!.headers).toMatchObject({ "content-type": "application/json", "webhook-id": post!.body.eventId, "x-mcp-subscription-id": reply.result!.id });
    const expected = await sign([SECRET_BYTES], post!.headers["webhook-id"]!, Number(post!.headers["webhook-timestamp"]), post!.raw);
    expect(post!.headers["webhook-signature"]).toBe(expected);
    expect(Math.abs(Number(post!.headers["webhook-timestamp"]) - Date.now() / 1000)).toBeLessThan(60);
  });

  it("a message that comes twice sends nothing twice", async () => {
    await subscribe();
    await order();
    // The publish message twice: the second finds nothing new.
    const publish = queued.find((m) => m.kind === "publish")!;
    queued.push(publish);
    await drain(1);
    const deliveries = queued.filter((m) => m.kind === "deliver");
    expect(deliveries).toHaveLength(1);
    // The delivery twice: one POST.
    queued.push(deliveries[0]!);
    await drain();
    expect(eventPosts()).toHaveLength(1);
  });

  it("subscribing again refreshes the same subscription, with no second check", async () => {
    const one = (await subscribe()).result!;
    const two = (await subscribe()).result!;
    expect(two.id).toBe(one.id);
    expect(posts.filter((p) => p.body.type === "verification")).toHaveLength(1);
    await order();
    await drain();
    expect(eventPosts()).toHaveLength(1);
  });

  it("a URL that fails the check is not saved", async () => {
    verify = () => Response.json({ challenge: "wrong" });
    expect((await subscribe()).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    verify = () => new Response("nope", { status: 500 });
    expect((await subscribe()).error).toMatchObject({ code: -32027, data: { reason: "http_5xx" } });
    verify = () => new Response(null, { status: 302, headers: { location: "https://hooks.example.com/elsewhere" } });
    expect((await subscribe()).error).toMatchObject({ code: -32027, data: { reason: "redirect" } });
    await order();
    await drain();
    expect(eventPosts()).toEqual([]);
  });

  it.each([
    ["http", "http://hooks.example.com/x"],
    ["loopback", "https://127.0.0.1/x"],
    ["private", "https://10.1.2.3/x"],
    ["cloud metadata", "https://169.254.169.254/latest"],
    ["IPv6 loopback", "https://[::1]/x"],
    ["IPv4 inside IPv6", "https://[::ffff:192.168.0.1]/x"],
    ["localhost", "https://localhost/x"],
    ["internal name", "https://db.internal/x"],
    ["a name that points inside", "https://sneaky.example.com/x"],
    ["a name with no address", "https://nowhere.example.com/x"],
    ["a password in it", "https://me:pw@hooks.example.com/x"],
    ["another port", "https://hooks.example.com:8443/x"],
  ])("refuses a %s URL, and never calls it", async (_what, url) => {
    expect((await subscribe({ delivery: { mode: "webhook", url, secret: SECRET } })).error).toMatchObject({ code: -32602 });
    expect(posts).toEqual([]);
  });

  it("refuses a bad secret, an unknown event and another delivery mode", async () => {
    for (const secret of ["whsec_short", "secret", `whsec_${btoa("x".repeat(100))}`]) {
      expect((await subscribe({ delivery: { mode: "webhook", url: HOOK, secret } })).error, secret).toMatchObject({ code: -32602 });
    }
    expect((await subscribe({ name: "order.deleted" })).error).toMatchObject({ code: -32023 });
    expect((await subscribe({ delivery: { mode: "push", url: HOOK, secret: SECRET } })).error).toMatchObject({ code: -32602 });
    expect(posts).toEqual([]);
  });

  it("an address that turns private later is not called", async () => {
    await subscribe();
    dns.set("hooks.example.com", "10.0.0.7");
    await order();
    expect(await drain()).toMatchObject({ again: 0 });
    expect(eventPosts()).toEqual([]);
  });

  it("tries again after a failure or a redirect, but not after 410 or 413", async () => {
    await subscribe();
    for (const [status, again] of [[500, 1], [302, 1], [410, 0], [413, 0]] as const) {
      answer = () => new Response(null, { status, headers: status === 302 ? { location: "https://169.254.169.254/" } : {} });
      posts = [];
      await order();
      expect((await drain(2)).again, String(status)).toBe(again); // round 1 publishes, round 2 delivers
      expect(eventPosts().map((p) => p.url)).toEqual([HOOK]); // the redirect was not followed
      queued = [];
    }
  });

  it("a subscriber removed from the company gets nothing, and the subscription goes", async () => {
    const member = await createUser("Iqra");
    await addMember(user.personalOrgId, member.userId, "member");
    const memberToken = await connect(member, user.personalOrgId);
    const { id } = (await subscribe({}, memberToken)).result!;
    await order();
    await removeMember(user.personalOrgId, member.userId);
    await drain();
    expect(eventPosts()).toEqual([]);
    expect(await companyEventsOf({ orgId: user.personalOrgId }).get(id)).toBeNull();
  });

  it("each person sees only their own subscriptions: a colleague cannot remove mine", async () => {
    const colleague = await createUser("Javed");
    await addMember(user.personalOrgId, colleague.userId, "admin");
    const colleagueToken = await connect(colleague, user.personalOrgId);
    await subscribe();
    expect((await send("events/unsubscribe", { name: "order.created", delivery: { url: HOOK } }, colleagueToken)).error).toBeUndefined();
    await order();
    await drain();
    expect(eventPosts()).toHaveLength(1);
  });

  it("a delivery message naming someone else cannot use my subscription", async () => {
    const colleague = await createUser("Kamran");
    await addMember(user.personalOrgId, colleague.userId, "member");
    await subscribe();
    await order();
    await drain(1);
    const [real] = queued.filter((m) => m.kind === "deliver");
    queued = [{ ...real!, tenant: { ...real!.tenant, userId: colleague.userId } } as EventMessage];
    await drain();
    expect(eventPosts()).toEqual([]);
  });

  it("unsubscribing stops deliveries, and doing it twice is fine", async () => {
    await subscribe();
    for (let i = 0; i < 2; i++) expect((await send("events/unsubscribe", { name: "order.created", delivery: { url: HOOK } })).result).toBeDefined();
    await order();
    await drain();
    expect(eventPosts()).toEqual([]);
  });

  it("min_total works for webhooks too", async () => {
    await subscribe({ arguments: { min_total: 100 } });
    await order(token, { items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    await order(token, { items: [{ product: "Basmati Rice 5kg", quantity: 40 }] });
    await drain();
    expect(eventPosts().map((p) => p.body.data.total >= 100)).toEqual([true]);
  });

  it("at most 20 subscriptions a person", async () => {
    for (let i = 0; i < 20; i++) {
      await runInDurableObject(userStateOf({ orgId: user.personalOrgId, userId: user.userId }), (_o, state) => state.storage.kv.delete("writes"));
      expect((await subscribe({ arguments: { min_total: i } })).error, String(i)).toBeUndefined();
    }
    expect((await subscribe({ arguments: { min_total: 99 } })).error).toMatchObject({ code: -32025, data: { limit: "subscriptions", max: 20 } });
  });

  it("the 5-minute sweep sends events that never reached the queue", async () => {
    await subscribe();
    vi.mocked(env.EVENTS.send).mockRejectedValueOnce(new Error("queue down"));
    expect((await order()).result?.isError).toBeUndefined(); // the order is saved anyway
    expect(queued).toEqual([]);
    expect(await runDurableObjectAlarm(companyEventsOf({ orgId: user.personalOrgId }))).toBe(true);
    expect(queued).toMatchObject([{ kind: "publish", tenant: { orgId: user.personalOrgId, userId: "service:events" } }]);
    await drain();
    expect(eventPosts()).toHaveLength(1);
  });
});

describe("the address check", () => {
  it.each(["10.0.0.1", "127.0.0.1", "0.0.0.0", "100.64.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.0.2.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2001:db8::1", "2002::1", "nonsense", "1.2.3"])("%s is not public", (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });
  it.each(["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"])("%s is public", (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
});
