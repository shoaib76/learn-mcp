import { beforeAll, describe, expect, it } from "vitest";
import { createMcpHandler, type ServerNotifier } from "@modelcontextprotocol/server";
import { createServer } from "../src/server";
import type { Identity } from "../src/identity";
import { callTool, mcpBody, mcpFetch, mcpHeaders, mcpRequest, newSignedInUser, textOf, useToken, type McpReply } from "./helpers";

// The tests for what step 3 adds: notes as resources, the summarize_notes prompt,
// and the "list changed" notification. Since step 4 every call is signed in.

beforeAll(async () => {
  useToken((await newSignedInUser("Rafia")).token);
});

async function createNote(args: Record<string, unknown>): Promise<string> {
  const reply = await callTool("create_note", args);
  return reply.result?.structuredContent?.id as string;
}

describe("what the server says it can do", () => {
  it("offers tools, resources and prompts, and says their lists can change", async () => {
    const reply = await mcpRequest("server/discover", {});
    const capabilities = reply.result?.capabilities;
    expect(capabilities?.tools).toBeDefined();
    expect(capabilities?.resources?.listChanged).toBe(true);
    expect(capabilities?.prompts?.listChanged).toBe(true);
  });
});

describe("notes as resources", () => {
  it("publishes one resource template, note://{id}", async () => {
    const reply = await mcpRequest("resources/templates/list", {});
    const templates = reply.result?.resourceTemplates as { uriTemplate: string; name: string; mimeType?: string }[];
    expect(templates).toHaveLength(1);
    expect(templates[0]?.uriTemplate).toBe("note://{id}");
    expect(templates[0]?.mimeType).toBe("text/markdown");
  });

  it("lists a new note as a resource, with its title and a short description", async () => {
    const id = await createNote({ title: "Visit at Lahore Mart", body: "Asked for 20 cases of rice.", kind: "meeting", account: "Lahore Mart" });
    const reply = await mcpRequest("resources/list", {});
    const resources = reply.result?.resources as { uri: string; name: string; description?: string }[];
    const mine = resources.find((r) => r.uri === `note://${id}`);
    expect(mine?.name).toBe("Visit at Lahore Mart");
    expect(mine?.description).toContain("meeting");
    expect(mine?.description).toContain("Lahore Mart");
  });

  it("reads a note's full text from its note:// address", async () => {
    const id = await createNote({ title: "Call with Sara", body: "Wants the new price list.", kind: "call", followUpOn: "2026-12-02" });
    const reply = await mcpRequest("resources/read", { uri: `note://${id}` });
    const contents = reply.result?.contents as { uri: string; mimeType: string; text: string }[];
    expect(contents).toHaveLength(1);
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.mimeType).toBe("text/markdown");
    expect(contents[0]?.text).toContain("# Call with Sara");
    expect(contents[0]?.text).toContain("Wants the new price list.");
    expect(contents[0]?.text).toContain("2026-12-02");
  });

  it("gives the same note through the tool and the resource", async () => {
    const id = await createNote({ title: "Same note, two ways", body: "One store, two doors." });
    const viaTool = await callTool("get_note", { id });
    const viaResource = await mcpRequest("resources/read", { uri: `note://${id}` });
    expect(viaResource.result?.contents?.[0]?.text).toContain(viaTool.result?.structuredContent?.body);
  });

  it("answers 'not found' for a note that does not exist or an id that is not a note id", async () => {
    for (const uri of [`note://${crypto.randomUUID()}`, "note://not-a-note"]) {
      const reply = await mcpRequest("resources/read", { uri });
      expect(reply.result).toBeUndefined();
      expect(reply.error?.message).toBeTruthy();
    }
  });

  it("drops a deleted note from the resource list", async () => {
    const id = await createNote({ title: "Short-lived", body: "Delete me." });
    await callTool("delete_note", { id });
    const reply = await mcpRequest("resources/list", {});
    const uris = (reply.result?.resources as { uri: string }[]).map((r) => r.uri);
    expect(uris).not.toContain(`note://${id}`);
  });
});

describe("the summarize_notes prompt", () => {
  it("is listed with one optional argument, tag", async () => {
    const reply = await mcpRequest("prompts/list", {});
    const prompts = reply.result?.prompts as { name: string; description?: string; arguments?: { name: string; required?: boolean }[] }[];
    expect(prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    expect(prompts[0]?.description?.length).toBeGreaterThan(40);
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(prompts[0]?.arguments?.[0]?.required).not.toBe(true);
  });

  it("without a tag, asks for a summary of all notes and tells the model which tools and resources to use", async () => {
    const reply = await mcpRequest("prompts/get", { name: "summarize_notes", arguments: {} }, { name: "summarize_notes" });
    const messages = reply.result?.messages as { role: string; content: { type: string; text: string } }[];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain("all the notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain(new Date().toISOString().slice(0, 10));
  });

  it("with a tag, asks only for the notes with that kind or account", async () => {
    const reply = await mcpRequest("prompts/get", { name: "summarize_notes", arguments: { tag: "Karachi Foods" } }, { name: "summarize_notes" });
    expect(reply.result?.messages?.[0]?.content?.text).toContain('"Karachi Foods"');
    expect(reply.result?.description).toContain("Karachi Foods");
  });

  it("refuses a tag that is too long", async () => {
    const reply = await mcpRequest("prompts/get", { name: "summarize_notes", arguments: { tag: "x".repeat(121) } }, { name: "summarize_notes" });
    expect(reply.error).toBeDefined();
  });
});

describe("list-changed notification", () => {
  it("accepts a subscriptions/listen stream for resource list changes", async () => {
    // A client opens a long-lived subscriptions/listen stream and asks for resource list changes.
    const listen = await mcpFetch("subscriptions/listen", { notifications: { resourcesListChanged: true } });
    expect(listen.status).toBe(200);
    expect(listen.headers.get("content-type")).toContain("text/event-stream");
    const reader = listen.body!.getReader();
    try {
      // The first message confirms which notifications the server will send on this stream.
      const first = await reader.read();
      const text = new TextDecoder().decode(first.value);
      expect(text).toContain("notifications/subscriptions/acknowledged");
      expect(text).toContain('"resourcesListChanged":true');
    } finally {
      await reader.cancel();
    }
  });

  // Why not create a note while that stream is open and wait for the notification?
  // Because Cloudflare Workers do not let one request (create_note) write into a
  // stream that belongs to another request (subscriptions/listen): the runtime
  // throws "Cannot perform I/O on behalf of a different request". So instead we
  // check that the tools CALL notify.resourcesChanged() at the right moments.
  it("calls resourcesChanged() after create_note and delete_note, and not after a read", async () => {
    const calls: string[] = [];
    const spy: ServerNotifier = {
      toolsChanged: () => calls.push("tools"),
      promptsChanged: () => calls.push("prompts"),
      resourcesChanged: () => calls.push("resources"),
      resourceUpdated: (uri) => calls.push(`updated ${uri}`),
    };
    // A second handler, just for this test, whose server reports to the spy.
    // It is built directly, without /mcp, so we hand it a made-up signed-in identity.
    const identity: Identity = { userId: "spy-user", orgId: "spy-org", role: "admin", email: "spy@example.com", name: "Spy" };
    const handler = createMcpHandler(() => createServer({ notify: spy, identity }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: mcpHeaders("tools/call", name),
          body: mcpBody("tools/call", { name, arguments: args }),
        }),
      );
      return (await response.json()) as McpReply;
    };

    const created = await call("create_note", { title: "Spy note", body: "x" });
    const id = created.result?.structuredContent?.id as string;
    expect(calls).toEqual(["resources"]);

    await call("get_note", { id });
    expect(calls).toEqual(["resources"]);

    await call("delete_note", { id });
    expect(calls).toEqual(["resources", "resources"]);

    // Deleting a note that is already gone changes nothing, so no notification.
    await call("delete_note", { id });
    expect(calls).toEqual(["resources", "resources"]);
  });
});

describe("dates the model can see in the text", () => {
  // Found while testing in Claude: the model only read the tool's text, which had
  // no dates, so it could not pick "the last 7 days" for summarize_notes.
  it("shows each note's saved date and follow-up date in the text of list_notes and get_note", async () => {
    const id = await createNote({ title: "Dated note", body: "x", account: "Quetta Traders", followUpOn: "2026-12-09" });
    const today = new Date().toISOString().slice(0, 10);

    const listed = await callTool("list_notes", { limit: 50 });
    const line = textOf(listed).split("\n").find((l) => l.includes(id)) ?? "";
    expect(line).toContain(`saved ${today}`);
    expect(line).toContain("follow up 2026-12-09");
    expect(line).toContain("Quetta Traders");

    const got = await callTool("get_note", { id });
    expect(textOf(got)).toContain(`Saved: ${today}`);
    expect(textOf(got)).toContain("Follow up on: 2026-12-09");
  });
});
