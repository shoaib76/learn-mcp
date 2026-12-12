import { introspectWorkflow, runInDurableObject, type WorkflowInstanceIntrospector, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_EVENT } from "../src/report-workflow";
import { makeReport, newestOrder, publishReport, readPage, saveReport, setStep, type Report, type Sums } from "../src/reports";
import { forTenant } from "../src/tenant";
import { userStateOf } from "../src/user-state";
import { addMember, callTool, connect, createUser, makeDedicated, newSignedInUser, removeMember, setRole, textOf, type McpReply, type TestUser, confirmTool } from "./helpers";
import { testDatabase, testQuery, testQueryIn } from "./setup";

// Step 13: yearly sales reports, made by a Workflow. The tests run the real Workflow, in
// Cloudflare's local copy of the engine.

const YEAR = 2026;
const PERIOD = { from: `${YEAR}-01`, to: `${YEAR}-12` };
const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

const INSERT_RUNNING = `INSERT INTO reports (org_id, report_id, user_id, first_month, last_month) VALUES ($1, $2::uuid, $3, '${YEAR}-01-01', '${YEAR}-12-01')`;

let user: TestUser;
let token: string;
let runs: WorkflowIntrospector;

const status = async (id: string, t = token) => structured(await callTool("get_report_status", { report_id: id }, t));
const approve = (id: string, t = token) => confirmTool("approve_report", { report_id: id }, t);
const rowOf = async (id: string, db: "shared" | "enterprise" = "shared") => (await testQueryIn(db, "SELECT * FROM reports WHERE report_id = $1::uuid", [id]))[0];
const until = (id: string, wanted: string, db: "shared" | "enterprise" = "shared") =>
  vi.waitUntil(async () => (await rowOf(id, db))?.status === wanted, { timeout: 15_000, interval: 50 });

/** Starts a report. Returns its id and its Workflow run. */
async function start(t = token, year = YEAR): Promise<{ id: string; run: WorkflowInstanceIntrospector }> {
  const reply = await callTool("start_sales_report", { year }, t);
  expect(isError(reply), textOf(reply)).toBe(false);
  return { id: structured(reply).report_id, run: (await runs.get()).at(-1)! };
}

/** Starts a report and waits until it is ready for approval. */
async function startAndWait(t = token) {
  const started = await start(t);
  await until(started.id, "waiting");
  return started;
}

/** A second person in the user's company. */
async function colleague(role: "admin" | "member") {
  const person = await createUser(`Colleague-${role}`);
  await addMember(user.personalOrgId, person.userId, role);
  return { person, token: await connect(person, user.personalOrgId) };
}

beforeAll(async () => {
  ({ user, token } = await newSignedInUser("Rabia"));
  await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
});

beforeEach(async () => {
  runs = await introspectWorkflow(env.SALES_REPORTS);
  await runs.modifyAll(async (m) => m.disableRetryDelays());
  // A fresh write limit, and no report that is still being made.
  await runInDurableObject(userStateOf({ orgId: user.personalOrgId, userId: user.userId }), (_o, state) => state.storage.kv.delete("writes"));
  await testQuery("UPDATE reports SET status = 'failed' WHERE org_id = $1 AND status IN ('running', 'confirming')", [user.personalOrgId]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runs.dispose();
});

describe("a report, from start to finish", () => {
  it("is started, waits, is approved and is published", async () => {
    const reply = await callTool("start_sales_report", { year: YEAR }, token);
    const id = structured(reply).report_id as string;
    expect(structured(reply)).toEqual({ report_id: id, year: YEAR, already_running: false });

    await until(id, "waiting");
    const waiting = await status(id);
    expect(waiting).toMatchObject({ status: "waiting", step: "Waiting for an admin to approve it", report: PERIOD });
    expect(await rowOf(id)).toMatchObject({ approved_by: null, published_at: null });

    expect(isError(await approve(id))).toBe(false);
    await until(id, "published");
    expect(await status(id)).toMatchObject({ status: "published", step: "Done", report: waiting.report });
    expect(await rowOf(id)).toMatchObject({ user_id: user.userId, approved_by: user.userId });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");

    // Approving it again is harmless.
    expect(structured(await approve(id))).toEqual({ report_id: id, already_published: true });
  });

  it("has the same numbers as the other tools", async () => {
    const { id } = await startAndWait();
    const report = (await status(id)).report as Report;
    const [sql] = await testQuery(
      `SELECT count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price)::float8 AS revenue
         FROM orders o JOIN order_items i USING (org_id, order_id)
        WHERE o.org_id = $1 AND extract(year FROM o.order_date) = $2`,
      [user.personalOrgId, YEAR],
    );
    expect(report).toMatchObject({ orders: sql?.orders, revenue: sql?.revenue });
    expect(report.months).toHaveLength(12);
    const sum = (list: number[]) => Math.round(list.reduce((a, b) => a + b, 0) * 100) / 100;
    expect(sum(report.months.map((m) => m.revenue))).toBe(report.revenue);
    expect(sum(report.months.map((m) => m.orders))).toBe(report.orders);
    const summary = structured(await callTool("get_sales_summary", { group_by: "customer", from: `${YEAR}-01-01`, to: `${YEAR}-12-31`, limit: 1 }, token));
    expect(summary.totals).toMatchObject({ orders: report.orders, revenue: report.revenue, average_order_value: report.average_order_value });
  });

  it("answers stay small enough for a model", async () => {
    const { id } = await startAndWait();
    expect(JSON.stringify(await callTool("get_report_status", { report_id: id }, token)).length).toBeLessThan(10_000);
  });

  it("a year without orders starts nothing", async () => {
    const reply = await callTool("start_sales_report", { year: 2001 }, token);
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("no orders in 2001");
    expect(await runs.get()).toHaveLength(0);
  });

  it("two calls at the same moment start one run", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    const replies = await Promise.all([1, 2].map(() => callTool("start_sales_report", { year: YEAR }, token)));
    const [a, b] = replies.map(structured);
    expect(a!.report_id).toBe(b!.report_id);
    expect([a!.already_running, b!.already_running].sort()).toEqual([false, true]);
    expect(env.SALES_REPORTS.create).toHaveBeenCalledTimes(1);
  });

  it("a run that cannot be started is marked failed", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValue(new Error("no"));
    expect(textOf(await callTool("start_sales_report", { year: YEAR }, token))).toContain("could not be started");
    expect(structured(await callTool("get_report_status", {}, token))).toMatchObject({ status: "failed" });
  });
});

describe("reading in pages", () => {
  it("pages of 7 orders give the same report as one big page", async () => {
    const read = (limit: number) =>
      forTenant(testDatabase, { orgId: user.personalOrgId }, async (query) => {
        const upTo = await newestOrder(query, user.personalOrgId);
        const pages: Sums[] = [];
        for (let after: string | null = "0"; after !== null; ) {
          const page: Awaited<ReturnType<typeof readPage>> = await readPage(query, user.personalOrgId, PERIOD, after, upTo, limit);
          pages.push(page.sums);
          after = page.next;
        }
        return { report: makeReport(PERIOD, pages), pages: pages.length };
      });
    const big = await read(10_000);
    const small = await read(7);
    expect(big.pages).toBe(1);
    expect(small.pages).toBeGreaterThan(10);
    expect(small.report).toEqual(big.report);
  });

  it("orders added after the run began are left out", async () => {
    const orgId = user.personalOrgId;
    const report = async (upTo: string) =>
      forTenant(testDatabase, { orgId }, async (query) => makeReport(PERIOD, [(await readPage(query, orgId, PERIOD, "0", upTo, 10_000)).sums]));
    const upTo = await forTenant(testDatabase, { orgId }, (query) => newestOrder(query, orgId));
    const before = await report(upTo);
    await callTool("create_order", { customer: "Karachi Foods", order_date: `${YEAR}-11-03`, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }, token);
    expect(await report(upTo)).toEqual(before);
  });
});

describe("steps that fail", () => {
  it("a failed step is tried again, and the steps before it are not", async () => {
    await runs.modifyAll(async (m) => m.mockStepError({ name: "save report" }, new Error("Neon is away"), 2));
    const { id, run } = await startAndWait();
    expect(await status(id)).toMatchObject({ status: "waiting" });
    await approve(id);
    await run.waitForStatus("complete");
    expect(await rowOf(id)).toMatchObject({ status: "published" });
  });

  it("a step that keeps failing ends the run, and the user is told", async () => {
    await runs.modifyAll(async (m) => m.mockStepError({ name: "read orders 1" }, new Error("secret database words")));
    const { id } = await start();
    await until(id, "failed");
    const reply = await callTool("get_report_status", { report_id: id }, token);
    expect(textOf(reply)).toContain("could not finish the report");
    expect(JSON.stringify(reply)).not.toContain("secret database words");
    expect(textOf(await approve(id))).toContain("cannot be approved");
  });

  it("a run that died without a word is shown as failed", async () => {
    const id = crypto.randomUUID();
    await testQuery(INSERT_RUNNING, [user.personalOrgId, id, user.userId]);
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status: "errored" }) } as never);
    expect(await status(id)).toMatchObject({ status: "failed" });
    vi.spyOn(env.SALES_REPORTS, "get").mockRejectedValue(new Error("(instance.not_found) gone"));
    expect(await status(id)).toMatchObject({ status: "failed" });
    // Cloudflare cannot be reached: that says nothing about the run.
    vi.spyOn(env.SALES_REPORTS, "get").mockRejectedValue(new Error("network"));
    expect(await status(id)).toMatchObject({ status: "running" });
  });

  it("every write is safe to run twice", async () => {
    const orgId = user.personalOrgId;
    const id = crypto.randomUUID();
    const envelope = { orgId, userId: user.userId, requestId: "r" };
    await testQuery(INSERT_RUNNING, [orgId, id, user.userId]);
    await forTenant(testDatabase, { orgId }, async (query) => {
      const report = makeReport(PERIOD, []);
      await publishReport(query, orgId, id, "too-early"); // not ready: nothing happens
      await saveReport(query, envelope, id, report);
      await saveReport(query, envelope, id, { ...report, orders: 999 });
      expect(await setStep(query, envelope, id, "late")).toBe(false);
      await publishReport(query, orgId, id, "first");
      await publishReport(query, orgId, id, "second");
      await saveReport(query, envelope, id, { ...report, orders: 999 });
    });
    expect(await rowOf(id)).toMatchObject({ status: "published", approved_by: "first", report: { orders: 0 } });
  });
});

describe("approval", () => {
  it("nobody approves: the report expires", async () => {
    await runs.modifyAll(async (m) => m.forceEventTimeout({ name: "wait for approval" }));
    const { id, run } = await start();
    await run.waitForStatus("complete");
    expect(await status(id)).toMatchObject({ status: "expired", reason: expect.stringContaining("7 days") });
  });

  it("only an admin may approve", async () => {
    const member = await colleague("member");
    const { id } = await startAndWait(member.token);
    const reply = await approve(id, member.token);
    expect(textOf(reply)).toContain("only company admins can use approve_report");
    expect(await rowOf(id)).toMatchObject({ status: "waiting" });
    // An admin may approve what a member started.
    await approve(id);
    await until(id, "published");
  });

  it("a report that is not ready cannot be approved", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    const { report_id } = structured(await callTool("start_sales_report", { year: YEAR }, token));
    expect(textOf(await approve(report_id))).toContain("not ready yet");
  });
});

describe("rights are checked again at run time", () => {
  /** An approval that was sent with the tool, but has not reached the run yet. */
  async function approvedButNotDelivered(id: string, t: string) {
    let event: unknown;
    const spy = vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ sendEvent: async (e: unknown) => void (event = e) } as never);
    expect(isError(await approve(id, t))).toBe(false);
    spy.mockRestore();
    return async () => (await env.SALES_REPORTS.get(id)).sendEvent(event as { type: string; payload: unknown });
  }

  it("the approver is demoted between approval and publish: not published", async () => {
    const admin = await colleague("admin");
    const { id, run } = await startAndWait();
    const deliver = await approvedButNotDelivered(id, admin.token);
    await setRole(user.personalOrgId, admin.person.userId, "member");
    await deliver();
    await run.waitForStatus("complete");
    expect(await rowOf(id)).toMatchObject({ status: "refused", approved_by: null, published_at: null });
    expect((await status(id)).reason).toContain("approved it is no longer an admin");
  });

  it("the approver is removed between approval and publish: not published", async () => {
    const admin = await colleague("admin");
    const { id, run } = await startAndWait();
    const deliver = await approvedButNotDelivered(id, admin.token);
    await removeMember(user.personalOrgId, admin.person.userId);
    await deliver();
    await run.waitForStatus("complete");
    expect(await rowOf(id)).toMatchObject({ status: "refused", approved_by: null });
  });

  it("the starter is removed while it waits: not published, even when an admin approves", async () => {
    const member = await colleague("member");
    const { id, run } = await startAndWait(member.token);
    await removeMember(user.personalOrgId, member.person.userId);
    await approve(id);
    await run.waitForStatus("complete");
    expect(await rowOf(id)).toMatchObject({ status: "refused", approved_by: null });
    expect((await status(id)).reason).toContain("started it is no longer a member");
  });

  it("the starter is removed before it begins: nothing is read", async () => {
    const member = await colleague("member");
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    const { report_id } = structured(await callTool("start_sales_report", { year: YEAR }, member.token));
    const options = create.mock.calls[0]![0]!;
    create.mockRestore();
    await removeMember(user.personalOrgId, member.person.userId);
    await env.SALES_REPORTS.create(options);
    await until(report_id, "refused");
    expect(await rowOf(report_id)).toMatchObject({ report: null });
  });

  it("the starter is only demoted: they may still start reports, so it is published", async () => {
    const other = await colleague("admin");
    const { id } = await startAndWait(other.token);
    await setRole(user.personalOrgId, other.person.userId, "member");
    await approve(id);
    await until(id, "published");
  });
});

describe("companies stay apart", () => {
  let other: TestUser;
  let otherToken: string;
  beforeAll(async () => {
    ({ user: other, token: otherToken } = await newSignedInUser("Omar"));
    await testQuery("SELECT copy_demo_data($1)", [other.personalOrgId]);
  });

  it("every run carries the tenant envelope", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    await callTool("start_sales_report", { year: YEAR }, token);
    expect(create.mock.calls[0]![0]!.params).toEqual({ tenant: { orgId: user.personalOrgId, userId: user.userId, requestId: expect.any(String) }, period: PERIOD, confirm: false });
  });

  it("another company cannot see or approve a report, and cannot tell that it exists", async () => {
    const { id } = await startAndWait();
    const madeUp = crypto.randomUUID();
    for (const tool of ["get_report_status", "approve_report"]) {
      const real = textOf(await callTool(tool, { report_id: id }, otherToken));
      const fake = textOf(await callTool(tool, { report_id: madeUp }, otherToken));
      expect(real).toContain("was found");
      expect(real.replace(id, "#")).toBe(fake.replace(madeUp, "#"));
    }
    await approve(id);
    await until(id, "published");
    expect(isError(await callTool("get_report_status", { report_id: id }, otherToken))).toBe(true);
    expect(isError(await callTool("get_report_status", {}, otherToken))).toBe(true);
  });

  it("an approval by another company's admin does not publish, even if it reached the run", async () => {
    const { id, run } = await startAndWait();
    await (await env.SALES_REPORTS.get(id)).sendEvent({ type: APPROVAL_EVENT, payload: { userId: other.userId, requestId: "forged" } });
    await run.waitForStatus("complete");
    expect(await rowOf(id)).toMatchObject({ status: "refused", approved_by: null });
  });

  it("a run with another company's envelope writes nothing", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    const { report_id } = structured(await callTool("start_sales_report", { year: YEAR }, token));
    vi.restoreAllMocks();
    await env.SALES_REPORTS.create({ id: report_id, params: { tenant: { orgId: other.personalOrgId, userId: other.userId, requestId: "forged" }, period: PERIOD, confirm: false } });
    const run = (await runs.get()).at(-1)!;
    await run.waitForStatus("errored");
    expect(await rowOf(report_id)).toMatchObject({ org_id: user.personalOrgId, status: "running", report: null });
    expect(await testQuery("SELECT 1 FROM reports WHERE org_id = $1", [other.personalOrgId])).toEqual([]);
  });

  it("in one company, a member sees a colleague's report only once it is published", async () => {
    const member = await colleague("member");
    const admin = await colleague("admin");
    const { id } = await startAndWait();
    expect(isError(await callTool("get_report_status", { report_id: id }, member.token))).toBe(true);
    expect(await status(id, admin.token)).toMatchObject({ status: "waiting" });
    await approve(id);
    await until(id, "published");
    expect(await status(id, member.token)).toMatchObject({ status: "published", report: PERIOD });
  });

  it("a dedicated company's report is made in its own database", async () => {
    const boss = await createUser("Boss");
    await makeDedicated(boss.personalOrgId);
    await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [boss.personalOrgId]);
    const bossToken = await connect(boss);
    const { id } = await start(bossToken);
    await until(id, "waiting", "enterprise");
    await approve(id, bossToken);
    await until(id, "published", "enterprise");
    expect(await rowOf(id, "shared")).toBeUndefined();
  });
});
