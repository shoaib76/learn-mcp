/**
 * show_dashboard (step 19): the model picks the panels from the user's request, and this
 * tool fills them for the caller's company. See src/dashboard.ts for the panels.
 *
 * Where the data comes from:
 *   kpis, chart, table, forecast   Neon (the company's database, through the tenant router)
 *   targets                        Neon (the company playbook, step 10)
 *   my_work                        the user's draft (Durable Object, step 11), their newest
 *                                  import (queue, step 12) and their newest report (Workflow, step 13)
 *
 * The company and the user come only from the verified token (tenant), never from the
 * arguments. Each panel that fails says so on its own, so one slow part never hides the rest.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  chartPanel,
  dashboardShape,
  describePanel,
  forecastPanel,
  kpisPanel,
  panelRequest,
  tablePanel,
  type Dashboard,
  type Panel,
  type PanelRequest,
  type Period,
} from "./dashboard";
import type { Query } from "./db";
import { readStatus } from "./imports";
import { readPlaybook } from "./playbook";
import { currentReport, periodName } from "./report-runs";
import { errorResult } from "./results";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { userStateOf } from "./user-state";
import { showsWidget } from "./widgets";

export const MAX_PANELS = 4;

export function registerDashboard(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  /** One read-only transaction on the company's database. */
  const read = <T>(work: (query: Query) => Promise<T>): Promise<T> => data.run(work, { readOnly: true });

  async function myWork(): Promise<Panel> {
    const items: { label: string; value: string }[] = [];
    try {
      const draft = await userStateOf(tenant).getDraft();
      const units = draft?.items.reduce((sum, i) => sum + i.quantity, 0) ?? 0;
      items.push({
        label: "Draft order",
        value: draft ? `${draft.customer?.name ?? "no customer yet"}: ${draft.items.length} product(s), ${units} unit(s). Not recorded until submitted.` : "No draft.",
      });
    } catch {
      items.push({ label: "Draft order", value: "Could not be read just now." });
    }
    try {
      const status = await read((query) => readStatus(query, tenantEnvelope(tenant)));
      items.push({
        label: "Newest import",
        value: status ? `${status.status}: ${status.rows_done} of ${status.rows_total} rows saved, ${status.rows_failed} failed.` : "No imports.",
      });
    } catch {
      items.push({ label: "Newest import", value: "Could not be read just now." });
    }
    try {
      const report = await currentReport({ tenant, data });
      items.push({ label: "Newest report", value: report ? `${periodName(report.row)}: ${report.row.status}. ${report.row.step}.` : "No reports." });
    } catch {
      items.push({ label: "Newest report", value: "Could not be read just now." });
    }
    return { kind: "list", title: "My work in progress", items };
  }

  async function targets(): Promise<Panel> {
    const playbook = await read((query) => readPlaybook(query, tenant.orgId));
    const items = [
      ...playbook.sales_targets.map((value) => ({ label: "Target", value })),
      ...playbook.sign_off_steps.map((value) => ({ label: "Sign-off", value })),
    ];
    return items.length === 0
      ? { kind: "list", title: "Targets", items: [], note: "Your company has no sales targets yet. An admin can add them with update_company_playbook." }
      : { kind: "list", title: "Targets", items };
  }

  async function fill(request: PanelRequest, period: Period): Promise<Panel> {
    switch (request.kind) {
      case "kpis":
        return read((query) => kpisPanel(query, tenant.orgId, period));
      case "chart":
        return read((query) => chartPanel(query, tenant.orgId, period, request.by));
      case "table":
        return read((query) => tablePanel(query, tenant.orgId, period, request.of));
      case "forecast":
        return read((query) => forecastPanel(query, tenant.orgId, period));
      case "my_work":
        return myWork();
      case "targets":
        return targets();
    }
  }

  server.registerTool(
    "show_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Builds a DASHBOARD on screen for what the user asked, from up to 4 panels you choose, filled with the signed-in user's company data. Amounts in US dollars. " +
        "Pick the panels that answer the request, and no more: " +
        "kpis (revenue, orders, average order, and the change from the period before); " +
        "chart by month, product, customer, category or city; " +
        "table of top_products, best_customers, repeat_customers, slow_movers, recent_orders or sold_vs_list_price; " +
        "forecast (last 6 months and an ESTIMATE for next month); " +
        "my_work (the user's own draft order, newest import and newest report); " +
        "targets (the company's sales targets). " +
        "Examples: 'how did we do last quarter' -> kpis + chart by month, for that quarter; 'who are our best customers' -> chart by customer + table of repeat_customers; " +
        "'what should we restock or drop' -> table of top_products + table of slow_movers; 'sales forecast' -> forecast + kpis; 'what am I working on' -> my_work; " +
        "'are we on target this month' -> kpis + targets, for this month. " +
        "Set from and to for any named period (a quarter is 3 whole months). Give a short title in the user's words. " +
        "For one chart only use get_sales_summary; for browsing orders use list_orders; to record an order use open_order_form. " +
        "Where the app shows the dashboard, do not repeat its numbers: say in two or three sentences what stands out. If the app shows no screens, give the numbers in your reply.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(80).describe('A short heading in the user\'s words, for example "Last quarter".'),
        panels: z.array(panelRequest).min(1).max(MAX_PANELS).describe(`The panels to show, in order, 1 to ${MAX_PANELS}.`),
        from: z.iso.date().optional().describe('First day, as YYYY-MM-DD. Leave out for all time.'),
        to: z.iso.date().optional().describe('Last day, as YYYY-MM-DD. Leave out for up to the latest sale.'),
      }),
      outputSchema: dashboardShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("dashboard"),
    },
    async ({ title, panels, from, to }) => {
      if (from && to && from > to) return errorResult(`The from date (${from}) is after the to date (${to}). Swap them and try again.`);
      const period: Period = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
      const filled: Panel[] = [];
      // One after another: the company's database takes one transaction at a time anyway.
      for (const request of panels) {
        try {
          filled.push(await fill(request, period));
        } catch {
          console.error(JSON.stringify({ event: "dashboard_panel_error", panel: request.kind, requestId: tenant.requestId, orgId: tenant.orgId }));
          filled.push({ kind: "list", title: "This panel", items: [], note: `The ${request.kind} panel could not be loaded just now. Ask again in a moment.` });
        }
      }
      const dashboard: Dashboard = { title, from: from ?? null, to: to ?? null, panels: filled };
      const when = from || to ? ` (${from ?? "first sale"} to ${to ?? "latest sale"})` : " (all time)";
      const text = [`Dashboard "${title}"${when}.`, ...filled.map(describePanel)].join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: dashboard };
    },
  );
}
