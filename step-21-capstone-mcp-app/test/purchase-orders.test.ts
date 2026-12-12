import { introspectWorkflow, runInDurableObject, type WorkflowInstanceIntrospector, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVER_GONE, MAKER_GONE, NOBODY_DECIDED, UPDATE_EVENT } from "../src/po-workflow";
import { tenantRunId } from "../src/tenant";
import { userStateOf } from "../src/user-state";
import { addMember, callTool, confirmationAsked, connect, createUser, newSignedInUser, onHand, removeMember, seedInventory, setRole, textOf, type McpReply, type TestUser } from "./helpers";
import { testQuery, workflowStarts } from "./setup";

// Extra A: a purchase order's life, run by a real Workflow in Cloudflare's local copy of the engine.
// Waits that would take days are ended at once with forceEventTimeout.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

let manager: TestUser;
let managerToken: string;
let staff: TestUser;
let staffToken: string;
let runs: WorkflowIntrospector;

const idOf = (poNo: string) => Number(poNo.slice(3));
const rowOf = async (poNo: string) => (await testQuery("SELECT * FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [manager.personalOrgId, idOf(poNo)]))[0]!;
const until = (poNo: string, wanted: string) => vi.waitUntil(async () => (await rowOf(poNo)).status === wanted, { timeout: 15_000, interval: 50 });

/** Makes one order through the tool and returns its number and its run. */
async function order(product: string, quantity: number, token = staffToken): Promise<{ poNo: string; run: WorkflowInstanceIntrospector }> {
  const reply = await callTool("create_purchase_orders", { items: [{ product, quantity }] }, token);
  expect(isError(reply), textOf(reply)).toBe(false);
  const poNo = structured(reply).orders[0].po_no as string;
  return { poNo, run: (await runs.get()).at(-1)! };
}

const setAutoApprove = (below: number) =>
  testQuery(
    "INSERT INTO company_settings (org_id, auto_approve_below) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET auto_approve_below = excluded.auto_approve_below",
    [manager.personalOrgId, below],
  );

const freshWrites = (person: TestUser) =>
  runInDurableObject(userStateOf({ orgId: manager.personalOrgId, userId: person.userId }), (_o, state) => state.storage.kv.delete("writes"));

beforeAll(async () => {
  ({ user: manager, token: managerToken } = await newSignedInUser("Mehwish"));
  await seedInventory(manager.personalOrgId);
  staff = await createUser("Saad");
  await addMember(manager.personalOrgId, staff.userId, "member");
  staffToken = await connect(staff, manager.personalOrgId);
});

beforeEach(async () => {
  workflowStarts.enabled = true;
  runs = await introspectWorkflow(env.PURCHASE_ORDERS);
  await runs.modifyAll(async (m) => m.disableRetryDelays());
  await freshWrites(manager);
  await freshWrites(staff);
  await setAutoApprove(0);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runs.dispose();
});

describe("an order from start to finish", () => {
  it("staff make it, a manager approves it, it is sent, and the delivery goes into stock", async () => {
    const before = await onHand(manager.personalOrgId, "SP-GARAM");
    const { poNo, run } = await order("SP-GARAM", 80);
    expect(await rowOf(poNo)).toMatchObject({ status: "awaiting_approval", created_by: staff.userId });

    // Staff cannot approve their own order.
    expect(textOf(await callTool("approve_purchase_order", { po_no: poNo }, staffToken))).toContain("only managers (company admins)");

    const approved = await callTool("approve_purchase_order", { po_no: poNo }, managerToken);
    expect(isError(approved), textOf(approved)).toBe(false);
    await until(poNo, "sent");
    const sent = await rowOf(poNo);
    expect(sent).toMatchObject({ decided_by: manager.userId });
    expect(sent.expected_by).not.toBeNull();

    // The card says what to send and who decided, by name ("you" for the person looking).
    const card = structured(await callTool("get_purchase_order", { po_no: poNo }, managerToken));
    expect(card).toMatchObject({ status: "sent", made_by: "Saad", decided_by: "you", can_confirm_delivery: true });
    expect(structured(await callTool("get_purchase_order", { po_no: poNo }, staffToken))).toMatchObject({ made_by: "you", decided_by: "Mehwish" });
    expect(card.supplier_message).toContain("SP-GARAM");

    // 70 of the 80 arrived.
    const delivered = await callTool("confirm_delivery", { po_no: poNo, received: [{ product: "SP-GARAM", quantity: 70 }] }, staffToken);
    expect(isError(delivered), textOf(delivered)).toBe(false);
    expect(await onHand(manager.personalOrgId, "SP-GARAM")).toBe(before + 70);
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "received" });

    // Booking it again changes nothing.
    expect(textOf(await callTool("confirm_delivery", { po_no: poNo }, staffToken))).toContain("already received");
    expect(await onHand(manager.personalOrgId, "SP-GARAM")).toBe(before + 70);
  });

  it("a delivery cannot be booked before the order is sent", async () => {
    const { poNo } = await order("SP-CUMIN", 10);
    const early = await callTool("confirm_delivery", { po_no: poNo }, staffToken);
    expect(isError(early)).toBe(true);
    expect(textOf(early)).toContain("Nothing was booked");
  });

  it("a rejected order is never sent, and its run ends", async () => {
    const { poNo, run } = await order("TEA-GREEN", 60);
    expect(isError(await callTool("reject_purchase_order", { po_no: poNo, reason: "We have enough for now" }, managerToken))).toBe(false);
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "rejected" });
    expect(await rowOf(poNo)).toMatchObject({ status: "rejected", reason: "We have enough for now", sent_at: null });
  });

  it("a small order under the company's limit is approved by the server and sent with no manager", async () => {
    await setAutoApprove(100);
    const { poNo } = await order("CL-BLEACH", 10); // 10 x 1.10 = 11.00
    await until(poNo, "sent");
    expect(await rowOf(poNo)).toMatchObject({ decided_by: "auto" });
    expect(structured(await callTool("get_purchase_order", { po_no: poNo }, staffToken)).decided_by).toContain("approved automatically");
  });
});

describe("waiting, reminders and expiry", () => {
  it("nobody decides: a reminder each day, then the order expires", async () => {
    await runs.modifyAll(async (m) => {
      for (let i = 1; i <= 4; i++) await m.forceEventTimeout({ name: `round 1: wait for a decision ${i}` });
    });
    const { poNo, run } = await order("DF-CASHEW", 30);
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "expired" });
    expect(await rowOf(poNo)).toMatchObject({ status: "expired", reminders: 3, reason: NOBODY_DECIDED });
    // Approving it now is refused, and says why.
    const late = await callTool("approve_purchase_order", { po_no: poNo }, managerToken);
    expect(textOf(late)).toContain("not waiting for approval");
  });

  it("a late delivery gets a reminder, and booking it later still ends the run", async () => {
    await runs.modifyAll(async (m) => m.forceEventTimeout({ name: "wait for the delivery 1" }));
    const { poNo, run } = await order("SP-SAFF", 20);
    await callTool("approve_purchase_order", { po_no: poNo }, managerToken);
    await vi.waitUntil(async () => (await rowOf(poNo)).reminders === 1, { timeout: 15_000, interval: 50 });
    expect(await rowOf(poNo)).toMatchObject({ status: "sent" });
    await callTool("confirm_delivery", { po_no: poNo }, staffToken);
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "received" });
  });
});

describe("authority is checked again right before sending", () => {
  it("the maker was removed before the approval: the order is cancelled, never sent", async () => {
    const leaver = await createUser("Leaver");
    await addMember(manager.personalOrgId, leaver.userId, "member");
    const leaverToken = await connect(leaver, manager.personalOrgId);
    const { poNo, run } = await order("RICE-SELLA", 80, leaverToken);
    await removeMember(manager.personalOrgId, leaver.userId);
    await callTool("approve_purchase_order", { po_no: poNo }, managerToken);
    await run.waitForStatus("complete");
    expect(await run.getOutput()).toEqual({ status: "cancelled" });
    expect(await rowOf(poNo)).toMatchObject({ status: "cancelled", reason: MAKER_GONE, sent_at: null });
  });

  it("the approving manager was demoted before sending: the order waits for a manager again", async () => {
    const boss = await createUser("Boss");
    await addMember(manager.personalOrgId, boss.userId, "admin");
    const { poNo } = await order("FLOUR-10", 80);
    // The approval is saved, then the manager loses the role before the run gets to send it.
    await testQuery("UPDATE purchase_orders SET status = 'approved', decided_by = $3, decided_at = now() WHERE org_id = $1 AND po_id = $2", [
      manager.personalOrgId,
      idOf(poNo),
      boss.userId,
    ]);
    await setRole(manager.personalOrgId, boss.userId, "member");
    const id = tenantRunId({ orgId: manager.personalOrgId }, "po", idOf(poNo));
    await (await env.PURCHASE_ORDERS.get(id)).sendEvent({ type: UPDATE_EVENT, payload: {} });
    await vi.waitUntil(async () => (await rowOf(poNo)).reason === APPROVER_GONE, { timeout: 15_000, interval: 50 });
    expect(await rowOf(poNo)).toMatchObject({ status: "awaiting_approval", decided_by: null, sent_at: null });

    // A real manager approves it, and the same run sends it.
    await callTool("approve_purchase_order", { po_no: poNo }, managerToken);
    await until(poNo, "sent");
    expect(await rowOf(poNo)).toMatchObject({ decided_by: manager.userId });
  });
});

describe("cancelling", () => {
  it("the maker cancels an order, typing its number, and the run ends", async () => {
    const { poNo, run } = await order("GHEE-1", 20);
    const first = await callTool("cancel_purchase_order", { po_no: poNo, reason: "Ordered by mistake" }, staffToken);
    expect(textOf(first)).toContain("Not done yet");
    const { token } = confirmationAsked(first)!;
    const done = await callTool("cancel_purchase_order", { po_no: poNo, reason: "Ordered by mistake", confirmation: { token, typed: poNo } }, staffToken);
    expect(isError(done), textOf(done)).toBe(false);
    await run.waitForStatus("complete");
    expect(await rowOf(poNo)).toMatchObject({ status: "cancelled", reason: "Ordered by mistake" });
  });

  it("another staff member may not cancel someone else's order", async () => {
    const other = await createUser("Otherstaff");
    await addMember(manager.personalOrgId, other.userId, "member");
    const otherToken = await connect(other, manager.personalOrgId);
    const { poNo } = await order("OIL-1", 60);
    const reply = await callTool("cancel_purchase_order", { po_no: poNo, reason: "Not mine" }, otherToken);
    expect(isError(reply)).toBe(true);
    expect((await rowOf(poNo)).status).toBe("awaiting_approval");
  });
});
