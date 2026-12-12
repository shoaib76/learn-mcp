/**
 * UserState, new in step 11: a Durable Object, which is one small object with
 * its own storage. There is one per person per company, and it remembers
 * two things between tool calls:
 *
 * - the person's draft order, built over several messages
 * - when they last used a write tool, for the rate limit
 *
 * Cloudflare sends every request for the same name to the same object, and the object
 * runs one piece of code at a time. So two calls at the same moment can
 * never both read an old count. (Workers KV can be a minute out of date.)
 *
 * This is NOT an MCP session. The /mcp handler still keeps nothing: any copy of
 * the Worker can answer any call, and finds this object again by its name,
 * which comes from the verified token. The old McpAgent class made one object per
 * chat connection, so the draft would be lost with the connection.
 *
 * With no requests, the object leaves memory and costs nothing. Its storage stays,
 * and the alarm below wakes it up to tidy that too.
 */
import { DurableObject, exports } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
/** A draft nobody changes for this long is deleted. */
export const DRAFT_LIFE_MS = 24 * 60 * 60 * 1000;
export const MAX_PRODUCTS = 20;
export const MAX_QUANTITY = 10_000;

export type DraftItem = { product: string; quantity: number };
export type DraftCustomer = { name: string; email: string };
export type DraftChange = { customer?: DraftCustomer; items: DraftItem[] };
export type Draft = {
  /** This draft's own id. It becomes the order's request_key, so one draft never makes two orders. */
  id: string;
  customer?: DraftCustomer;
  items: DraftItem[];
  updatedAt: number;
  /** true from the start of a submit until we KNOW how it ended. Until then the draft cannot change. */
  submitting: boolean;
};

export type WriteTurn = { allowed: true } | { allowed: false; retryAfterSeconds: number };
export type AddResult = { ok: true; draft: Draft } | { ok: false; reason: string };
export type SubmitStart = { ready: Draft } | { missing: "draft" | "customer" | "products" };

/**
 * The signed-in person's own object. The name comes from the verified company and
 * user. If it came from a tool argument, anyone could ask for anyone's draft.
 */
export function userStateOf(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  // Step 18: the class this Worker exports, reached through `exports` (typed, no binding needed).
  return exports.UserState.getByName(tenantObjectName(tenant));
}

export class UserState extends DurableObject<Env> {
  // ---- the rate limit ----

  /** Counts one write, if the person has had fewer than 20 in the last minute. A refused call is not counted. */
  async takeWrite(): Promise<WriteTurn> {
    const now = Date.now();
    const recent = this.recentWrites(now);
    if (recent.length >= WRITE_LIMIT) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + WINDOW_MS - now) / 1000)) };
    }
    // No `await` between the check and this line, so no other call can slip in between.
    this.ctx.storage.kv.put("writes", [...recent, now]);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + DRAFT_LIFE_MS);
    return { allowed: true };
  }

  private recentWrites(now: number): number[] {
    return (this.ctx.storage.kv.get<number[]>("writes") ?? []).filter((time) => time > now - WINDOW_MS);
  }

  // ---- the draft order ----

  private currentDraft(): Draft | null {
    const draft = this.ctx.storage.kv.get<Draft>("draft");
    // The alarm can be a little late, so an old draft also counts as gone here.
    return draft && draft.updatedAt + DRAFT_LIFE_MS > Date.now() ? draft : null;
  }

  async getDraft(): Promise<Draft | null> {
    return this.currentDraft();
  }

  /** Adds products (the same product again adds to its quantity) and sets the customer, if given. All or nothing. */
  async addToDraft(change: DraftChange): Promise<AddResult> {
    const old = this.currentDraft();
    if (old?.submitting) {
      return { ok: false, reason: "This draft is being submitted, so it cannot change. Use submit_draft to finish it (it never records the order twice), then start a new draft." };
    }
    const items = (old?.items ?? []).map((item) => ({ ...item }));
    for (const { product, quantity } of change.items) {
      const same = items.find((item) => item.product === product);
      if (same) same.quantity += quantity;
      else items.push({ product, quantity });
    }
    if (items.length > MAX_PRODUCTS) return { ok: false, reason: `A draft can hold at most ${MAX_PRODUCTS} products. Nothing was added.` };
    const tooMany = items.find((item) => item.quantity > MAX_QUANTITY);
    if (tooMany) return { ok: false, reason: `"${tooMany.product}" would go over ${MAX_QUANTITY} units. Nothing was added.` };

    const customer = change.customer ?? old?.customer;
    const draft: Draft = { id: old?.id ?? crypto.randomUUID(), ...(customer ? { customer } : {}), items, updatedAt: Date.now(), submitting: false };
    this.ctx.storage.kv.put("draft", draft);
    // An object has one alarm. Setting it again moves it, so it rings 24 hours after the LAST change.
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_LIFE_MS);
    return { ok: true, draft };
  }

  /** Throws the draft away, and returns what it was. */
  async clearDraft(): Promise<Draft | null> {
    const draft = this.currentDraft();
    this.ctx.storage.kv.delete("draft");
    return draft;
  }

  /** Freezes the draft and returns it, when it has a customer and at least one product. */
  async beginSubmit(): Promise<SubmitStart> {
    const draft = this.currentDraft();
    if (!draft) return { missing: "draft" };
    if (!draft.customer) return { missing: "customer" };
    if (draft.items.length === 0) return { missing: "products" };
    const frozen: Draft = { ...draft, submitting: true };
    this.ctx.storage.kv.put("draft", frozen);
    return { ready: frozen };
  }

  /** How the submit ended: the order is saved (the draft goes), or it surely is not (the draft can change again). */
  async endSubmit(draftId: string, saved: boolean): Promise<void> {
    const draft = this.currentDraft();
    // Cleared in the meantime, or already a newer draft: leave it alone.
    if (draft?.id !== draftId) return;
    if (saved) this.ctx.storage.kv.delete("draft");
    else this.ctx.storage.kv.put("draft", { ...draft, submitting: false });
  }

  // ---- tidying up ----

  /** Cloudflare calls this when the alarm rings. It may ring twice, so doing this twice must be harmless. */
  override async alarm(): Promise<void> {
    const draft = this.currentDraft();
    if (draft) return this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_LIFE_MS);
    this.ctx.storage.kv.delete("draft");
    const now = Date.now();
    // Forgetting recent writes would give the person a fresh limit, so wait for them to pass.
    if (this.recentWrites(now).length > 0) return this.ctx.storage.setAlarm(now + WINDOW_MS);
    // Nothing left worth keeping: an object with empty storage no longer exists.
    await this.ctx.storage.deleteAll();
  }
}
