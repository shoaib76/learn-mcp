import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { recheckEnvelope, tenantEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant";
import { bindingFor } from "../../src/tenant-router";
import { addMember, createUser, removeMember, setRole } from "../helpers";

// Unit tests for the tenant helpers that every later step reuses:
// tenantKey (KV keys), tenantObjectName (Durable Object names),
// the TenantEnvelope (queue messages, Workflow runs, tasks, events) and the router's binding choice.

const ctx = (orgId: string, userId = "user-1"): TenantContext => ({
  orgId,
  userId,
  role: "member",
  tier: "shared",
  database: "HYPERDRIVE",
  requestId: "req-1",
  email: "x@example.com",
  name: "X",
});

describe("tenantKey: KV keys start with the company", () => {
  it("builds org:<orgId>:<parts>", () => {
    expect(tenantKey(ctx("acme"), "settings")).toBe("org:acme:settings");
    expect(tenantKey(ctx("acme"), "cache", "orders", "page-2")).toBe("org:acme:cache:orders:page-2");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(ctx("acme"), "settings")).not.toBe(tenantKey(ctx("zeta"), "settings"));
  });

  it("cannot be tricked into another company's key by a part that contains ':'", () => {
    // Without encoding, company "a" + part "b:settings" would equal company "a:b" + part "settings".
    const sneaky = tenantKey(ctx("a"), "b:settings");
    const other = tenantKey(ctx("a:b"), "settings");
    expect(sneaky).not.toBe(other);
    expect(sneaky).toBe("org:a:b%3Asettings");
  });

  it("refuses a blank company or an empty part", () => {
    expect(() => tenantKey(ctx(" "), "settings")).toThrow(/company/);
    expect(() => tenantKey(ctx("acme"))).toThrow(/part/);
    expect(() => tenantKey(ctx("acme"), "")).toThrow(/part/);
  });
});

describe("tenantObjectName: Durable Object names start with the company", () => {
  it("names one object per person in a company, or one per company", () => {
    expect(tenantObjectName(ctx("acme", "u7"))).toBe("org:acme:user:u7");
    expect(tenantObjectName(ctx("acme", "u7"), "company")).toBe("org:acme");
  });

  it("gives the same person different objects in different companies", () => {
    expect(tenantObjectName(ctx("acme", "u7"))).not.toBe(tenantObjectName(ctx("zeta", "u7")));
  });

  it("refuses a blank company or user", () => {
    expect(() => tenantObjectName(ctx(""))).toThrow(/company/);
    expect(() => tenantObjectName(ctx("acme", ""))).toThrow(/user/);
  });
});

describe("TenantEnvelope: background work carries the company and is re-checked", () => {
  it("carries exactly the company, user and request id", () => {
    expect(tenantEnvelope(ctx("acme", "u7"))).toEqual({ orgId: "acme", userId: "u7", requestId: "req-1" });
  });

  it("re-checks membership and role when the work runs, so a removal or demotion counts", async () => {
    const owner = await createUser("Envelope");
    const helper = await createUser("Helper");
    await addMember(owner.personalOrgId, helper.userId, "admin");
    const envelope = { orgId: owner.personalOrgId, userId: helper.userId, requestId: "req-9" };

    const before = await recheckEnvelope(env.DB, envelope);
    expect(before.ok && before.tenant.role).toBe("admin");

    await setRole(owner.personalOrgId, helper.userId, "member");
    const demoted = await recheckEnvelope(env.DB, envelope);
    expect(demoted.ok && demoted.tenant.role).toBe("member");

    await removeMember(owner.personalOrgId, helper.userId);
    const removed = await recheckEnvelope(env.DB, envelope);
    expect(removed.ok).toBe(false);
  });

  it("refuses an envelope with no company", async () => {
    expect((await recheckEnvelope(env.DB, { orgId: "", userId: "u", requestId: "r" })).ok).toBe(false);
  });
});

describe("the tenant router's binding choice", () => {
  it("sends shared companies to HYPERDRIVE, and refuses the dedicated tier, which Inventory does not offer", () => {
    expect(bindingFor({ tier: "shared", database: "HYPERDRIVE" })).toBe("HYPERDRIVE");
    expect(() => bindingFor({ tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" })).toThrow();
  });

  it("never falls back to the shared database for an unknown dedicated binding", () => {
    expect(() => bindingFor({ tier: "dedicated", database: "HYPERDRIVE" })).toThrow();
    expect(() => bindingFor({ tier: "dedicated", database: "toString" })).toThrow();
  });
});
