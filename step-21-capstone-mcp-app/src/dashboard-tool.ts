/**
 * show_inventory_dashboard: the model picks the panels from the user's request, and this tool
 * fills them for the caller's company (src/dashboard.ts has the panels).
 *
 *   kpis, chart, table   Neon (the company's database, through the tenant router)
 *   my_work              the user's purchase-order draft (Durable Object) and their orders (Neon)
 *
 * The company and the user come only from the verified token. Each panel that fails says so on
 * its own, so one slow part never hides the rest.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readSettings } from "./company";
import { chartPanel, dashboardShape, describePanel, kpisPanel, panelRequest, tablePanel, type Dashboard, type Panel, type PanelRequest } from "./dashboard";
import type { Query } from "./db";
import { poNo } from "./format";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { userStateOf } from "./user-state";
import { showsWidget } from "./widgets";

export const MAX_PANELS = 4;

export function registerDashboard(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  const read = <T>(work: (query: Query) => Promise<T>): Promise<T> => data.run(work, { readOnly: true });

  async function myWork(): Promise<Panel> {
    const items: { label: string; value: string }[] = [];
    try {
      const draft = await userStateOf(tenant).getDraft();
      const units = draft?.items.reduce((sum, i) => sum + i.quantity, 0) ?? 0;
      items.push({ label: "Purchase-order draft", value: draft ? `${draft.items.length} product(s), ${units} unit(s). Nothing is ordered until it is submitted.` : "No draft." });
    } catch {
      items.push({ label: "Purchase-order draft", value: "Could not be read just now." });
    }
    try {
      const rows = await read((query) =>
        query(
          `SELECT po_id, status, created_by = $2 AS mine FROM purchase_orders
            WHERE org_id = $1 AND status IN ('awaiting_approval', 'approved', 'sent') AND (created_by = $2 OR (status = 'awaiting_approval' AND $3))
            ORDER BY po_id DESC LIMIT 20`,
          [tenant.orgId, tenant.userId, tenant.role === "admin"],
        ),
      );
      const mine = rows.filter((r) => r.mine === true);
      items.push({ label: "My open orders", value: mine.length ? mine.map((r) => `${poNo(Number(r.po_id))} (${String(r.status).replace("_", " ")})`).join(", ") : "None." });
      if (tenant.role === "admin") {
        const waiting = rows.filter((r) => r.status === "awaiting_approval");
        items.push({ label: "Waiting for my approval", value: waiting.length ? waiting.map((r) => poNo(Number(r.po_id))).join(", ") : "None." });
      }
    } catch {
      items.push({ label: "My orders", value: "Could not be read just now." });
    }
    return { kind: "list", title: "My work", items };
  }

  async function fill(request: PanelRequest): Promise<Panel> {
    switch (request.kind) {
      case "kpis":
        return read((query) => kpisPanel(query, tenant.orgId));
      case "chart":
        return read((query) => chartPanel(query, tenant.orgId, request.by));
      case "table":
        return read((query) => tablePanel(query, tenant.orgId, request.of));
      case "my_work":
        return myWork();
    }
  }

  server.registerTool(
    "show_inventory_dashboard",
    {
      title: "Show an inventory dashboard",
      description:
        "Builds a DASHBOARD on screen for what the user asked, from up to 4 panels you choose, filled with the signed-in user's company data. Pick the panels that answer the request, and no more: " +
        "kpis (products, low, out, stock value, open orders, overdue deliveries); " +
        "chart by supplier_value, weekly_sales or weekly_receipts; " +
        "table of low_stock, top_sellers, slow_movers, open_orders, overdue_orders or recent_changes; " +
        "my_work (the user's draft, their open orders and, for managers, orders waiting for approval). " +
        "Examples: 'how is our stock' -> kpis + table of low_stock; 'what is selling' -> chart weekly_sales + table of top_sellers; " +
        "'where is our cash tied up' -> chart supplier_value + table of slow_movers; 'which deliveries are late' -> table of overdue_orders; 'what do I need to do' -> my_work + table of open_orders. " +
        "Give a short title in the user's words. To browse every product use list_products; to reorder use open_reorder_form. " +
        "Where the app shows the dashboard, do not repeat its numbers: say in two or three sentences what stands out. If the app shows no screens, give the numbers in your reply.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(80).describe('A short heading in the user\'s words, for example "Stock this week".'),
        panels: z.array(panelRequest).min(1).max(MAX_PANELS).describe(`The panels to show, in order, 1 to ${MAX_PANELS}.`),
      }),
      outputSchema: dashboardShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("dashboard"),
    },
    async ({ title, panels }) => {
      let currency = "USD";
      try {
        currency = (await read((query) => readSettings(query, tenant.orgId))).currency;
      } catch {
        // The panels below will say if the database is down.
      }
      const filled: Panel[] = [];
      for (const request of panels) {
        try {
          filled.push(await fill(request));
        } catch {
          console.error(JSON.stringify({ event: "dashboard_panel_error", panel: request.kind, requestId: tenant.requestId, orgId: tenant.orgId }));
          filled.push({ kind: "list", title: "This panel", items: [], note: `The ${request.kind} panel could not be loaded just now. Ask again in a moment.` });
        }
      }
      const dashboard: Dashboard = { title, currency, panels: filled };
      const text = [`Dashboard "${title}" (amounts in ${currency}).`, ...filled.map((p) => describePanel(p, currency))].join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: dashboard };
    },
  );
}
