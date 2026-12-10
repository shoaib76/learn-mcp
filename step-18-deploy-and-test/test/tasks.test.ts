import { introspectWorkflow, runInDurableObject, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { monthsOf } from "../src/reports";
import { userStateOf } from "../src/user-state";
import { addMember, callTool, connect, createUser, makeDedicated, mcpFetch, mcpRequest, newSignedInUser, removeMember, setRole, textOf, type McpReply, type TestUser, confirmTool } from "./helpers";
import { testQuery, testQueryIn } from "./setup";

// Step 14: the sales report as an MCP task. The tests speak the protocol as an app does, and run the real Workflow.

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
/** What an app that knows Tasks, and can ask the user, says in every request. */
const FULL = { ...TASKS, elicitation: {} };
const YEAR = { from: "2026-01", to: "2026-12" };
const LONG = { from: "2025-06", to: "2026-11" }; // 18 months
const YES = { confirm_period: { action: "accept", content: { answer: "Yes, make the report" } } };
const NO = { confirm_period: { action: "accept", content: { answer: "No, stop" } } };

let user: TestUser;
let token: string;
let runs: WorkflowIntrospector;

// A test must not end while a run is busy with the database: the run would be cut off in the middle of
// a transaction, and the test Postgres, which has one connection, would wait for it for ever.

/** Sends a request and reads the reply, also when it is an error. */
async function send(method: string, params: Record<string, unknown>, t = token, abilities: Record<string, unknown> = FULL): Promise<McpReply> {
  return (await (await mcpFetch(method, params, { token: t, abilities })).json()) as McpReply;
}
const generate = (period: object, t = token, abilities: Record<string, unknown> = FULL) => send("tools/call", { name: "generate_sales_report", arguments: period }, t, abilities);
// any: what a task holds depends on its status.
const getTask = async (taskId: string, t = token) => (await send("tasks/get", { taskId }, t)).result as Record<string, any>;
const answer = (taskId: string, inputResponses: object, t = token) => send("tasks/update", { taskId, inputResponses }, t);
const cancel = (taskId: string, t = token) => send("tasks/cancel", { taskId }, t);

const rowOf = async (id: string) => (await testQuery("SELECT * FROM reports WHERE report_id = $1::uuid", [id]))[0]!;
const until = (id: string, status: string) => vi.waitUntil(async () => (await rowOf(id))?.status === status, { timeout: 15_000, interval: 50 });

async function startTask(period: object, t = token): Promise<string> {
  const { result } = await generate(period, t);
  expect(result?.resultType, JSON.stringify(result)).toBe("task");
  return result!.taskId as string;
}

async function colleague(role: "admin" | "member") {
  const person = await createUser(`Colleague-${role}`);
  await addMember(user.personalOrgId, person.userId, role);
  return { person, token: await connect(person, user.personalOrgId) };
}

beforeAll(async () => {
  ({ user, token } = await newSignedInUser("Tariq"));
  await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
});
beforeEach(async () => {
  runs = await introspectWorkflow(env.SALES_REPORTS);
  await runs.modifyAll(async (m) => m.disableRetryDelays());
  await runInDurableObject(userStateOf({ orgId: user.personalOrgId, userId: user.userId }), (_o, state) => state.storage.kv.delete("writes"));
  await testQuery("UPDATE reports SET status = 'failed' WHERE org_id = $1 AND status IN ('running', 'confirming')", [user.personalOrgId]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runs.dispose();
});

describe("a report, as a task", () => {
  it("the server says that it knows Tasks", async () => {
    const { result } = await mcpRequest("server/discover", {}, { token });
    expect(result?.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"], {});
  });

  it("starts with a task handle, which is the Workflow run's id", async () => {
    const { result } = await generate(YEAR);
    expect(result).toMatchObject({
      resultType: "task",
      taskId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      status: expect.stringMatching(/^(working|completed)$/),
      statusMessage: expect.any(String),
      ttlMs: null,
      pollIntervalMs: 2000,
    });
    for (const time of [result!.createdAt, result!.lastUpdatedAt]) expect(new Date(time).toISOString().slice(0, 19) + "Z").toBe(time);
    const run = await env.SALES_REPORTS.get(result!.taskId);
    expect(run.id).toBe(result!.taskId);
    await until(result!.taskId, "waiting");
  });

  it("tasks/get gives the finished report, the same as the plain tool gives", async () => {
    const id = await startTask(YEAR);
    await until(id, "waiting");
    const task = await getTask(id);
    expect(task).toMatchObject({ resultType: "complete", taskId: id, status: "completed" });
    const plain = (await callTool("get_report_status", { report_id: id }, token)).result!;
    expect(task.result).toEqual({ content: plain.content, structuredContent: plain.structuredContent });
    expect(task.result.structuredContent.report).toMatchObject({ ...YEAR, months: { length: 12 } });
  });

  it("stays completed while it waits for approval, and after", async () => {
    const id = await startTask(YEAR);
    await until(id, "waiting");
    await confirmTool("approve_report", { report_id: id }, token);
    await until(id, "published");
    expect(await getTask(id)).toMatchObject({ status: "completed", result: { structuredContent: { status: "published" } } });
  });

  it("shows progress while it works", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status: "running" }) } as never);
    const id = await startTask(YEAR);
    const { orders_expected } = await rowOf(id);
    await testQuery("UPDATE reports SET orders_read = 200, step = 'Reading the orders (page 2)' WHERE report_id = $1::uuid", [id]);
    const task = await getTask(id);
    expect(task).toMatchObject({ status: "working", statusMessage: `Reading the orders (page 2): 200 of ${orders_expected} orders` });
    expect(task).not.toHaveProperty("result");
    expect(task).not.toHaveProperty("inputRequests");
  });

  it("a run that fails gives a failed task, in our own words", async () => {
    await runs.modifyAll(async (m) => m.mockStepError({ name: "read orders 1" }, new Error("secret database words")));
    const id = await startTask(YEAR);
    await until(id, "failed");
    const task = await getTask(id);
    expect(task).toMatchObject({ status: "failed", error: { code: -32603, message: expect.stringContaining("could not finish") } });
    expect(JSON.stringify(task)).not.toContain("secret");
  });

  it("asking twice gives the same task", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as never);
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status: "running" }) } as never);
    expect(await startTask(YEAR)).toBe(await startTask(YEAR));
    expect(env.SALES_REPORTS.create).toHaveBeenCalledTimes(1);
  });

  it("problems are plain tool errors, not tasks", async () => {
    for (const [period, words] of [
      [{ from: "2026-05", to: "2026-04" }, "Swap them"],
      [{ from: "2020-01", to: "2026-12" }, "at most 60"],
      [{ from: "2001-01", to: "2001-12" }, "no orders in 2001"],
      [{ from: "2026-13", to: "2026-12" }, "YYYY-MM"],
    ] as const) {
      const reply = await generate(period);
      expect(reply.result, words).toMatchObject({ isError: true, resultType: "complete" });
      expect(textOf(reply)).toContain(words);
    }
    expect(await runs.get()).toHaveLength(0);
  });

  it("the months of a period", () => {
    expect(monthsOf({ from: "2025-11", to: "2026-02" })).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(monthsOf({ from: "2026-12", to: "2026-12" })).toEqual(["2026-12"]);
    expect(monthsOf(LONG)).toHaveLength(18);
  });
});

describe("an app that does not know Tasks", () => {
  it("never gets a task: the report starts, and the plain tools do the rest", async () => {
    const reply = await generate(YEAR, token, {});
    expect(reply.result?.resultType).toBe("complete");
    const id = reply.result!.structuredContent.report_id as string;
    expect(textOf(reply)).toContain("get_report_status");
    await until(id, "waiting");
    expect((await callTool("get_report_status", { report_id: id }, token)).result!.structuredContent).toMatchObject({ status: "waiting" });
  });

  it("cannot use the task methods", async () => {
    const id = await startTask(YEAR);
    await until(id, "waiting");
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      expect((await send(method, { taskId: id }, token, {})).error, method).toMatchObject({ code: -32021 });
    }
  });

  it("cannot start a long report, because nobody can be asked", async () => {
    for (const abilities of [{}, TASKS, { ...TASKS, elicitation: { url: {} } }, { elicitation: {} }]) {
      expect(textOf(await generate(LONG, token, abilities))).toContain("one report for each year");
    }
    expect(await runs.get()).toHaveLength(0);
  });

  it("start_sales_report never gives a task", async () => {
    const { result } = await send("tools/call", { name: "start_sales_report", arguments: { year: 2026 } });
    expect(result).toMatchObject({ resultType: "complete", structuredContent: { year: 2026 } });
    await until(result!.structuredContent.report_id, "waiting");
  });
});

describe("a long report asks first", () => {
  it("waits with a form that says how big it is, and reads nothing", async () => {
    const id = await startTask(LONG);
    const task = await getTask(id);
    expect(task.status).toBe("input_required");
    const { orders_expected } = await rowOf(id);
    expect(Object.keys(task.inputRequests)).toEqual(["confirm_period"]);
    expect(task.inputRequests.confirm_period).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { type: "object", required: ["answer"] } } });
    expect(task.inputRequests.confirm_period.params.message).toContain(`18 months (2025-06 to 2026-11) and ${orders_expected} orders`);
    expect(await rowOf(id)).toMatchObject({ status: "confirming", orders_read: 0, report: null });
  });

  it("twelve months is not long, thirteen is", async () => {
    const { result } = await generate({ from: "2025-12", to: "2026-11" });
    expect(result?.status).not.toBe("input_required");
    await until(result!.taskId, "waiting");
    expect((await generate({ from: "2025-11", to: "2026-11" })).result?.status).toBe("input_required");
  });

  it("yes: it goes on", async () => {
    const id = await startTask(LONG);
    expect((await answer(id, YES)).result).toMatchObject({ resultType: "complete" });
    await until(id, "waiting");
    const task = await getTask(id);
    expect(task.status).toBe("completed");
    const report = task.result.structuredContent.report;
    expect(report.months).toHaveLength(18);
    const [sql] = await testQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= '2025-06-01' AND order_date < '2026-12-01'", [user.personalOrgId]);
    expect(report.orders).toBe(sql!.n);
    // A late second answer changes nothing.
    expect((await answer(id, NO)).error).toBeUndefined();
    expect((await getTask(id)).status).toBe("completed");
  });

  it.each([
    ["no", NO],
    ["declined", { confirm_period: { action: "decline" } }],
    ["closed", { confirm_period: { action: "cancel" } }],
  ])("%s: it is cancelled", async (_name, response) => {
    const id = await startTask(LONG);
    await answer(id, response);
    await until(id, "cancelled");
    expect(await getTask(id)).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("chose not to") });
    expect(await rowOf(id)).toMatchObject({ report: null });
  });

  it("something that is not an answer is ignored", async () => {
    const id = await startTask(LONG);
    for (const nonsense of [{}, { other: YES.confirm_period }, { confirm_period: { action: "maybe" } }]) await answer(id, nonsense);
    expect((await getTask(id)).status).toBe("input_required");
  });

  it("nobody answers: it is cancelled", async () => {
    await runs.modifyAll(async (m) => m.forceEventTimeout({ name: "wait for the answer" }));
    const id = await startTask(LONG);
    await until(id, "cancelled");
    expect((await getTask(id)).statusMessage).toContain("Nobody confirmed");
  });
});

describe("rights are checked again at run time", () => {
  /** A member's long task, and their yes, which was sent but has not reached the run yet. */
  async function answeredButNotDelivered() {
    const member = await colleague("member");
    const id = await startTask(LONG, member.token);
    let event: unknown;
    const run = { status: async () => ({ status: "waiting" }), sendEvent: async (e: unknown) => void (event = e) };
    const spy = vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue(run as never);
    expect((await answer(id, YES, member.token)).error).toBeUndefined();
    spy.mockRestore();
    expect(event).toBeDefined();
    return { member, id, deliver: async () => (await env.SALES_REPORTS.get(id)).sendEvent(event as { type: string; payload: unknown }) };
  }

  it("the user is removed while the task waits for input: it is cancelled, and nothing is read", async () => {
    const { member, id, deliver } = await answeredButNotDelivered();
    await removeMember(user.personalOrgId, member.person.userId);
    await deliver();
    await until(id, "cancelled");
    expect(await rowOf(id)).toMatchObject({ report: null, orders_read: 0, reason: expect.stringContaining("no longer a member") });
  });

  it("a removed user cannot answer, look or cancel any more", async () => {
    const member = await colleague("member");
    const id = await startTask(LONG, member.token);
    await removeMember(user.personalOrgId, member.person.userId);
    for (const [method, params] of [["tasks/update", { inputResponses: YES }], ["tasks/get", {}], ["tasks/cancel", {}]] as const) {
      const response = await mcpFetch(method, { taskId: id, ...params }, { token: member.token, abilities: FULL });
      expect(response.status, method).toBe(403);
    }
    expect(await rowOf(id)).toMatchObject({ status: "confirming" });
  });

  it("a user who is only demoted may still make reports", async () => {
    const admin = await colleague("admin");
    const id = await startTask(LONG, admin.token);
    await setRole(user.personalOrgId, admin.person.userId, "member");
    await answer(id, YES, admin.token);
    await until(id, "waiting");
  });

  it("a yes from somebody else does not start it, even if it reached the run", async () => {
    const other = await colleague("admin");
    for (const forged of [{ orgId: user.personalOrgId, userId: other.person.userId }, { orgId: other.person.personalOrgId, userId: user.userId }]) {
      const id = await startTask(LONG);
      await (await env.SALES_REPORTS.get(id)).sendEvent({ type: "report-answer", payload: { ...forged, yes: true } });
      await until(id, "cancelled");
      expect(await rowOf(id)).toMatchObject({ report: null });
    }
  });
});

describe("cancelling", () => {
  it("terminates the Workflow run", async () => {
    const id = await startTask(LONG);
    const run = (await runs.get()).at(-1)!;
    expect((await cancel(id)).result).toMatchObject({ resultType: "complete" });
    await run.waitForStatus("terminated");
    expect(await getTask(id)).toMatchObject({ status: "cancelled", statusMessage: "The user stopped it." });
    // Again is harmless, and so is a yes that comes too late.
    expect((await cancel(id)).error).toBeUndefined();
    expect((await answer(id, YES)).error).toBeUndefined();
    expect((await getTask(id)).status).toBe("cancelled");
  });

  it("a finished report stays", async () => {
    const id = await startTask(YEAR);
    await until(id, "waiting");
    expect((await cancel(id)).error).toBeUndefined();
    expect((await getTask(id)).status).toBe("completed");
    await confirmTool("approve_report", { report_id: id }, token);
    await until(id, "published");
  });

  it("if the run cannot be terminated, it stops by itself", async () => {
    const id = await startTask(LONG);
    const real = await env.SALES_REPORTS.get(id);
    const spy = vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: () => real.status(), terminate: () => Promise.reject(new Error("no")) } as never);
    expect((await cancel(id)).error).toBeUndefined();
    spy.mockRestore();
    // A yes that was already on its way.
    await real.sendEvent({ type: "report-answer", payload: { orgId: user.personalOrgId, userId: user.userId, yes: true } });
    await (await runs.get()).at(-1)!.waitForStatus("errored");
    expect(await rowOf(id)).toMatchObject({ status: "cancelled", report: null, reason: "The user stopped it." });
  });

  it("cancel_report does the same, for apps without Tasks", async () => {
    const id = await startTask(LONG);
    const run = (await runs.get()).at(-1)!;
    const stop = async (t = token) => (await callTool("cancel_report", { report_id: id }, t)).result!;
    const admin = await colleague("admin");
    expect(await stop(admin.token)).toMatchObject({ structuredContent: { stopped: false } });
    expect(await stop()).toMatchObject({ structuredContent: { report_id: id, stopped: true } });
    await run.waitForStatus("terminated");
    expect(await stop()).toMatchObject({ structuredContent: { stopped: false } });
  });
});

describe("companies stay apart", () => {
  it("another company's task, a colleague's task and a made-up id all look the same", async () => {
    const { token: otherToken } = await newSignedInUser("Omar");
    const admin = await colleague("admin");
    const id = await startTask(LONG);
    for (const [method, params] of [["tasks/get", {}], ["tasks/update", { inputResponses: YES }], ["tasks/cancel", {}]] as const) {
      const madeUp = (await send(method, { taskId: crypto.randomUUID(), ...params }, otherToken)).error;
      expect(madeUp, method).toMatchObject({ code: -32602, message: "Task not found" });
      for (const [who, taskId] of [[otherToken, id], [admin.token, id], [token, "not-an-id"]] as const) {
        expect((await send(method, { taskId, ...params }, who)).error, method).toEqual(madeUp);
      }
    }
    expect((await callTool("cancel_report", { report_id: id }, otherToken)).result).toMatchObject({ isError: true });
    // Nothing happened to it.
    expect((await getTask(id)).status).toBe("input_required");
  });

  it("the same person in their other company cannot reach it", async () => {
    const person = await createUser("Twofold");
    await addMember(user.personalOrgId, person.userId, "member");
    const here = await connect(person, user.personalOrgId);
    const id = await startTask(LONG, here);
    const there = await connect(person, person.personalOrgId);
    expect((await send("tasks/get", { taskId: id }, there)).error).toMatchObject({ code: -32602 });
    expect((await cancel(id, there)).error).toMatchObject({ code: -32602 });
    expect((await getTask(id, here)).status).toBe("input_required");
  });

  it("a dedicated company's task lives in its own database", async () => {
    const boss = await createUser("Boss");
    await makeDedicated(boss.personalOrgId);
    await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [boss.personalOrgId]);
    const bossToken = await connect(boss);
    const id = await startTask(LONG, bossToken);
    await answer(id, YES, bossToken);
    await vi.waitUntil(async () => (await getTask(id, bossToken)).status === "completed", { timeout: 15_000, interval: 100 });
    expect(await rowOf(id)).toBeUndefined();
  });

  it("an error is told in our own words", async () => {
    const id = await startTask(LONG);
    const run = { status: async () => ({ status: "waiting" }), sendEvent: () => Promise.reject(new Error("secret words")) };
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue(run as never);
    const reply = await answer(id, YES);
    expect(reply.error).toMatchObject({ code: -32603, message: expect.stringContaining("Try again") });
    expect(JSON.stringify(reply)).not.toContain("secret");
  });
});
