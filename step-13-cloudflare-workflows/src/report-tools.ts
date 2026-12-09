/**
 * The report tools (step 13), in front of the Workflow in report-workflow.ts:
 * - start_sales_report  starts a run and answers at once with its id
 * - get_report_status   how far the run is, and the report
 * - approve_report      admins only: sends the approval that the run waits for
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { CompanyError, requireAdmin } from "./company";
import { markdownTable } from "./order-output";
import { APPROVAL_EVENT, type Approval } from "./report-workflow";
import { endReport, readReport, startReport, type ReportParams, type ReportRow } from "./reports";
import { databaseError, errorResult } from "./results";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { writeLimit } from "./write-limit";

const statusShape = z.object({
  report_id: z.string(),
  year: z.number(),
  status: z.enum(["running", "waiting", "published", "refused", "expired", "failed"]).describe("waiting = ready, and waiting for an admin's approval"),
  step: z.string().describe("What the run is doing now"),
  reason: z.string().optional().describe("Why the run was stopped"),
  report: z
    .object({
      year: z.number(),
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

const isOpen = (row: ReportRow | undefined): row is ReportRow => row?.status === "running" || row?.status === "waiting";

export function registerReportTools(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  // ---- start_sales_report ----
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts a full sales report for one calendar year, made in the background, and answers right away with a report_id. Use get_report_status to follow it. " +
        "When the report is ready it waits for a company admin to approve it (approve_report), and is then published to everyone in the company. " +
        "Use it when the user asks for a yearly or year-end report. For a quick total, use get_sales_summary.",
      inputSchema: z.object({ year: z.int().min(2000).max(2100).describe("The calendar year, for example 2026") }),
      outputSchema: z.object({
        report_id: z.string(),
        year: z.number(),
        already_running: z.boolean().describe("true when the user's report for this year was already being made, so nothing new was started"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await writeLimit("start_sales_report", tenant);
      if (limited) return limited;
      const envelope = tenantEnvelope(tenant);
      let started: Awaited<ReturnType<typeof startReport>>;
      try {
        started = await data.run((query) => startReport(query, envelope, year));
      } catch (error) {
        return databaseError("start_sales_report", tenant, error);
      }
      if (!started) return errorResult(`Your company has no orders in ${year}, so no report was started. Ask the user for another year.`);
      const { reportId, isNew } = started;
      if (isNew) {
        try {
          await env.SALES_REPORTS.create({ id: reportId, params: { tenant: envelope, year } satisfies ReportParams });
        } catch {
          console.error(JSON.stringify({ event: "report_start_error", requestId: tenant.requestId, orgId: tenant.orgId, reportId }));
          await data.run((query) => endReport(query, envelope, reportId, "failed", "The report could not be started.")).catch(() => undefined);
          return errorResult("The report could not be started just now. Wait a moment and try again.");
        }
      }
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
        "Shows how far a yearly sales report is and, once it is ready, the report itself. People see their own reports and published ones; admins see all of their company's. " +
        "If it is still running, tell the user and wait about 10 seconds before checking again. If it is waiting, show the user the report and say that an admin must approve it.",
      inputSchema: z.object({ report_id: z.uuid().optional().describe("The id start_sales_report gave. Leave out for the newest report.") }),
      outputSchema: statusShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }) => {
      const read = () => data.run((query) => readReport(query, tenant, report_id), { readOnly: true });
      let row: ReportRow | undefined;
      try {
        row = await read();
        // The run may have died without writing it down (say, because Neon was away). Then Cloudflare knows.
        if (isOpen(row) && (await runIsDead(row.report_id))) {
          row = await read(); // it may have ended well between the two looks
          if (isOpen(row)) row = { ...row, status: "failed", step: "Stopped", reason: "The run stopped because of an error. Start a new report." };
        }
      } catch (error) {
        return databaseError("get_report_status", tenant, error);
      }
      if (!row) return report_id ? notFound(report_id) : errorResult("There is no report yet. Start one with start_sales_report.");
      return { content: [{ type: "text", text: describeReport(row) }], structuredContent: row };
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
      inputSchema: z.object({ report_id: z.uuid().describe("The id of the report that is waiting") }),
      outputSchema: z.object({ report_id: z.string(), already_published: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }) => {
      const limited = await writeLimit("approve_report", tenant);
      if (limited) return limited;
      let row: ReportRow | undefined;
      try {
        requireAdmin(tenant, "approve reports");
        // Reads only this company's reports, so an id from another company is not found.
        row = await data.run((query) => readReport(query, tenant, report_id), { readOnly: true });
      } catch (error) {
        if (error instanceof CompanyError) return errorResult(error.message);
        return databaseError("approve_report", tenant, error);
      }
      if (!row) return notFound(report_id);
      if (row.status === "published") {
        return { content: [{ type: "text", text: "This report is already published." }], structuredContent: { report_id, already_published: true } };
      }
      if (row.status === "running") return errorResult("This report is not ready yet. Check it with get_report_status, show it to the user, and then ask.");
      if (row.status !== "waiting") return errorResult(`This report cannot be approved, because it ended as ${row.status}. Start a new one with start_sales_report.`);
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
}

/** Whether Cloudflare says that this run is over, or does not know it any more. When in doubt, no. */
async function runIsDead(reportId: string): Promise<boolean> {
  try {
    const { status } = await (await env.SALES_REPORTS.get(reportId)).status();
    return status === "errored" || status === "terminated" || status === "complete";
  } catch (error) {
    return String(error).includes("not_found");
  }
}

function describeReport(row: ReportRow): string {
  const lines = [`Report ${row.report_id} for ${row.year}: ${row.status}. ${row.step}.`];
  if (row.reason) lines.push(row.reason);
  const r = row.report;
  if (r) {
    lines.push(`${r.orders} orders, $${r.revenue.toFixed(2)} in all, $${r.average_order_value.toFixed(2)} on average.`);
    lines.push(`By month:\n${markdownTable(r.months)}`, `Best products:\n${markdownTable(r.top_products)}`, `Best customers:\n${markdownTable(r.top_customers)}`);
  }
  if (row.status === "running") lines.push("It is still being made. Check again in about 10 seconds.");
  if (row.status === "waiting") lines.push("It is ready, but not published. Show it to the user. An admin can publish it with approve_report, if the user says so.");
  return lines.join("\n\n");
}
