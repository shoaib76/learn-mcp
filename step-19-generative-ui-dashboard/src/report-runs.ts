/**
 * Starting, reading and stopping a report's run. Shared by the plain tools (report-tools.ts)
 * and the MCP tasks (tasks.ts), so both do exactly the same.
 */
import { env } from "cloudflare:workers";
import { markdownTable } from "./order-output";
import { cancelReport, endReport, readReport, startReport, type FoundReport, type Period, type ReportParams, type ReportRow } from "./reports";
import { databaseError, errorResult } from "./results";
import { span } from "./telemetry";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";

export type Caller = { tenant: TenantContext; data: TenantData };

/** "2026", for a whole year, or "2025-06 to 2026-11". */
export const periodName = ({ from, to }: Period): string =>
  from.endsWith("-01") && to === `${from.slice(0, 4)}-12` ? from.slice(0, 4) : from === to ? from : `${from} to ${to}`;

/** Records the report and starts its Workflow run. The run's id is the report's id. */
export async function startRun(tool: string, { tenant, data }: Caller, period: Period, confirm: boolean) {
  const envelope = tenantEnvelope(tenant);
  let started: Awaited<ReturnType<typeof startReport>>;
  try {
    started = await data.run((query) => startReport(query, envelope, period, confirm));
  } catch (error) {
    return { problem: databaseError(tool, tenant, error) };
  }
  if (!started) return { problem: errorResult(`Your company has no orders in ${periodName(period)}, so no report was started. Ask the user for other dates.`) };
  const { reportId, isNew } = started;
  if (isNew) {
    try {
      await span("workflow.create", { "workflow.name": "sales-reports", "org.id": tenant.orgId }, () =>
        env.SALES_REPORTS.create({ id: reportId, params: { tenant: envelope, period, confirm } satisfies ReportParams }),
      );
    } catch {
      console.error(JSON.stringify({ event: "report_start_error", requestId: tenant.requestId, orgId: tenant.orgId, reportId }));
      await data.run((query) => endReport(query, envelope, reportId, "failed", "The report could not be started.")).catch(() => undefined);
      return { problem: errorResult("The report could not be started just now. Wait a moment and try again.") };
    }
  }
  return { reportId, isNew };
}

const isOpen = ({ row: { status } }: FoundReport): boolean => status === "confirming" || status === "running" || status === "waiting";

/** The report as it is now, or undefined when there is none that the caller may see. */
export async function currentReport({ tenant, data }: Caller, reportId?: string): Promise<FoundReport | undefined> {
  const read = () => data.run((query) => readReport(query, tenant, reportId), { readOnly: true });
  let found = await read();
  // The run may have died without writing it down (say, because Neon was away). Then Cloudflare knows.
  if (found && isOpen(found) && (await runIsDead(found.row.report_id))) {
    found = await read(); // it may have ended well between the two looks
    if (found && isOpen(found)) found = { ...found, row: { ...found.row, status: "failed", step: "Stopped", reason: "The run stopped because of an error. Start a new report." } };
  }
  return found;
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

/** Stops a report of the caller's own, if it is not ready yet. False when there was nothing to stop. */
export async function stopRun({ tenant, data }: Caller, reportId: string): Promise<boolean> {
  // First in Neon, so that nothing more can be saved. Then the run itself.
  if (!(await data.run((query) => cancelReport(query, tenantEnvelope(tenant), reportId)))) return false;
  try {
    await (await env.SALES_REPORTS.get(reportId)).terminate();
  } catch {
    // Not a problem for the user: the run finds out at its next step, and stops by itself.
    console.error(JSON.stringify({ event: "report_terminate_error", requestId: tenant.requestId, orgId: tenant.orgId, reportId }));
  }
  return true;
}

/** A report as a tool's result. */
export function reportResult(row: ReportRow) {
  return { content: [{ type: "text" as const, text: describeReport(row) }], structuredContent: row };
}

function describeReport(row: ReportRow): string {
  const lines = [`Report ${row.report_id} for ${periodName(row)}: ${row.status}. ${row.step}.`];
  if (row.reason) lines.push(row.reason);
  const r = row.report;
  if (r) {
    lines.push(`${r.orders} orders, $${r.revenue.toFixed(2)} in all, $${r.average_order_value.toFixed(2)} on average.`);
    lines.push(`By month:\n${markdownTable(r.months, r.months.length)}`, `Best products:\n${markdownTable(r.top_products)}`, `Best customers:\n${markdownTable(r.top_customers)}`);
  }
  if (row.status === "confirming") lines.push("It starts when the user answers the question that their app shows. To stop it instead, use cancel_report.");
  if (row.status === "running") lines.push(`It is still being made: ${row.orders_read} of ${row.orders_expected} orders read. Check again in about 10 seconds.`);
  if (row.status === "waiting") lines.push("It is ready, but not published. Show it to the user. An admin can publish it with approve_report, if the user says so.");
  return lines.join("\n\n");
}
