import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { COMPARISON_NAMES, compareDesigns, type Comparison } from "./compare";
import { connect, type Row } from "./db";
import type { Identity } from "./identity";
import { listCompanyMembers, type CompanyMember } from "./members";
import { answerQuestion, QUESTION_NAMES, QUESTIONS, type Answer } from "./questions";
import { describeSchema, type TableInfo } from "./schema";

/**
 * Builds a brand-new MCP server for one request, with four read-only tools:
 * - describe_schema           the tables, columns and keys of the sales database
 * - answer_business_question  one of ten fixed business questions
 * - compare_designs           the old flat spreadsheet next to the normalized tables
 * - list_company_members      (admins only, from step 4)
 *
 * The sales data lives in Neon Postgres (env.DATABASE_URL). Sign-in data stays in D1.
 *
 * `identity` is the signed-in caller, already checked by index.ts. Every query
 * gets the caller's company (identity.orgId) as a parameter, so a company only
 * ever sees its own rows. No tool takes a company or user as input, and no
 * tool accepts SQL: the model picks from questions we wrote.
 */
export function createServer(options: { identity: Identity }): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
  const { identity } = options;
  const query = connect(env.DATABASE_URL);

  // Every tool here only reads, and asking twice gives the same answer.
  const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
  const rowsShape = z.array(z.record(z.string(), cell));

  // ---- Tool 1: describe_schema ----
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes Stockroom's sales database: each table, its columns and types, its primary key, foreign keys and other rules, and how many rows the signed-in user's company has in it. " +
        "Use this when the user asks how the data is organized, what a table or key means, or to explain the design (normal forms, relationships). " +
        "Set include_staging to true to also show the old flat spreadsheet table and the in-between 1NF and 2NF tables.",
      inputSchema: z.object({
        include_staging: z
          .boolean()
          .default(false)
          .describe("true to also list the staging tables (the flat spreadsheet and the 1NF and 2NF steps). Defaults to false."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.string()),
            rowsForYourCompany: z.number().optional(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ include_staging }) => {
      let tables: TableInfo[];
      try {
        tables = await describeSchema(query, identity.orgId, include_staging);
      } catch (error) {
        return databaseError(error);
      }
      if (tables.length === 0) {
        return errorResult("The sales tables do not exist yet. The server owner needs to run the migrations (npm run db:migrate).");
      }
      const text = tables
        .map((t) => {
          const name = t.schema === "public" ? t.table : `${t.schema}.${t.table}`;
          const count = t.rowsForYourCompany != null ? ` (${t.rowsForYourCompany} rows for your company)` : "";
          const columns = t.columns.map((c) => `  - ${c.name}: ${c.type}${c.nullable ? "" : ", required"}`).join("\n");
          const rules = t.constraints.map((c) => `  - ${c}`).join("\n");
          return `## ${name}${count}\nColumns:\n${columns}${rules ? `\nKeys and rules:\n${rules}` : ""}`;
        })
        .join("\n\n");
      const empty = tables.some((t) => t.rowsForYourCompany === 0) ? `\n\n${NO_DATA_HINT}` : "";
      return { content: [{ type: "text", text: text + empty }], structuredContent: { tables } };
    },
  );

  // ---- Tool 2: answer_business_question ----
  const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company sales, from the database. Pick the question that matches what the user asks: " +
        `${questionList}. ` +
        "Use from and to to limit the dates, for example last month. Amounts are in US dollars. " +
        "If no question fits, say so instead of guessing: this tool cannot run other queries.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        from: z.iso.date().optional().describe('First day to include, as YYYY-MM-DD, for example "2026-11-01". Leave out to start from the first sale.'),
        to: z.iso.date().optional().describe('Last day to include, as YYYY-MM-DD, for example "2026-11-30". Leave out to include up to the latest sale.'),
        limit: z.number().int().min(1).max(50).default(10).describe("The most rows to return, from 1 to 50. Defaults to 10."),
      }),
      outputSchema: z.object({ question: z.string(), title: z.string(), from: z.string(), to: z.string(), rows: rowsShape }),
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return errorResult(`The from date (${from}) is after the to date (${to}). Swap them and try again.`);
      }
      let answer: Answer;
      try {
        answer = await answerQuestion(query, identity.orgId, question, { from, to, limit });
      } catch (error) {
        return databaseError(error);
      }
      const period = from || to ? ` from ${from ?? "the first sale"} to ${to ?? "the latest sale"}` : " (all time)";
      const text =
        answer.rows.length === 0
          ? `No sales found for your company${period}. ${NO_DATA_HINT}`
          : `${answer.title}${period}. Amounts in US dollars.\n\n${markdownTable(answer.rows)}`;
      return { content: [{ type: "text", text }], structuredContent: answer };
    },
  );

  // ---- Tool 3: compare_designs ----
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Asks the same question of the old flat sales spreadsheet (staging.flat_sales) and of the normalized tables, and lists the differences and the anomalies the flat design causes. " +
        "Use it when the user asks why the spreadsheet was a problem, why normalization matters, or why a customer had two cities or two names. " +
        "customer_cities: a customer's city; customer_names: a customer's name; product_prices: list prices over time and the price paid (the copy kept on purpose); revenue_by_city: totals that come out wrong in the flat table.",
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.string(),
        title: z.string(),
        flat: rowsShape,
        normalized: rowsShape,
        anomalies: z.array(z.string()),
      }),
      annotations: READ_ONLY,
    },
    async ({ comparison }) => {
      let result: Comparison;
      try {
        result = await compareDesigns(query, identity.orgId, comparison);
      } catch (error) {
        return databaseError(error);
      }
      if (result.flat.length === 0 && result.normalized.length === 0) {
        return errorResult(`Your company has no sales data to compare. ${NO_DATA_HINT}`);
      }
      const findings =
        result.anomalies.length === 0
          ? "The two designs agree here: no anomalies found."
          : `What the flat design gets wrong:\n${result.anomalies.map((a) => `- ${a}`).join("\n")}`;
      const text = [
        `${result.title}: flat spreadsheet vs normalized tables.`,
        findings,
        `Flat spreadsheet (staging.flat_sales):\n${markdownTable(result.flat, 30)}`,
        `Normalized tables:\n${markdownTable(result.normalized, 30)}`,
      ].join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );

  // ---- Tool 4: list_company_members (admins only, from step 4) ----
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company, with each person's name, email, role (admin or member) and the date they joined. " +
        "Only company admins may use it; for anyone else it returns a permission error, so do not retry it for a member.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(50).describe("How many members to return, from 1 to 100. Defaults to 50."),
      }),
      outputSchema: z.object({
        members: z.array(
          z.object({ name: z.string(), email: z.string(), role: z.enum(["admin", "member"]), joinedAt: z.string() }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ limit }) => {
      // The role check. identity.role was read from D1 for THIS request,
      // so a demoted admin is refused straight away.
      if (identity.role !== "admin") {
        return errorResult(
          "403 Forbidden: only company admins can list members. You are a member of this company. Ask an admin if you need the list.",
        );
      }
      let members: CompanyMember[];
      try {
        // The company comes from the identity, never from an argument.
        members = await listCompanyMembers(env.DB, identity.orgId, limit);
      } catch {
        return errorResult("The member list could not be read just now. Wait a moment and try again.");
      }
      const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}, joined ${m.joinedAt.slice(0, 10)}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );

  return server;
}

const NO_DATA_HINT =
  "If your company has no sales data at all yet, the server owner can load the sample data with: npm run db:seed -- <your email>";

/**
 * Rows as a Markdown table. The model reads this text (some clients show it
 * nothing else), so it must hold every value the user may ask about.
 */
function markdownTable(rows: Row[], maxRows = 50): string {
  if (rows.length === 0) return "(no rows)";
  const columns = Object.keys(rows[0] ?? {});
  const shown = rows.slice(0, maxRows);
  const lines = [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...shown.map((r) => `| ${columns.map((c) => String(r[c] ?? "")).join(" | ")} |`),
  ];
  if (rows.length > shown.length) lines.push(`(${rows.length - shown.length} more rows not shown)`);
  return lines.join("\n");
}

/** A recoverable error: the model reads the text and can try something else. */
function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/** Turns a database failure into advice the model can act on, and logs the real error for you. */
function databaseError(error: unknown) {
  console.error("Neon query failed:", error);
  const message = error instanceof Error ? error.message : String(error);
  // 42P01 is Postgres's code for "this table does not exist".
  if ((error as { code?: string } | null)?.code === "42P01" || /does not exist/.test(message)) {
    return errorResult("The sales tables are missing. The server owner needs to run the migrations (npm run db:migrate). Do not retry until then.");
  }
  return errorResult("The sales database could not be reached just now. Nothing was changed. Wait a moment and try again.");
}
