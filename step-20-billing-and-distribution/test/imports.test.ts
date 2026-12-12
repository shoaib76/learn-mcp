import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCsv } from "../src/csv";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { orderNumber } from "../src/orders";
import { userStateOf } from "../src/user-state";
import { addMember, callTool, connect, createUser, makeDedicated, newSignedInUser, removeMember, setRole, textOf, type McpReply, type TestUser, confirmTool } from "./helpers";
import { testQuery, testQueryIn, type TestDb } from "./setup";

// Step 12: bulk imports through a queue. In most tests the queue is replaced by a list
// (`sent`), and each test delivers the messages itself: once, twice, or too late.

const QUEUE = "learn-mcp-step-20-order-imports";
const DLQ = `${QUEUE}-dlq`;
const HEADER = "customer,order_date,product,quantity";
const GOOD = "Karachi Foods,2026-11-03,Basmati Rice 5kg,10";

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

let user: TestUser;
let token: string;
let sent: ImportMessage[] = [];
let day = 0;

/** A CSV with `count` good rows. Each call uses another quantity, so no two files are the same. */
const goodFile = (count: number) => [HEADER, ...Array.from({ length: count }, (_, i) => `Karachi Foods,2026-10-0${1 + (i % 9)},Basmati Rice 5kg,${1 + ++day}`)].join("\n");
const start = (csv: string, t = token) => confirmTool("bulk_import_orders", { csv }, t);
const status = async (id?: string, t = token) => structured(await callTool("get_import_status", id ? { import_id: id } : {}, t));
const orders = async (orgId = user.personalOrgId, db: TestDb = "shared") =>
  Number((await testQueryIn(db, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0]?.n);

/** Delivers messages to the Worker, the way Cloudflare does, and tells which were acknowledged and which go again. */
async function deliver(bodies: unknown[], queue = QUEUE) {
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks, again: result.retryMessages.map((m) => m.msgId) };
}

beforeAll(async () => {
  ({ user, token } = await newSignedInUser("Imran"));
  await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
});

beforeEach(async () => {
  sent = [];
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const message of messages) sent.push(message.body as ImportMessage);
    return undefined as never;
  });
  // A fresh write limit for every test.
  const { runInDurableObject } = await import("cloudflare:test");
  await runInDurableObject(userStateOf({ orgId: user.personalOrgId, userId: user.userId }), (_o, state) => state.storage.kv.delete("writes"));
});
afterEach(() => vi.restoreAllMocks());

describe("reading CSV", () => {
  it("understands quotes, commas, line ends, blank lines and Excel's invisible mark", () => {
    expect(parseCsv('﻿a,b\r\n"x, ""y""", z \r\n\r\n"two\nlines",q')).toEqual([
      { line: 1, cells: ["a", "b"] },
      { line: 2, cells: ['x, "y"', "z"] },
      { line: 4, cells: ["two\nlines", "q"] },
    ]);
  });
  it("notices a quote that never closes", () => expect(parseCsv('a,"b')).toBeUndefined());
});

describe("order numbers", () => {
  it("go on after 9999", () => expect([245, 9999, 10000].map(orderNumber)).toEqual(["SO-0245", "SO-9999", "SO-10000"]));
});

describe("bulk_import_orders: starting", () => {
  it("answers at once: nothing is saved yet, and messages of 50 rows are on the queue, each with the tenant envelope", async () => {
    const before = await orders();
    const reply = await start(goodFile(120));
    expect(isError(reply)).toBe(false);
    expect(structured(reply)).toMatchObject({ rows_total: 120, already_imported: false });
    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const m of sent) expect(m.tenant).toEqual({ orgId: user.personalOrgId, userId: user.userId, requestId: expect.any(String) });
    expect(sent[0]!.rows[0]!.line).toBe(2);
    expect(await orders()).toBe(before);
    expect(await status()).toMatchObject({ import_id: structured(reply).import_id, status: "running", finished: false, rows_done: 0, rows_left: 120 });
  });

  it.each([
    ["a missing column", "customer,product,quantity\na,b,1", "order_date"],
    ["an unknown column", `${HEADER},colour\na,b,c,d,e`, "colour"],
    ["a column twice", `${HEADER},product\na,b,c,d,e`, "each once"],
    ["semicolons", "customer;order_date;product;quantity\na;b;c;d", "commas"],
    ["no rows", HEADER, "no rows"],
    ["an open quote", `${HEADER}\n"Karachi`, "never closed"],
    ["a control character", `${HEADER}\nKarachi\u0000,x,y,1`, "do not belong"],
    ["too many rows", [HEADER, ...Array(501).fill("a,b,c,1")].join("\n"), "at most 500"],
    ["too many bytes", `${HEADER}\n${"é".repeat(30_000)}`, "too big"],
  ])("refuses a file with %s, and saves nothing", async (_what, csv, words) => {
    const [before] = await testQuery("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [user.personalOrgId]);
    const reply = await start(csv);
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain(words);
    const [after] = await testQuery("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [user.personalOrgId]);
    expect([after?.n, sent.length]).toEqual([before?.n, 0]);
  });

  it("the largest file it accepts fits in the queue's limits", async () => {
    // Quotes become \" in JSON, so this is the worst case for size: 49 KB of them, in 50 rows.
    const cell = `"${'""'.repeat(480)}"`;
    const reply = await start([HEADER, ...Array(50).fill(`${cell},x,y,1`)].join("\n"));
    expect(isError(reply)).toBe(false);
    const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    for (const m of sent) expect(size(m)).toBeLessThan(127_000);
    sent = [];
    await start([HEADER, ...Array.from({ length: 500 }, (_, i) => `"${'""'.repeat(40)}",${i},y,1`)].join("\n"));
    expect(sent.reduce((sum, m) => sum + size(m), 0)).toBeLessThan(250_000);
  });

  it("only an admin may import", async () => {
    const member = await createUser("Member");
    await addMember(user.personalOrgId, member.userId, "member");
    const reply = await start(goodFile(1), await connect(member, user.personalOrgId));
    expect(textOf(reply)).toContain("403");
    expect(sent).toEqual([]);
  });

  it("the same file twice starts one import, even at the same moment", async () => {
    const csv = goodFile(2);
    const replies = (await Promise.all([start(csv), start(`${csv}\r\n\r\n`.replace(/\n/g, "\r\n"))])).map(structured);
    expect(replies.map((r) => r.already_imported).sort()).toEqual([false, true]);
    expect(replies[0]!.import_id).toBe(replies[1]!.import_id);
    expect(sent).toHaveLength(1);
    await deliver(sent);
    expect(structured(await start(csv)).already_imported).toBe(true);
  });

  it("a file that was only partly saved may be sent again: what is missing is saved, and nothing twice", async () => {
    const before = await orders();
    const csv = goodFile(100);
    await start(csv);
    await deliver([sent[1]]);
    await deliver([sent[0]], DLQ);
    expect(await status()).toMatchObject({ status: "finished", rows_done: 50, rows_failed: 50 });
    sent = [];
    expect(structured(await start(csv)).already_imported).toBe(false);
    await deliver(sent);
    expect(await status()).toMatchObject({ status: "finished", rows_done: 100, rows_failed: 0 });
    expect(await orders()).toBe(before + 100);
  });

  it("another admin can finish the import of a colleague who was removed", async () => {
    const colleague = await createUser("Leaver");
    await addMember(user.personalOrgId, colleague.userId, "admin");
    const csv = goodFile(60);
    await start(csv, await connect(colleague, user.personalOrgId));
    const before = await orders();
    await deliver([sent[0]]);
    expect(textOf(await start(csv))).toContain("being imported right now");
    await removeMember(user.personalOrgId, colleague.userId);
    await deliver([sent[1]]);
    expect(await orders()).toBe(before + 50);
    sent = [];
    expect(structured(await start(csv)).already_imported).toBe(false);
    await deliver(sent);
    expect(await orders()).toBe(before + 60);
    expect(await status()).toMatchObject({ status: "finished", rows_done: 60 });
  });

  it("when the queue cannot be reached, the import is marked failed and can be started again", async () => {
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValueOnce(new Error("queue down"));
    const csv = goodFile(1);
    const reply = await start(csv);
    expect(isError(reply)).toBe(true);
    expect(await status()).toMatchObject({ status: "failed", finished: true, rows_done: 0 });
    expect(structured(await start(csv)).already_imported).toBe(false);
  });

  it("an import whose messages were lost is shown as failed after a day, and does not block the file", async () => {
    const csv = goodFile(1);
    const { import_id } = structured(await start(csv));
    await testQuery("UPDATE imports SET updated_at = now() - interval '26 hours' WHERE import_id = $1::uuid", [import_id]);
    expect(await status(import_id)).toMatchObject({ status: "failed", finished: true, rows_left: 1 });
    expect(structured(await start(csv)).already_imported).toBe(false);
  });
});

describe("the consumer", () => {
  it("saves the good rows as orders and reports the bad ones", async () => {
    const before = await orders();
    const csv = [
      "Product, Customer ,quantity,order date,unit_price",
      "Basmati Rice 5kg,karachi foods,7,2024-03-05,9.99", //            2 good, with the price paid then
      "BLACK TEA 950G,orders@karachifoods.example,3,2024-03-06,", //    3 good, by email, today's price
      "Basmati Rice 5kg,Nobody Ltd,1,2024-03-06,", //                   4
      "Unicorn Dust,Karachi Foods,1,2024-03-06,", //                    5
      "Basmati Rice 5kg,Karachi Foods,0,2024-03-06,", //                6
      "Basmati Rice 5kg,Karachi Foods,1.5,2024-03-06,", //              7
      "Basmati Rice 5kg,Karachi Foods,1,2024-02-30,", //                8
      "Basmati Rice 5kg,Karachi Foods,1,2999-01-01,", //                9
      "Basmati Rice 5kg,Karachi Foods,1,2024-03-06,cheap", //          10
      "Basmati Rice 5kg,Karachi Foods,1", //                           11
      ",Karachi Foods,1,2024-03-06,", //                               12
      "Basmati Rice 5kg,,1,2024-03-06,", //                            13
      "Basmati Rice 5kg,Nobody Ltd,2,2024-03-06,", //                  14
    ].join("\n");
    const { import_id } = structured(await start(csv));
    expect(await deliver(sent)).toEqual({ acked: ["m0"], again: [] });
    const s = await status(import_id);
    expect(s).toMatchObject({ status: "finished", finished: true, rows_total: 13, rows_done: 2, rows_failed: 11, rows_left: 0 });
    expect(await orders()).toBe(before + 2);
    // The same problem in two rows is one entry.
    expect(s.problems[0]).toEqual({ problem: 'No customer called "Nobody Ltd"', count: 2, rows: [4, 14] });
    expect(s.problems.map((p: any) => p.rows[0]).sort((x: number, y: number) => x - y)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]); // any: the tool's own shape

    const saved = await testQuery(
      `SELECT o.order_no, o.order_date::text AS order_date, p.name, i.quantity, i.unit_price::float8 AS price, p.list_price::float8 AS list
         FROM orders o JOIN order_items i USING (org_id, order_id) JOIN products p USING (org_id, product_id)
        WHERE o.org_id = $1 AND o.order_no IN (SELECT order_no FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid) ORDER BY o.order_no`,
      [user.personalOrgId, import_id],
    );
    expect(saved).toMatchObject([
      { order_date: "2024-03-05", name: "Basmati Rice 5kg", quantity: 7, price: 9.99 },
      { order_date: "2024-03-06", name: "Black Tea 950g", quantity: 3 },
    ]);
    expect(saved[1]!.price).toBe(saved[1]!.list);
    // The numbers follow on, and the normal tools see the orders.
    expect(Number(String(saved[1]!.order_no).slice(3)) - Number(String(saved[0]!.order_no).slice(3))).toBe(1);
    expect(structured(await callTool("get_order", { order_no: saved[0]!.order_no }, token)).total).toBe(69.93);
  });

  it("the same message twice, or at the same moment, never makes an order twice", async () => {
    const before = await orders();
    await start(goodFile(60));
    await Promise.all([deliver([sent[1]]), deliver(sent), deliver([sent[0]])]);
    await deliver(sent);
    expect(await orders()).toBe(before + 60);
    expect(await status()).toMatchObject({ status: "finished", rows_done: 60, rows_failed: 0 });
  });

  it("messages may arrive in any order, and the last one finishes the import", async () => {
    await start(goodFile(101));
    // Each of these two comes twice while the import still runs. The second copy is simply acknowledged.
    for (const i of [2, 0, 2, 0]) expect(await deliver([sent[i]])).toEqual({ acked: ["m0"], again: [] });
    expect(await status()).toMatchObject({ status: "running", rows_done: 51, rows_left: 50 });
    await deliver([sent[1]]);
    expect(await status()).toMatchObject({ status: "finished", rows_done: 101 });
  });

  it("an order made in the chat during an import gets its own number", async () => {
    await start(goodFile(5));
    const [reply] = await Promise.all([callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }, token), deliver(sent)]);
    expect(isError(reply)).toBe(false);
    expect(await status()).toMatchObject({ rows_done: 5 });
  });

  it("tries again when the database fails, saves nothing by halves, and lets the other messages through", async () => {
    const before = await orders();
    await start(goodFile(55));
    // A company whose own database is missing from the server's list: it must never end up in the shared one.
    const broken = await createUser("Broken");
    await makeDedicated(broken.personalOrgId, "NO_SUCH_DATABASE");
    const bad: ImportMessage = { ...sent[0]!, tenant: { ...sent[0]!.tenant, orgId: broken.personalOrgId, userId: broken.userId } };
    expect(await deliver([bad, sent[1]])).toEqual({ acked: ["m1"], again: ["m0"] });
    expect(await orders()).toBe(before + 5);

    // A failure in the middle of a message, after its orders are written: all of it is undone.
    await testQuery("ALTER TABLE import_rows ADD CONSTRAINT test_break CHECK (org_id <> '" + user.personalOrgId + "') NOT VALID", []);
    try {
      expect(await deliver([sent[0]])).toEqual({ acked: [], again: ["m0"] });
    } finally {
      await testQuery("ALTER TABLE import_rows DROP CONSTRAINT test_break", []);
    }
    expect(await orders()).toBe(before + 5);
    expect(await deliver([sent[0]])).toEqual({ acked: ["m0"], again: [] });
    expect(await orders()).toBe(before + 55);
  });

  it("drops a message it cannot read: trying again would not help", async () => {
    expect(await deliver(["hello", { importId: "x" }, null])).toEqual({ acked: ["m0", "m1", "m2"], again: [] });
  });
});

describe("the dead-letter queue", () => {
  it("marks the rows failed, so the import still finishes; rows that were saved stay saved", async () => {
    const before = await orders();
    await start(goodFile(55));
    await deliver([sent[1]]);
    expect(await deliver([sent[0], sent[1]], DLQ)).toEqual({ acked: ["m0", "m1"], again: [] });
    const s = await status();
    expect(s).toMatchObject({ status: "finished", rows_done: 5, rows_failed: 50, rows_left: 0 });
    expect(s.problems).toEqual([{ problem: expect.stringContaining("several times"), count: 50, rows: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }]);
    // A late copy on the normal queue changes nothing any more.
    await deliver(sent);
    expect(await orders()).toBe(before + 5);
  });
});

describe("authority at run time", () => {
  /** A second admin of the same company, with an import of three messages, one of them already done. */
  async function halfDone() {
    const admin = await createUser("Second");
    await addMember(user.personalOrgId, admin.userId, "admin");
    const theirs = await connect(admin, user.personalOrgId);
    const { import_id } = structured(await start(goodFile(120), theirs));
    await deliver([sent[0]]);
    const mine = [...sent];
    return { admin, theirs, import_id, rest: mine.slice(1), before: await orders() };
  }

  it("removed mid-import: the remaining batches are refused instead of written", async () => {
    const { admin, import_id, rest, before } = await halfDone();
    await removeMember(user.personalOrgId, admin.userId);
    // Acknowledged, not tried again: the answer would be the same.
    expect(await deliver(rest)).toEqual({ acked: ["m0", "m1"], again: [] });
    expect(await orders()).toBe(before);
    const [row] = await testQuery("SELECT status, reason FROM imports WHERE import_id = $1::uuid", [import_id]);
    expect(row).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer a member") });
    // Added again later: an import that was refused does not start again by itself.
    await addMember(user.personalOrgId, admin.userId, "admin");
    await deliver(rest);
    await deliver(rest, DLQ);
    expect(await orders()).toBe(before);
    const s = await status(import_id, await connect(admin, user.personalOrgId));
    expect(s).toMatchObject({ status: "refused", finished: true, rows_done: 50, rows_failed: 0, rows_left: 70 });
  });

  it("demoted mid-import: refused too, and they can see why", async () => {
    const { admin, theirs, import_id, rest, before } = await halfDone();
    await setRole(user.personalOrgId, admin.userId, "member");
    await deliver(rest);
    expect(await orders()).toBe(before);
    expect(await status(import_id, theirs)).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer an admin"), rows_done: 50, rows_left: 70 });
  });

  it("removed on the dedicated tier: the refusal is written in that company's own database", async () => {
    const boss = await createUser("Boss");
    await makeDedicated(boss.personalOrgId);
    await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [boss.personalOrgId]);
    const { import_id } = structured(await start(goodFile(2), await connect(boss)));
    await removeMember(boss.personalOrgId, boss.userId);
    await deliver(sent);
    expect(await orders(boss.personalOrgId, "enterprise")).toBe(244);
    const [row] = await testQueryIn("enterprise", "SELECT status FROM imports WHERE import_id = $1::uuid", [import_id]);
    expect(row?.status).toBe("refused");
    expect(await testQuery("SELECT 1 FROM imports WHERE import_id = $1::uuid", [import_id])).toEqual([]);
  });
});

describe("companies stay apart", () => {
  let other: TestUser;
  let otherToken: string;
  beforeAll(async () => {
    ({ user: other, token: otherToken } = await newSignedInUser("Omar"));
    await testQuery("SELECT copy_demo_data($1)", [other.personalOrgId]);
    await testQuery("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, 'Omega Secret', 'omega@secret.example', 'x')", [other.personalOrgId]);
  });

  it("a message cannot write one company's import into another company", async () => {
    await start(goodFile(3));
    const [mine, theirs] = [await orders(), await orders(other.personalOrgId)];
    const forged = [
      // My import, but another company and its admin.
      { ...sent[0]!, tenant: { ...sent[0]!.tenant, orgId: other.personalOrgId, userId: other.userId } },
      // My import and me, but another company.
      { ...sent[0]!, tenant: { ...sent[0]!.tenant, orgId: other.personalOrgId } },
      // My company, but a person who is not in it.
      { ...sent[0]!, tenant: { ...sent[0]!.tenant, userId: other.userId } },
      // An import that does not exist.
      { ...sent[0]!, importId: crypto.randomUUID() },
    ];
    for (const queue of [QUEUE, DLQ]) await deliver(forged, queue);
    expect([await orders(), await orders(other.personalOrgId)]).toEqual([mine, theirs]);
    // And none of that harmed the real import.
    expect(await status()).toMatchObject({ status: "running", rows_left: 3 });
    await deliver(sent);
    expect(await status()).toMatchObject({ status: "finished", rows_done: 3 });
  });

  it("another company's customer is the same 'no customer' as a made-up one", async () => {
    await start(`${HEADER}\nOmega Secret,2026-11-03,Basmati Rice 5kg,1\nMade Up,2026-11-03,Basmati Rice 5kg,1`);
    await deliver(sent);
    expect((await status()).problems.map((p: any) => p.problem)).toEqual(['No customer called "Omega Secret"', 'No customer called "Made Up"']); // any: the tool's own shape
  });

  it("the same file in two companies is two imports", async () => {
    const csv = goodFile(1);
    await start(csv);
    expect(structured(await start(csv, otherToken)).already_imported).toBe(false);
    await deliver(sent);
    expect(await status(undefined, otherToken)).toMatchObject({ status: "finished", rows_done: 1 });
  });

  it("get_import_status shows only the user's own imports: not another company's, not a colleague's", async () => {
    const { import_id } = structured(await start(goodFile(1)));
    const colleague = await createUser("Colleague");
    await addMember(user.personalOrgId, colleague.userId, "admin");
    const colleagues = await connect(colleague, user.personalOrgId);
    const madeUp = crypto.randomUUID();
    for (const t of [otherToken, colleagues]) {
      const real = textOf(await callTool("get_import_status", { import_id }, t));
      const fake = textOf(await callTool("get_import_status", { import_id: madeUp }, t));
      expect(real.replace(import_id, "#")).toBe(fake.replace(madeUp, "#"));
    }
    expect(textOf(await callTool("get_import_status", {}, colleagues))).toContain("not imported any orders yet");
  });
});

describe("get_import_status with many problems", () => {
  it("stays small", async () => {
    await start([HEADER, ...Array.from({ length: 500 }, (_, i) => `Stranger ${i},2026-11-03,Basmati Rice 5kg,1`)].join("\n"));
    await deliver(sent);
    const reply = await callTool("get_import_status", {}, token);
    expect(structured(reply)).toMatchObject({ rows_failed: 500, more_problems: 490 });
    expect(structured(reply).problems).toHaveLength(10);
    expect(JSON.stringify(reply).length).toBeLessThan(4_000);
  });
});

describe("the real (local) queue, from end to end", () => {
  it("imports without any help from the test", { timeout: 20_000 }, async () => {
    vi.restoreAllMocks();
    const { import_id } = structured(await start(`${HEADER}\n${GOOD}\nNobody,2026-11-03,Basmati Rice 5kg,1`));
    await vi.waitUntil(async () => (await status(import_id)).finished, { timeout: 15_000, interval: 300 });
    expect(await status(import_id)).toMatchObject({ status: "finished", rows_done: 1, rows_failed: 1 });
  });
});
