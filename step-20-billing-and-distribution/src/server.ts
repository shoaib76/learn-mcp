import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { COMPARISON_NAMES, compareDesigns, type Comparison } from "./compare";
import type { DBAdapter } from "better-auth";
import { registerCompanyTools } from "./company-tools";
import { registerPolicyTools } from "./policy-tools";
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
import { registerBillingTools } from "./billing-tools";
import { registerDashboard } from "./dashboard-tool";
import { registerDraftTools } from "./draft-tools";
import { checkOrderDate, describeOrder, markdownTable, orderDateInput, orderDetailShape } from "./order-output";
import { registerImportTools } from "./import-tools";
import { registerOrderForm } from "./order-form-tool";
import { registerPlaybookTools } from "./playbook-tools";
import { registerReportTools } from "./report-tools";
import { databaseError, errorResult } from "./results";
import { registerSkills } from "./skills";
import type { TenantContext } from "./tenant";
import { registerEvents } from "./event-methods";
import { confirmer, setConfirmer } from "./confirm";
import { guardTools } from "./guard";
import { publishEvents } from "./event-queue";
import { registerTasks } from "./tasks";
import { databaseFor } from "./tenant-router";
import { registerWidgets, showsWidget } from "./widgets";
import { writeLimit } from "./write-limit";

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
 * New in step 7 (see company-tools.ts):
 * - list_my_companies, get_company_settings, update_company_settings,
 *   invite_member and remove_member
 *
 * New in step 8 (see policy-tools.ts):
 * - search_sales_policy, find_products and add_policy_document
 *
 * New in step 9: screens in the chat (see widgets.ts)
 * - list_orders shows a table, get_sales_summary a chart
 * - open_order_form (order-form.ts) shows a form
 *
 * New in step 10: skills (see skills.ts and playbook.ts)
 * - the skills monthly-sales-review and company-playbook
 * - get_company_playbook and update_company_playbook
 *
 * New in step 11: the server remembers, in a Durable Object (see user-state.ts)
 * - add_to_draft, view_draft, clear_draft and submit_draft (draft-tools.ts)
 * - at most 20 writes a minute for each person (write-limit.ts)
 *
 * New in step 12: work in the background, with a queue (see queue-consumer.ts)
 * - bulk_import_orders and get_import_status (import-tools.ts)
 *
 * New in step 13: long jobs that survive a crash, with a Workflow (see report-workflow.ts)
 * - start_sales_report, get_report_status and approve_report (report-tools.ts)
 *
 * New in step 14: long jobs as MCP tasks (see tasks.ts)
 * - generate_sales_report, which answers with a task, and cancel_report
 * - get_report_status now shows a screen
 *
 * New in step 15: events (see events.ts, event-methods.ts and event-queue.ts)
 * - order.created and sales.threshold_reached, by events/poll or a webhook (events/subscribe)
 * - list_recent_events, the same for apps without the Events extension
 *
 * New in step 20: plans and billing (see plans.ts, usage.ts, billing-tools.ts and BILLING.md)
 * - get_my_plan (with a screen) and upgrade_plan (Stripe Checkout, outside the chat)
 * - every tool call counts against the company's monthly limit (guard.ts)
 *
 * `tenant` is the caller's tenant context (company, user, role, tier),
 * resolved ONCE for this request by index.ts. Every database call goes through
 * databaseFor(tenant).run() (tenant-router.ts): it picks the company's
 * database (shared or dedicated) and sets the company for that one
 * transaction, and every query ALSO filters on it (org_id = $1).
 * No tool takes a company or user as input, and no tool accepts SQL.
 */
export function createServer(options: { tenant: TenantContext; authDatabase: () => Promise<DBAdapter> }): McpServer {
  const { tenant } = options;
  // Step 16: confirmations for destructive tools, sealed for this company and user (confirm.ts).
  // The SDK checks every echoed requestState with it BEFORE a tool runs: a changed, expired or
  // someone else's state is refused with "Invalid or expired requestState".
  const confirms = confirmer(tenant, env.CONFIRM_KEY);
  const server = new McpServer(
    { name: "learn-mcp-step-20", version: "3.0.0" },
    { requestState: { verify: (state, ctx) => confirms.codec.verify(state, ctx) } },
  );
  setConfirmer(server, confirms);
  // Step 16: every tool registered below goes through the guard (permission, audit, untrusted text).
  guardTools(server, tenant);
  // The company's database. The tools below never know which one it is.
  const data = databaseFor(tenant);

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
        tables = await data.run((query) => describeSchema(query, tenant.orgId, include_staging), { readOnly: true });
      } catch (error) {
        return databaseError("describe_schema", tenant, error);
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
      const empty = tables.some((t) => t.table === "orders" && t.rowsForYourCompany === 0) ? `\n\n${NO_DATA_HINT}` : "";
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
        "for example 'which customers came back' is repeat_customers and 'what sells slowly' is slow_movers. Call it for each new question, because sales change as orders arrive; do not work the answer out from an earlier chart. The questions: " +
        `${questionList}. ` +
        "Use from and to to limit the dates, for example last month. Amounts are in US dollars. " +
        "To browse, filter or page through orders, use list_orders instead (recent_orders here is only a quick top-N look). " +
        "For revenue by month, product or customer, or any chart or trend, use get_sales_summary instead: it shows a chart, and this tool answers in text only. " +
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
        answer = await data.run((query) => answerQuestion(query, tenant.orgId, question, { from, to, limit }), { readOnly: true });
      } catch (error) {
        return databaseError("answer_business_question", tenant, error);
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
        result = await data.run((query) => compareDesigns(query, tenant.orgId, comparison), { readOnly: true });
      } catch (error) {
        return databaseError("compare_designs", tenant, error);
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
        "Shows the signed-in user's company orders as an interactive TABLE on screen, newest first, one page at a time: order number, date, customer, number of lines and total in US dollars. " +
        "Filter by dates, by customer (part of the name or email) and by product (part of the name: orders that contain it). " +
        "The first page also says how many orders match in total. If there are more, the result has next_cursor: pass it back as cursor, with the SAME filters, to get the next page. " +
        "Only page further when the user asks for more; for totals, use get_sales_summary instead of paging through everything. Use get_order to see one order's lines. " +
        "Use this when the user wants to see, find or browse orders. The user can open an order and load more pages in the table, so where the app shows the table, do not repeat the rows in your reply: add a sentence or two about what stands out. If the app shows no screens, give the rows in your reply.",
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
        // The table sends these back to get the next page.
        filters: z.object({ from: z.string(), to: z.string(), customer: z.string(), product: z.string(), limit: z.number() }).partial().optional(),
      }),
      annotations: READ_ONLY,
      _meta: showsWidget("orders-table"),
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const wrongOrder = checkDates(from, to);
      if (wrongOrder) return wrongOrder;
      let page: OrderPage;
      try {
        page = await data.run((query) => listOrders(query, tenant.orgId, { from, to, customer, product }, limit, cursor), {
          readOnly: true,
        });
      } catch (error) {
        return databaseError("list_orders", tenant, error);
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
      return { content: [{ type: "text", text: lines.join("\n\n") }], structuredContent: { ...page, filters: { from, to, customer, product, limit } } };
    },
  );

  // ---- get_order (new) ----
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
        order = await data.run((query) => getOrder(query, tenant.orgId, order_no), { readOnly: true });
      } catch (error) {
        return databaseError("get_order", tenant, error);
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
        "Shows a CHART on screen of the signed-in user's company sales, with the totals: the number of orders, revenue and average order value for the period, plus a breakdown " +
        "by month (newest months), by product (best sellers first) or by customer (biggest spenders first). Amounts in US dollars. " +
        "Use it when the user asks for ONE chart: 'sales by month', 'chart our best sellers'. " +
        "Step 19: for a forecast, for 'who keeps coming back' (repeat customers), for slow sellers, for targets, for 'how did we do' with the change from before, " +
        "or for anything that needs more than one view, use show_dashboard instead: it can show a forecast and repeat customers, and this tool cannot. " +
        "For a plain answer in text about repeat customers, slow movers or prices sold against the list, use answer_business_question. Where the app shows the chart, do not repeat all its numbers in your reply: say what stands out. If the app shows no screens, give the numbers in your reply.",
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
        limit: z.number(),
      }),
      annotations: READ_ONLY,
      _meta: showsWidget("sales-chart"),
    },
    async ({ group_by, from, to, limit }) => {
      const wrongOrder = checkDates(from, to);
      if (wrongOrder) return wrongOrder;
      let summary: SalesSummary;
      try {
        summary = await data.run((query) => salesSummary(query, tenant.orgId, group_by, { from, to, limit }), { readOnly: true });
      } catch (error) {
        return databaseError("get_sales_summary", tenant, error);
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
        "If the user has not given every detail, or wants to fill in a form, use open_order_form instead. " +
        "For a CSV file or a list of past orders, use bulk_import_orders instead. " +
        "If the user is building the order bit by bit over several messages, use add_to_draft and submit_draft instead. Never use both for the same order. " +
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
        order_date: orderDateInput,
        request_key: z.uuid().optional().describe("Only for the order form, which sends its own id so that one form never records two orders. Leave it out."),
      }),
      outputSchema: orderDetailShape,
      // It adds a new order and changes nothing that exists, so it is not destructive.
      // It is not idempotent: each call records another order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date, request_key }) => {
      const limited = await writeLimit("create_order", tenant);
      if (limited) return limited;
      const checked = checkOrderDate(order_date);
      if ("problem" in checked) return errorResult(checked.problem);
      let order: OrderDetail;
      try {
        order = await data.run((query) => createOrder(query, tenant.orgId, { customer, items, order_date: checked.date, request_key }, tenant.userId));
      } catch (error) {
        if (error instanceof UserFacingError) return errorResult(`${error.message} Nothing was saved.`);
        return databaseError("create_order", tenant, error);
      }
      // The order and its event are saved. Now hand the event to the webhook queue.
      if (!order.already_saved) await publishEvents(tenant);
      return { content: [{ type: "text", text: `${order.already_saved ? "This form was saved before, so nothing new was recorded." : "Saved."} ${describeOrder(order)}` }], structuredContent: order };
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
      // The role check. tenant.role was read from D1 for THIS request,
      // so a demoted admin is refused straight away.
      if (tenant.role !== "admin") {
        return errorResult(
          "403 Forbidden: only company admins can list members. You are a member of this company. Ask an admin if you need the list.",
        );
      }
      let members: CompanyMember[];
      try {
        // The company comes from the tenant context, never from an argument.
        members = await listCompanyMembers(env.DB, tenant.orgId, limit);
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

  // ---- the company tools (new in step 7) ----
  registerCompanyTools(server, { tenant, data, authDatabase: options.authDatabase });

  // ---- search by meaning (new in step 8) ----
  registerPolicyTools(server, { tenant, data });

  // ---- screens in the chat (from step 9) ----
  registerWidgets(server);
  registerOrderForm(server, { tenant, data });
  // Step 19: the intent-driven dashboard (dashboard-tool.ts).
  registerDashboard(server, { tenant, data });
  // Step 20: plans, usage and upgrades (billing-tools.ts).
  registerBillingTools(server, { tenant, data });

  // ---- draft orders (from step 11) ----
  registerDraftTools(server, { tenant, data });

  // ---- bulk imports (new in step 12) ----
  registerImportTools(server, { tenant, data });

  // ---- sales reports (from step 13), and the same as MCP tasks (new in step 14) ----
  registerReportTools(server, { tenant, data });
  registerTasks(server, { tenant, data });

  // ---- events (new in step 15) ----
  registerEvents(server, { tenant, data });

  // ---- skills (from step 10) ----
  registerPlaybookTools(server, { tenant, data });
  registerSkills(server, { tenant, data });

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
