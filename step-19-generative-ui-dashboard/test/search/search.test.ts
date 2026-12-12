import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { checkEmbeddings, DIMENSIONS, embedInBatches, vectorText } from "../../src/embedding";
import { documentIdOf, passagesOf, passageText, splitIntoPassages } from "../../src/policies";
import { testEmbedder, testEmbedding } from "../../src/test-embedder";
import { addMember, callTool, connect, createUser, makeDedicated, newSignedInUser, textOf, type McpReply, type TestUser, confirmTool } from "../helpers";
import { testQuery, testQueryIn } from "../setup";

// Search by meaning (step 8), with the test embedder: no network.

const structured = (reply: McpReply) => reply.result?.structuredContent as Record<string, any>; // any: each tool has its own shape

const add = (token: string, title: string, content: string) => confirmTool("add_policy_document", { title, content }, token);
const search = (token: string, question: string) => callTool("search_sales_policy", { question }, token);

describe("embeddings", () => {
  it("are checked: one per text, 1,024 normal numbers each", () => {
    const good = new Array<number>(DIMENSIONS).fill(0.5);
    expect(checkEmbeddings([good], 1)).toEqual([good]);
    expect(() => checkEmbeddings(undefined, 1)).toThrow(/got none/);
    expect(() => checkEmbeddings([good], 2)).toThrow(/Expected 2/);
    expect(() => checkEmbeddings([good.slice(1)], 1)).toThrow(/1024 numbers, got 1023/);
    expect(() => checkEmbeddings([[...good.slice(1), NaN]], 1)).toThrow();
  });

  it("are asked for in batches, and come back in order", async () => {
    const sizes: number[] = [];
    const texts = Array.from({ length: 120 }, (_, i) => `text ${i} word${i}`);
    const result = await embedInBatches(texts, async (batch) => {
      sizes.push(batch.length);
      return batch.map(testEmbedding);
    });
    expect(sizes).toEqual([50, 50, 20]);
    expect(result).toEqual(texts.map(testEmbedding));
  });

  it("the column refuses a vector of the wrong length", async () => {
    await testQuery("INSERT INTO policy_documents (org_id, document_id, title) VALUES ('dims', 'd', 'D')", []);
    const insert = (numbers: number) =>
      testQuery("INSERT INTO policy_passages VALUES ('dims', 'd', 1, 'x', 'm', $1::vector)", [vectorText(new Array<number>(numbers).fill(1))]);
    await expect(insert(768)).rejects.toThrow(/expected 1024 dimensions/);
    await expect(insert(1024)).resolves.toBeDefined();
  });

  it("the test embedder never makes an all-zero vector", () => {
    expect(testEmbedding("the of ?!").some((n) => n !== 0)).toBe(true);
  });
});

describe("splitting a document into passages", () => {
  it("makes one passage per rule, with the real line number", () => {
    const text = "# Returns\r\n\r\n1. First rule,\r\n   carried on here.\r\n2. Second rule.\r\n\r\n## More\r\n- Third rule.\r\nA plain line that carries on.\r\n\r\nA paragraph.";
    expect(splitIntoPassages(text)).toEqual([
      { line: 3, content: "1. First rule, carried on here." },
      { line: 5, content: "2. Second rule." },
      { line: 8, content: "- Third rule. A plain line that carries on." },
      { line: 11, content: "A paragraph." },
    ]);
  });

  it("treats plain lines, and lines marked 1.1 or a), as one rule each", () => {
    expect(splitIntoPassages("Rule one.\nRule two.\n  carried on.\nRule three.").map((p) => p.line)).toEqual([1, 2, 4]);
    expect(splitIntoPassages("1.1 Rule one.\n1.2 Rule two.\na) Rule three.").map((p) => p.line)).toEqual([1, 2, 3]);
  });

  it("embeds the title with the rule, without its number", () => {
    expect(passageText("Returns", { line: 3, content: "1. Within 30 days." })).toBe("Returns: Within 30 days.");
  });

  it("explains documents it cannot save", () => {
    expect(() => passagesOf("# Only a heading")).toThrow(/no rules/);
    expect(() => passagesOf("x".repeat(20_001))).toThrow(/too large/);
    expect(() => passagesOf(Array.from({ length: 101 }, (_, i) => `${i + 1}. Rule`).join("\n"))).toThrow(/101 rules/);
    expect(() => passagesOf(`1. ${"x".repeat(1_600)}`)).toThrow(/line 1 is too long/);
  });

  it("makes a short id from a title, in any alphabet", () => {
    expect(documentIdOf("  Credit Terms! ")).toBe("credit-terms");
    expect(documentIdOf("واپسی کے اصول")).toBe("واپسی-کے-اصول");
    expect(() => documentIdOf("!!!")).toThrow(/letter or number/);
  });
});

describe("search_sales_policy", () => {
  let token: string;
  beforeAll(async () => {
    ({ token } = await newSignedInUser("Sana"));
  });

  it("says so when the company has no policies yet", async () => {
    const result = structured(await search(token, "discount"));
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(result.message).toContain("no policy documents yet");
  });

  it("finds a rule in other words, and cites its document and line", async () => {
    await add(token, "Discounts", "# Discounts\n\n1. A sales rep may give a discount of up to 15% without asking a manager.\n2. Products on promotion are sold as marked.");
    const reply = await search(token, "how much can a rep knock off without asking the boss?");
    const result = structured(reply);
    expect(result.abstained).toBe(false);
    expect(result.passages[0]).toMatchObject({ document: "Discounts", document_id: "discounts", line: 3 });
    expect(result.passages[0].similarity).toBeGreaterThanOrEqual(testEmbedder.minSimilarity.policy);
    expect(textOf(reply)).toContain("Discounts, line 3");
  });

  it("abstains, as a normal result, when nothing is close", async () => {
    const reply = await search(token, "wifi password");
    expect(reply.result?.isError).toBeUndefined();
    expect(structured(reply)).toMatchObject({ abstained: true, passages: [] });
    expect(textOf(reply)).toContain("do not cover it");
  });

  it("returns three passages at most", async () => {
    await add(token, "Parking", Array.from({ length: 6 }, (_, i) => `${i + 1}. Parking permit zone ${"ABCDEF"[i]}.`).join("\n"));
    expect(structured(await search(token, "parking permit zone")).passages).toHaveLength(3);
  });

  it("will not compare embeddings from two models", async () => {
    const { user, token: other } = await newSignedInUser("Model");
    await testQuery("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'd', 'D')", [user.personalOrgId]);
    await testQuery("INSERT INTO policy_passages VALUES ($1, 'd', 1, 'Parking is free.', 'another-model', $2::vector)", [user.personalOrgId, vectorText(testEmbedding("Parking is free."))]);
    const result = structured(await search(other, "Parking is free."));
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(result.message).toContain("npm run embed");
  });
});

describe("find_products", () => {
  it("finds by meaning, abstains when nothing fits, and says when it is not ready", async () => {
    const { user, token } = await newSignedInUser("Pari");
    await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
    expect(structured(await callTool("find_products", { looking_for: "sweet fruit drink" }, token)).message).toContain("npm run embed");

    // The seed copied the descriptions. Embed them, as npm run embed does.
    const rows = await testQuery("SELECT name, description FROM products WHERE org_id = $1", [user.personalOrgId]);
    expect(rows).toHaveLength(16);
    for (const { name, description } of rows) {
      expect(description, String(name)).toBeTruthy();
      await testQuery("UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4 WHERE org_id = $1 AND name = $2", [
        user.personalOrgId,
        name,
        vectorText(testEmbedding(`${name}. ${description}`)),
        testEmbedder.model,
      ]);
    }
    const found = structured(await callTool("find_products", { looking_for: "sweet cold fruit drink", limit: 2 }, token));
    expect(found.products[0]).toMatchObject({ product: "Mango Juice 1L", category: "Tea & Beverages", list_price: 1.8 });
    expect(found.products.length).toBeLessThanOrEqual(2);
    expect(structured(await callTool("find_products", { looking_for: "laptop" }, token))).toMatchObject({ abstained: true, products: [] });
  });
});

describe("add_policy_document", () => {
  it("replaces the previous version of the same title, all of it", async () => {
    const { token } = await newSignedInUser("Replace");
    expect(structured(await add(token, "Parking", "1. Parking costs five dollars.\n2. Bicycles park free."))).toEqual({ document: "Parking", document_id: "parking", rules: 2, replaced: false });
    expect(structured(await add(token, "PARKING", "1. Parking is free for staff."))).toMatchObject({ document_id: "parking", rules: 1, replaced: true });
    const texts = structured(await search(token, "bicycle parking")).passages.map((p: { text: string }) => p.text);
    expect(texts).toEqual(["1. Parking is free for staff."]);
  });

  it("keeps the old version when the new one is refused", async () => {
    const { token } = await newSignedInUser("Keep");
    await add(token, "Parking", "1. Parking costs five dollars.");
    const tooLarge = await add(token, "Parking", "x".repeat(20_001));
    expect(tooLarge.result?.isError).toBe(true);
    expect(textOf(tooLarge)).toMatch(/too large.*Nothing was saved/s);
    expect(structured(await search(token, "parking")).passages).toHaveLength(1);
  });

  it("never wipes out a document whose title only looks alike", async () => {
    const { token } = await newSignedInUser("Alike");
    await add(token, "Parking < 10", "1. Parking costs five dollars.");
    const reply = await add(token, "Parking > 10", "1. Parking is free.");
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain('"Parking < 10"');
    expect(structured(await search(token, "parking dollars")).passages[0].text).toContain("five dollars");
  });

  it("refuses a member, and saves nothing", async () => {
    const boss = await createUser("Boss");
    const helper = await createUser("Helper");
    await addMember(boss.personalOrgId, helper.userId, "member");
    const token = await connect(helper, boss.personalOrgId);
    const reply = await add(token, "Parking", "1. Parking is free.");
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("403 Forbidden");
    const [row] = await testQuery("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1", [boss.personalOrgId]);
    expect(row?.n).toBe(0);
    // A member may still search.
    expect((await search(token, "parking")).result?.isError).toBeUndefined();
  });

  it("the connector cannot change a passage's text in place (its embedding would go stale)", async () => {
    const [row] = await testQuery("SELECT has_table_privilege('stockroom_app', 'policy_passages', 'UPDATE') AS can", []);
    expect(row?.can).toBe(false);
  });
});

describe("one company's search never returns another company's passage", () => {
  // Nadia's company is shared, Omar's is shared, and Dina's has its own database.
  // All three have a rule about the same thing, so each is the nearest to the others' question.
  const people: Record<string, { user: TestUser; token: string }> = {};
  const RULE = { Nadia: "15%", Omar: "8%", Dina: "5%" };

  beforeAll(async () => {
    for (const [name, percent] of Object.entries(RULE)) {
      const user = await createUser(name);
      if (name === "Dina") await makeDedicated(user.personalOrgId);
      people[name] = { user, token: await connect(user) };
      await add(people[name].token, "Discounts", `1. A rep of ${name} may give a discount of ${percent}.`);
    }
  });

  it.each(Object.entries(RULE))("%s asks the same question and gets only its own rule, %s", async (name, percent) => {
    const { passages } = structured(await search(people[name]!.token, "what discount may a rep give?"));
    expect(passages.map((p: { text: string }) => p.text)).toEqual([`1. A rep of ${name} may give a discount of ${percent}.`]);
  });

  it("asking for another company by name finds nothing of it", async () => {
    const reply = JSON.stringify(await search(people.Nadia!.token, "rep of Omar Dina discount 8% 5%"));
    expect(reply).not.toContain("Omar");
    expect(reply).not.toContain("Dina");
  });

  it("the dedicated company's passages are only in its own database", async () => {
    const count = async (db: "shared" | "enterprise", name: string) =>
      (await testQueryIn(db, "SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [people[name]!.user.personalOrgId]))[0]?.n;
    expect(await count("enterprise", "Dina")).toBe(1);
    expect(await count("shared", "Dina")).toBe(0);
    expect(await count("shared", "Nadia")).toBe(1);
    expect(await count("enterprise", "Nadia")).toBe(0);
  });

  it("a document with the same title in two companies stays two documents", async () => {
    await add(people.Nadia!.token, "Discounts", "1. A rep of Nadia may give a discount of 20%.");
    expect(structured(await search(people.Omar!.token, "what discount may a rep give?")).passages[0].text).toContain("8%");
  });

  it("the Worker under test uses the test embedder", () => {
    expect(env.EMBEDDINGS as string).toBe("test");
  });
});
