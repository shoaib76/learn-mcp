/**
 * Destructive tools ask the person first, and every way to skip or reuse that question is refused.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { argsHash, confirmer } from "../src/confirm";
import {
  addMember,
  callTool,
  callToolWithForms,
  confirmationAsked,
  confirmTool,
  connect,
  createUser,
  newSignedInUser,
  seedInventory,
  textOf,
  type McpReply,
  type TestUser,
} from "./helpers";

let admin: TestUser;
let token: string;
beforeAll(async () => {
  ({ user: admin, token } = await newSignedInUser("Amna"));
  await seedInventory(admin.personalOrgId);
});
afterEach(() => void vi.useRealTimers());

/** A new member of Amna's company, to remove. */
async function newMember(name: string): Promise<TestUser> {
  const person = await createUser(name);
  await addMember(admin.personalOrgId, person.userId, "member");
  return person;
}
const stillMember = async (person: TestUser) =>
  (await env.DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ?1 AND userId = ?2").bind(admin.personalOrgId, person.userId).first<{ n: number }>())!.n === 1;
const refusedWith = (reply: McpReply, words: string) => {
  expect(reply.result?.isError).toBe(true);
  expect(textOf(reply)).toContain(words);
  expect(textOf(reply)).toContain("Nothing was changed");
};

describe("apps without forms: two calls", () => {
  it("the first call changes nothing and names the word to type", async () => {
    const person = await newMember("Bilal");
    const first = await callTool("remove_member", { email: person.email }, token);
    expect(textOf(first)).toContain("Not done yet");
    expect(confirmationAsked(first)?.word).toBe(person.email);
    expect(await stillMember(person)).toBe(true);
    const done = await confirmTool("remove_member", { email: person.email }, token);
    expect(done.result?.structuredContent).toEqual({ email: person.email, role: "member" });
    expect(await stillMember(person)).toBe(false);
  });

  it("refuses the wrong word", async () => {
    const person = await newMember("Danish");
    refusedWith(await confirmTool("remove_member", { email: person.email }, token, "yes"), "is not");
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a token used for another person (changed arguments)", async () => {
    const a = await newMember("Erum");
    const b = await newMember("Faisal");
    const asked = confirmationAsked(await callTool("remove_member", { email: a.email }, token))!;
    refusedWith(await callTool("remove_member", { email: b.email, confirmation: { token: asked.token, typed: b.email } }, token), "another action");
    expect(await stillMember(b)).toBe(true);
  });

  it("refuses a token from another tool", async () => {
    const person = await newMember("Ghazala");
    await callTool("add_to_po_draft", { items: [{ product: "RICE-5", quantity: 2 }] }, token);
    const asked = confirmationAsked(await callTool("clear_po_draft", {}, token))!;
    refusedWith(await callTool("remove_member", { email: person.email, confirmation: { token: asked.token, typed: person.email } }, token), "another action");
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a changed token", async () => {
    const person = await newMember("Hamza");
    const asked = confirmationAsked(await callTool("remove_member", { email: person.email }, token))!;
    const [body, mac] = asked.token.split(".");
    const forged = `${body}.${mac!.slice(0, -2)}${mac!.endsWith("AA") ? "BB" : "AA"}`;
    refusedWith(await callTool("remove_member", { email: person.email, confirmation: { token: forged, typed: person.email } }, token), "not valid");
    refusedWith(await callTool("remove_member", { email: person.email, confirmation: { token: "made-up", typed: person.email } }, token), "not valid");
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses an expired token (after 10 minutes)", async () => {
    const person = await newMember("Iqra");
    const asked = confirmationAsked(await callTool("remove_member", { email: person.email }, token))!;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    refusedWith(await callTool("remove_member", { email: person.email, confirmation: { token: asked.token, typed: person.email } }, token), "not valid");
    vi.useRealTimers();
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a token replayed by another admin of the same company", async () => {
    const person = await newMember("Jamil");
    const other = await createUser("Kiran");
    await addMember(admin.personalOrgId, other.userId, "admin");
    const otherToken = await connect(other, admin.personalOrgId);
    const asked = confirmationAsked(await callTool("remove_member", { email: person.email }, token))!;
    refusedWith(await callTool("remove_member", { email: person.email, confirmation: { token: asked.token, typed: person.email } }, otherToken), "not valid");
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a token replayed in another company, even by the same person", async () => {
    // Amna is also an admin of Lubna's company. A token made in Amna's own company...
    const { user: lubna } = await newSignedInUser("Lubna");
    await addMember(lubna.personalOrgId, admin.userId, "admin");
    await seedInventory(lubna.personalOrgId);
    const inLubnas = await connect(admin, lubna.personalOrgId);
    await callTool("add_to_po_draft", { items: [{ product: "RICE-5", quantity: 2 }] }, token);
    await callTool("add_to_po_draft", { items: [{ product: "RICE-5", quantity: 2 }] }, inLubnas);
    const asked = confirmationAsked(await callTool("clear_po_draft", {}, token))!;
    // ...is refused when Amna uses it while connected to Lubna's company.
    const replayed = await callTool("clear_po_draft", { confirmation: { token: asked.token, typed: "clear" } }, inLubnas);
    expect(replayed.result?.isError).toBe(true);
    expect(textOf(replayed)).toContain("not valid");
    expect(textOf(await callTool("view_po_draft", {}, inLubnas))).toContain("RICE-5");
  });
});

describe("apps with forms: elicitation", () => {
  async function ask(person: TestUser, t = token) {
    const first = await callToolWithForms("remove_member", { email: person.email }, t);
    expect(first.result).toMatchObject({ resultType: "input_required", requestState: expect.any(String) });
    return first.result!;
  }
  const accept = (typed: string) => ({ confirm: { action: "accept", content: { typed } } });

  it("asks with a form, then removes once the person types the email", async () => {
    const person = await newMember("Maria");
    const first = await ask(person);
    expect(first.inputRequests.confirm.method).toBe("elicitation/create");
    expect(first.inputRequests.confirm.params.message).toContain(person.email);
    expect(await stillMember(person)).toBe(true);
    const done = await callToolWithForms("remove_member", { email: person.email }, token, { requestState: first.requestState, inputResponses: accept(person.email) });
    expect(done.result?.structuredContent).toEqual({ email: person.email, role: "member" });
  });

  it("refuses a decline, a cancel and the wrong word", async () => {
    const person = await newMember("Nadia");
    const { requestState } = await ask(person);
    for (const inputResponses of [{ confirm: { action: "decline" } }, { confirm: { action: "cancel" } }, accept("ok"), {}]) {
      const reply = await callToolWithForms("remove_member", { email: person.email }, token, { requestState, inputResponses });
      expect(reply.result?.isError, JSON.stringify(inputResponses)).toBe(true);
    }
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a missing state: an answer with no question asked", async () => {
    const person = await newMember("Omar");
    const reply = await callToolWithForms("remove_member", { email: person.email }, token, { inputResponses: accept(person.email) });
    // No requestState means a first call: it asks again and changes nothing.
    expect(reply.result?.resultType).toBe("input_required");
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a changed state, before the tool even runs", async () => {
    const person = await newMember("Parveen");
    const { requestState } = await ask(person);
    const reply = await callToolWithForms("remove_member", { email: person.email }, token, { requestState: `x${requestState}`, inputResponses: accept(person.email) });
    expect(reply.error?.code).toBe(-32602);
    expect(await stillMember(person)).toBe(true);
  });

  it("refuses a state used for other arguments", async () => {
    const a = await newMember("Qasim");
    const b = await newMember("Rabia");
    const { requestState } = await ask(a);
    const reply = await callToolWithForms("remove_member", { email: b.email }, token, { requestState, inputResponses: accept(b.email) });
    refusedWith(reply, "another action");
    expect(await stillMember(b)).toBe(true);
  });

  it("refuses a state replayed from another company", async () => {
    const { user: other, token: otherToken } = await newSignedInUser("Saima");
    const victim = await createUser("Tariq");
    await addMember(other.personalOrgId, victim.userId, "member");
    // Amna gets a state for "remove Tariq"... from her own company, where Tariq is not.
    await addMember(admin.personalOrgId, victim.userId, "member");
    const { requestState } = await ask(victim);
    // Saima's company cannot use it.
    const reply = await callToolWithForms("remove_member", { email: victim.email }, otherToken, { requestState, inputResponses: accept(victim.email) });
    expect(reply.error?.code).toBe(-32602);
    const n = await env.DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ?1 AND userId = ?2").bind(other.personalOrgId, victim.userId).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("refuses an expired state", async () => {
    const person = await newMember("Usman");
    const { requestState } = await ask(person);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const reply = await callToolWithForms("remove_member", { email: person.email }, token, { requestState, inputResponses: accept(person.email) });
    vi.useRealTimers();
    expect(reply.error?.code).toBe(-32602);
    expect(await stillMember(person)).toBe(true);
  });
});

describe("the order of checks", () => {
  it("a member is refused before any question is asked", async () => {
    const member = await newMember("Waqar");
    const memberToken = await connect(member, admin.personalOrgId);
    const reply = await callToolWithForms("remove_member", { email: admin.email }, memberToken);
    expect(reply.result?.resultType).not.toBe("input_required");
    expect(textOf(reply)).toContain("403 Forbidden");
  });

  it("a mistake is reported before any question is asked", async () => {
    const reply = await callToolWithForms("remove_member", { email: "nobody-here@example.com" }, token);
    expect(reply.result?.resultType).not.toBe("input_required");
    expect(textOf(reply)).toContain("is not a member");
  });

  it("a tool that only reads never asks", async () => {
    const reply = await callToolWithForms("get_company_settings", {}, token);
    expect(reply.result?.resultType).not.toBe("input_required");
  });
});

describe("the seal itself", () => {
  it("binds the company and the user", async () => {
    const ctx = {} as never;
    const mine = confirmer({ orgId: "org-a", userId: "user-1" }, env.CONFIRM_KEY);
    const state = await mine.codec.mint({ tool: "t", args: "h" }, ctx);
    await expect(mine.codec.verify(state, ctx)).resolves.toMatchObject({ tool: "t" });
    await expect(confirmer({ orgId: "org-b", userId: "user-1" }, env.CONFIRM_KEY).codec.verify(state, ctx)).rejects.toThrow();
    await expect(confirmer({ orgId: "org-a", userId: "user-2" }, env.CONFIRM_KEY).codec.verify(state, ctx)).rejects.toThrow();
    await expect(confirmer({ orgId: "org-a", userId: "user-1" }, "another-key-that-is-at-least-32-bytes-long!").codec.verify(state, ctx)).rejects.toThrow();
  });

  it("hashes the same arguments the same way, whatever the key order", async () => {
    expect(await argsHash({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(await argsHash({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(await argsHash({ a: 1 })).not.toBe(await argsHash({ a: 2 }));
  });
});

describe("what counts as the typed word", () => {
  it("ignores quotes, backticks, bold and a full stop that chat apps add, but never a different word", async () => {
    const { plain } = await import("../src/confirm");
    for (const typed of ["replace", " Replace ", "**replace**", "`replace`", '"replace"', "“replace”", "replace.", "_replace_"]) expect(plain(typed), typed).toBe("replace");
    for (const typed of ["no", "replaced", "re place", "replace it", "yes replace"]) expect(plain(typed), typed).not.toBe("replace");
    expect(plain("**ali@example.com**")).toBe("ali@example.com");
  });

  it("accepts the word in bold on the second call (as ChatGPT sends it)", async () => {
    const person = await newMember("Zubair");
    const done = await confirmTool("remove_member", { email: person.email }, token, `**${person.email}**`);
    expect(done.result?.structuredContent).toEqual({ email: person.email, role: "member" });
  });
});
