/**
 * The plain report tools (step 13), in front of the Workflow in report-workflow.ts. From step 14 they
 * are the fallback for apps without MCP Tasks (tasks.ts):
 * - start_sales_report  starts a run and answers at once with its id
 * - get_report_status   how far the run is, and the report. Shows a screen (new in step 14)
 * - approve_report      admins only: sends the approval that the run waits for
 * - cancel_report       stops a run that is not ready yet (new in step 14)
 */
import { chargeForReport, refundReport } from "./billing-tools";
import { confirmationInput, confirmerOf } from "./confirm";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { CompanyError, requireAdmin } from "./company";
import { currentReport, periodName, reportResult, startRun, stopRun, type Caller } from "./report-runs";
import { APPROVAL_EVENT, type Approval } from "./report-workflow";
import { readReport, type FoundReport } from "./reports";
import { databaseError, errorResult } from "./results";
import { showsWidget } from "./widgets";
import { writeLimit } from "./write-limit";

const statusShape = z.object({
  report_id: z.string(),
  from: z.string().describe("The first month"),
  to: z.string().describe("The last month, included"),
  status: z.enum(["confirming", "running", "waiting", "published", "refused", "expired", "failed", "cancelled"]).describe("confirming = waiting for the user's yes; waiting = ready, and waiting for an admin's approval"),
  step: z.string().describe("What the run is doing now"),
  orders_expected: z.number(),
  orders_read: z.number(),
  reason: z.string().optional().describe("Why the run was stopped"),
  report: z
    .object({
      from: z.string(),
      to: z.string(),
      orders: z.number(),
      revenue: z.number(),
      average_order_value: z.number(),
      months: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
      top_products: z.array(z.object({ name: z.string(), revenue: z.number(), quantity: z.number() })),
      top_customers: z.array(z.object({ name: z.string(), revenue: z.number(), orders: z.number() })),
    })
    .optional()
    .describe("The report, once it is ready"),
});

/** The same words whether the report does not exist or is one this person may not see. */
const notFound = (id: string) => errorResult(`No report ${id} was found. Leave report_id out of get_report_status to see the newest report.`);

export function registerReportTools(server: McpServer, caller: Caller): void {
  const { tenant, data } = caller;

  // ---- start_sales_report ----
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts a full sales report for one calendar year, made in the background, and answers right away with a report_id. Use get_report_status to follow it. " +
        "When the report is ready it waits for a company admin to approve it (approve_report), and is then published to everyone in the company. " +
        "Prefer generate_sales_report, which does the same for any period. Use this one when the user asks for it, or when generate_sales_report does not work in this app.",
      inputSchema: z.object({ year: z.int().min(2000).max(2100).describe("The calendar year, for example 2026"), confirmation: confirmationInput }),
      outputSchema: z.object({
        report_id: z.string(),
        year: z.number(),
        already_running: z.boolean().describe("true when the user's report for this year was already being made, so nothing new was started"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year, confirmation }, ctx) => {
      const limited = await writeLimit("start_sales_report", tenant);
      if (limited) return limited;
      // Step 20: the plan must include reports, and a report uses part of the month's calls.
      const charge = await chargeForReport(server, ctx, "start_sales_report", caller, { from: `${year}-01`, to: `${year}-12` }, { year }, confirmation);
      if (charge) return charge as never;
      const period = { from: `${year}-01`, to: `${year}-12` };
      const run = await startRun("start_sales_report", caller, period, false);
      // Step 20: nothing new started, so the calls counted for it are given back.
      if (run.problem || !run.isNew) await refundReport(tenant, period);
      if (run.problem) return run.problem;
      const { reportId, isNew } = run;
      const text = isNew
        ? `Report ${reportId} for ${year} has started. Tell the user, and check with get_report_status in about 10 seconds.`
        : `The user's report for ${year} is already being made (${reportId}), so nothing new was started. Check it with get_report_status.`;
      return { content: [{ type: "text", text }], structuredContent: { report_id: reportId, year, already_running: !isNew } };
    },
  );

  // ---- get_report_status ----
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows on SCREEN how far a sales report is and, once it is ready, the report itself. The screen keeps itself up to date. People see their own reports and published ones; admins see all of their company's. " +
        "If it is still running, tell the user, and check again only after about 10 seconds. If it is waiting, show the user the report and say that an admin must approve it.",
      inputSchema: z.object({ report_id: z.uuid().optional().describe("The report id, or task id. Leave out for the newest report.") }),
      outputSchema: statusShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("task-status"),
    },
    async ({ report_id }) => {
      let found: FoundReport | undefined;
      try {
        found = await currentReport(caller, report_id);
      } catch (error) {
        return databaseError("get_report_status", tenant, error);
      }
      if (!found) return report_id ? notFound(report_id) : errorResult("There is no report yet. Start one with generate_sales_report.");
      return reportResult(found.row);
    },
  );

  // ---- approve_report (admins only) ----
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approves a report that is waiting, so it is published to everyone in the company. Only company admins may use it; for a member it returns a permission error, so do not retry it. " +
        "Use it ONLY when the user has seen the report and clearly says to approve or publish it. Never approve by yourself.",
      inputSchema: z.object({ report_id: z.uuid().describe("The id of the report that is waiting"), confirmation: confirmationInput }),
      outputSchema: z.object({ report_id: z.string(), already_published: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id, confirmation }, ctx) => {
      const limited = await writeLimit("approve_report", tenant);
      if (limited) return limited;
      let found: FoundReport | undefined;
      try {
        requireAdmin(tenant, "approve reports");
        // Reads only this company's reports, so an id from another company is not found.
        found = await data.run((query) => readReport(query, tenant, report_id), { readOnly: true });
      } catch (error) {
        if (error instanceof CompanyError) return errorResult(error.message);
        return databaseError("approve_report", tenant, error);
      }
      if (!found) return notFound(report_id);
      const { row } = found;
      if (row.status === "published") {
        return { content: [{ type: "text", text: "This report is already published." }], structuredContent: { report_id, already_published: true } };
      }
      if (row.status === "running" || row.status === "confirming") return errorResult("This report is not ready yet. Check it with get_report_status, show it to the user, and then ask.");
      if (row.status !== "waiting") return errorResult(`This report cannot be approved, because it ended as ${row.status}. Start a new one with generate_sales_report.`);
      // Step 16: publishing shows the report to the whole company and cannot be taken back,
      // so the user types "publish" first.
      const check = await confirmerOf(server).confirm(ctx, "approve_report", { report_id }, {
        summary: `Publish the sales report for ${periodName(row)} to everyone in this company. It cannot be unpublished.`,
        word: "publish",
      }, confirmation);
      if (!check.ok) return check.result as never;
      try {
        const run = await env.SALES_REPORTS.get(report_id);
        await run.sendEvent({ type: APPROVAL_EVENT, payload: { userId: tenant.userId, requestId: tenant.requestId } satisfies Approval });
      } catch {
        console.error(JSON.stringify({ event: "report_approve_error", requestId: tenant.requestId, orgId: tenant.orgId, reportId: report_id }));
        return errorResult("The approval could not be sent. Check the report with get_report_status, and try again if it is still waiting.");
      }
      const text = "The approval was sent. The report is published in a few seconds: check with get_report_status before you tell the user that it is done.";
      return { content: [{ type: "text", text }], structuredContent: { report_id, already_published: false } };
    },
  );

  // ---- cancel_report ----
  server.registerTool(
    "cancel_report",
    {
      title: "Stop a sales report",
      description:
        "Stops a sales report that the user started themselves and that is not ready yet. A finished report cannot be stopped. " +
        "Use it when the user asks to stop or cancel a report and the app has no way to stop the task itself.",
      inputSchema: z.object({ report_id: z.uuid().describe("The report id, or task id") }),
      outputSchema: z.object({ report_id: z.string(), stopped: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }) => {
      const limited = await writeLimit("cancel_report", tenant);
      if (limited) return limited;
      try {
        if (await stopRun(caller, report_id)) return { content: [{ type: "text", text: "The report was stopped." }], structuredContent: { report_id, stopped: true } };
        const found = await currentReport(caller, report_id);
        if (!found) return notFound(report_id);
        const text = found.isMine ? `There is nothing to stop: the report is already ${found.row.status}.` : "Only the person who started a report can stop it.";
        return { content: [{ type: "text", text }], structuredContent: { report_id, stopped: false } };
      } catch (error) {
        return databaseError("cancel_report", tenant, error);
      }
    },
  );
}
