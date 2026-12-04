import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { COMPARISON_NAMES, compareDesigns, type Comparison } from "./compare";
import { openDatabase, type Row } from "./db";
import type { Identity } from "./identity";
import { listCompanyMembers, type CompanyMember } from "./members";
import {
  createOrder,
  getOrder,
  listOrders,
  orderNotFound,
  salesSummary,
  SUMMARY_GROUPS,
  UserFacingError,
  type OrderDetail,
  type OrderPage,
  type SalesSummary,
} from "./orders";
import { answerQuestion, QUESTION_NAMES, QUESTIONS, type Answer } from "./questions";
import { describeSchema, type TableInfo } from "./schema";
import { forTenant } from "./tenant";

/**
 * Builds a brand-new MCP server for one request.
 *
 * From step 5 (read-only):
 * - describe_schema           the tables, columns and keys of the sales database
 * - answer_business_question  one of ten fixed business questions
 * - compare_designs           the old flat spreadsheet next to the normalized tables
 * - list_company_members      (admins only, from step 4)
 * New in step 6:
 * - list_orders               orders with filters, one page at a time
 * - get_order                 one order with its lines
 * - get_sales_summary         totals by month, product or customer
 * - create_order              records a new order (the first tool that writes)
 *
 * `identity` is the signed-in caller, already checked by index.ts. Every
 * database call goes through forTenant (tenant.ts), which sets the caller's
 * company for that one transaction, and every query ALSO filters on it
 * (org_id = $1). No tool takes a company or user as input, and no tool accepts SQL.
 */
export function createServer(options: { identity: Identity }): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  const { identity } = options;
  // Hyperdrive gives us a connection string for its pool. It logs in as
  // stockroom_app, the role that cannot skip row-level security.
  const db = openDatabase(env.HYPERDRIVE.connectionString);

  // Tools that only read: asking twice gives the same answer.
  const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
  const rowsShape = z.array(z.record(z.string(), cell));
  const date = (what: string) => z.iso.date().optional().describe(what);

  // ---- describe_schema ----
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
        tables = await forTenant(db, identity, (query) => describeSchema(query, identity.orgId, include_staging), { readOnly: true });
      } catch (error) {
        return databaseError("describe_schema", identity.orgId, error);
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

  // ---- answer_business_question ----
  const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company sales, from the database. Pick the question that matches what the user asks: " +
        `${questionList}. ` +
        "Use from and to to limit the dates, for example last month. Amounts are in US dollars. " +
        "To browse, filter or page through orders, use list_orders instead (recent_orders here is only a quick top-N look). " +
        "For plain totals by month, product or customer, get_sales_summary also gives the overall totals. " +
        "If no question fits, say so instead of guessing: this tool cannot run other queries.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        from: date('First day to include, as YYYY-MM-DD, for example "2026-11-01". Leave out to start from the first sale.'),
        to: date('Last day to include, as YYYY-MM-DD, for example "2026-11-30". Leave out to include up to the latest sale.'),
        limit: z.number().int().min(1).max(50).default(10).describe("The most rows to return, from 1 to 50. Defaults to 10."),
      }),
      outputSchema: z.object({ question: z.string(), title: z.string(), from: z.string(), to: z.string(), rows: rowsShape }),
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      const wrongOrder = checkDates(from, to);
      if (wrongOrder) return wrongOrder;
      let answer: Answer;
      try {
        answer = await forTenant(db, identity, (query) => answerQuestion(query, identity.orgId, question, { from, to, limit }), { readOnly: true });
      } catch (error) {
        return databaseError("answer_business_question", identity.orgId, error);
      }
      const period = describePeriod(from, to);
      const text =
        answer.rows.length === 0
          ? `No sales found for your company${period}. ${NO_DATA_HINT}`
          : `${answer.title}${period}. Amounts in US dollars.\n\n${markdownTable(answer.rows)}`;
      return { content: [{ type: "text", text }], structuredContent: answer };
    },
  );

  // ---- compare_designs ----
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
        result = await forTenant(db, identity, (query) => compareDesigns(query, identity.orgId, comparison), { readOnly: true });
      } catch (error) {
        return databaseError("compare_designs", identity.orgId, error);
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

  // ---- list_orders (new) ----
  const orderShape = z.object({ order_no: z.string(), order_date: z.string(), customer: z.string(), lines: z.number(), total: z.number() });
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company orders, newest first, one page at a time: order number, date, customer, number of lines and total in US dollars. " +
        "Filter by dates, by customer (part of the name or email) and by product (part of the name: orders that contain it). " +
        "The first page also says how many orders match in total. If there are more, the result has next_cursor: pass it back as cursor, with the SAME filters, to get the next page. " +
        "Only page further when the user asks for more; for totals, use get_sales_summary instead of paging through everything. Use get_order to see one order's lines.",
      inputSchema: z.object({
        from: date('First order date to include, as YYYY-MM-DD, for example "2026-11-01".'),
        to: date('Last order date to include, as YYYY-MM-DD, for example "2026-11-30".'),
        customer: z.string().trim().min(1).max(100).optional().describe('Part of the customer\'s name or email, for example "karachi". Not case-sensitive.'),
        product: z.string().trim().min(1).max(100).optional().describe('Part of a product name, for example "basmati". Not case-sensitive.'),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, from 1 to 50. Defaults to 20."),
        cursor: z.string().max(200).optional().describe("The next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(orderShape),
        next_cursor: z.string().optional(),
        matching: z.object({ orders: z.number(), revenue: z.number() }).optional(),
      }),
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const wrongOrder = checkDates(from, to);
      if (wrongOrder) return wrongOrder;
      let page: OrderPage;
      try {
        page = await forTenant(db, identity, (query) => listOrders(query, identity.orgId, { from, to, customer, product }, limit, cursor), {
          readOnly: true,
        });
      } catch (error) {
        return databaseError("list_orders", identity.orgId, error);
      }
      const lines: string[] = [];
      if (page.matching) {
        lines.push(
          page.matching.orders === 0
            ? `No orders match these filters in your company.`
            : `${page.matching.orders} order(s) match, worth $${page.matching.revenue.toFixed(2)} in total. Showing the newest ${page.orders.length}.`,
        );
      } else {
        lines.push(`The next ${page.orders.length} order(s):`);
      }
      if (page.orders.length > 0) lines.push(markdownTable(page.orders));
      lines.push(page.next_cursor ? `More orders: call list_orders again with the same filters and cursor "${page.next_cursor}".` : "That is the last page.");
      return { content: [{ type: "text", text: lines.join("\n\n") }], structuredContent: page };
    },
  );

  // ---- get_order (new) ----
  const lineShape = z.object({ line_no: z.number(), product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() });
  const orderDetailShape = z.object({
    order_no: z.string(),
    order_date: z.string(),
    customer: z.string(),
    customer_email: z.string(),
    lines: z.array(lineShape),
    total: z.number(),
  });
  server.registerTool(
    "get_order",
    {
      title: "Show one order",
      description:
        "Shows one order of the signed-in user's company by its order number (for example SO-0244): the date, the customer and every line with product, quantity, the price paid and the line total.",
      inputSchema: z.object({
        order_no: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^SO-\d{1,8}$/, "An order number looks like SO-0244.")
          .describe('The order number, for example "SO-0244".'),
      }),
      outputSchema: orderDetailShape,
      annotations: READ_ONLY,
    },
    async ({ order_no }) => {
      let order: OrderDetail | undefined;
      try {
        order = await forTenant(db, identity, (query) => getOrder(query, identity.orgId, order_no), { readOnly: true });
      } catch (error) {
        return databaseError("get_order", identity.orgId, error);
      }
      if (!order) return errorResult(orderNotFound(order_no));
      return { content: [{ type: "text", text: describeOrder(order) }], structuredContent: order };
    },
  );

  // ---- get_sales_summary (new) ----
  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Totals for the signed-in user's company sales: the number of orders, revenue and average order value for the period, plus a breakdown " +
        "by month (newest months), by product (best sellers first) or by customer (biggest spenders first). Amounts in US dollars. " +
        "Use it for questions like 'how did we do this year', 'sales by month' or 'top customers this quarter' instead of paging through list_orders.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("Break the totals down by month, product or customer."),
        from: date('First day to include, as YYYY-MM-DD. Leave out to start from the first sale.'),
        to: date('Last day to include, as YYYY-MM-DD. Leave out to include up to the latest sale.'),
        limit: z.number().int().min(1).max(50).default(12).describe("The most groups to return, from 1 to 50. Defaults to 12."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        from: z.string(),
        to: z.string(),
        totals: z.object({ orders: z.number(), revenue: z.number(), average_order_value: z.number() }),
        rows: rowsShape,
      }),
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }) => {
      const wrongOrder = checkDates(from, to);
      if (wrongOrder) return wrongOrder;
      let summary: SalesSummary;
      try {
        summary = await forTenant(db, identity, (query) => salesSummary(query, identity.orgId, group_by, { from, to, limit }), { readOnly: true });
      } catch (error) {
        return databaseError("get_sales_summary", identity.orgId, error);
      }
      const period = describePeriod(from, to);
      const { totals } = summary;
      const text =
        totals.orders === 0
          ? `No sales found for your company${period}. ${NO_DATA_HINT}`
          : `Sales${period}: ${totals.orders} orders, $${totals.revenue.toFixed(2)} revenue, $${totals.average_order_value.toFixed(2)} average order value.\n\n` +
            `By ${group_by}:\n${markdownTable(summary.rows)}`;
      return { content: [{ type: "text", text }], structuredContent: summary };
    },
  );

  // ---- create_order (new: the first tool that writes) ----
  server.registerTool(
    "create_order",
    {
      title: "Record a new order",
      description:
        "Records a new sales order for the signed-in user's company: one existing customer and one or more existing products with quantities. " +
        "The order number is given automatically (the next SO- number), and each line is charged at the product's current list price. " +
        "The order and all its lines are saved together, or not at all. It does not create new customers or products: if a name is not found, ask the user to check it. " +
        "Repeat the order back to the user and get their OK before calling it: calling it twice records two orders.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(200).describe("The customer's exact name or email, for example \"Karachi Foods\". Not case-sensitive."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe('The exact product name, for example "Basmati Rice 5kg". Not case-sensitive.'),
              quantity: z.number().int().min(1).max(10_000).describe("How many units, from 1 to 10,000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("The products on the order, from 1 to 20, each product once."),
        order_date: z.iso
          .date()
          .optional()
          .describe(
            "The order date, as YYYY-MM-DD. Pass the user's own date for 'today' when you know it: left out, the server uses today's date in UTC, " +
              "which can be a day ahead of or behind the user's. It cannot be in the future.",
          ),
      }),
      outputSchema: orderDetailShape,
      // It adds a new order and changes nothing that exists, so it is not destructive.
      // It is not idempotent: each call records another order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date }) => {
      const today = new Date().toISOString().slice(0, 10);
      const orderDate = order_date ?? today;
      // The server's clock is UTC. A user east of UTC can already be on "tomorrow",
      // so one day ahead of UTC is still today for someone, and is allowed.
      const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (orderDate > latest) return errorResult(`The order date ${orderDate} is in the future. Use today (${today}) or an earlier date.`);
      if (orderDate < "2000-01-01") return errorResult(`The order date ${orderDate} is too far in the past. Check the year.`);
      let order: OrderDetail;
      try {
        order = await forTenant(db, identity, (query) => createOrder(query, identity.orgId, { customer, items, order_date: orderDate }));
      } catch (error) {
        if (error instanceof UserFacingError) return errorResult(`${error.message} Nothing was saved.`);
        return databaseError("create_order", identity.orgId, error);
      }
      return { content: [{ type: "text", text: `Saved. ${describeOrder(order)}` }], structuredContent: order };
    },
  );

  // ---- list_company_members (admins only, from step 4) ----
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

/** A recoverable error when the from date is after the to date, or undefined when they are fine. */
function checkDates(from?: string, to?: string) {
  return from && to && from > to ? errorResult(`The from date (${from}) is after the to date (${to}). Swap them and try again.`) : undefined;
}

function describePeriod(from?: string, to?: string): string {
  return from || to ? ` from ${from ?? "the first sale"} to ${to ?? "the latest sale"}` : " (all time)";
}

function describeOrder(order: OrderDetail): string {
  const lines = order.lines.map((l) => ({ line: l.line_no, product: l.product, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total }));
  return `Order ${order.order_no} on ${order.order_date} for ${order.customer} (${order.customer_email}). Total $${order.total.toFixed(2)}.\n\n${markdownTable(lines)}`;
}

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

/**
 * Turns a failure into advice the model can act on.
 *
 * The log line holds only the tool, the company, the Postgres error code and
 * the time (book lesson 19.10): never the error message, which can quote a
 * row ("Key (email)=(...) already exists"), and never SQL or the connection
 * string. The model gets a general message, never Postgres's own words.
 */
function databaseError(tool: string, orgId: string, error: unknown) {
  // A mistake the model can fix (a bad cursor...): its message was written to be shown.
  if (error instanceof UserFacingError) return errorResult(error.message);
  const code = (error as { code?: unknown } | null)?.code;
  console.error(JSON.stringify({ event: "database_error", tool, orgId, code: typeof code === "string" ? code : "unknown" }));
  // 42P01 is Postgres's code for "this table does not exist".
  if (code === "42P01") {
    return errorResult("The sales tables are missing. The server owner needs to run the migrations (npm run db:migrate). Do not retry until then.");
  }
  return errorResult("The sales database could not be reached just now. Nothing was changed. Wait a moment and try again.");
}
