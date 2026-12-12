/**
 * The screens (MCP Apps widgets). Each is a "ui://" resource: one
 * HTML file built from widgets/ by scripts/build-widgets.ts. A tool points at its
 * screen with `_meta: showsWidget("...")`, and the host (Claude or ChatGPT) loads
 * that file into a sandboxed frame and hands it the tool's result.
 *
 * The files hold NO company data and are the same for everyone. Data only ever
 * reaches a screen as the result of a tool, which checks the caller's company.
 */
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import dashboard from "../dist/widgets/dashboard.html";
import plan from "../dist/widgets/plan.html";
import poCard from "../dist/widgets/po-card.html";
import reorderForm from "../dist/widgets/reorder-form.html";
import stockTable from "../dist/widgets/stock-table.html";

const WIDGETS = {
  "stock-table": { title: "Stock table", description: "The company's products with stock on hand, reorder points and low or out flags. Shown with list_products.", html: stockTable },
  "reorder-form": {
    title: "Reorder form",
    description: "What needs reordering, with suggested quantities the user can change, and a button that creates the purchase orders. Shown with open_reorder_form.",
    html: reorderForm,
  },
  "po-card": {
    title: "Purchase-order card",
    description: "One purchase order: supplier, lines, total, status, who decided, and approve or book-delivery buttons where allowed. Shown with get_purchase_order.",
    html: poCard,
  },
  dashboard: {
    title: "Inventory dashboard",
    description: "A dashboard of up to 4 panels (key numbers, charts, tables, lists) that the model picks for the user's request. Shown with show_inventory_dashboard.",
    html: dashboard,
  },
  plan: {
    title: "Plan and usage",
    description: "The company's plan, this month's use against its limit, and the plans there are. Shown with get_my_plan. It has no checkout: upgrades happen on Stripe's page.",
    html: plan,
  },
} as const;
export type WidgetName = keyof typeof WIDGETS;

// Hosts remember a screen by its address. After changing a widget, raise the
// number so they fetch the new one (then refresh the connector).
const VERSION = "v1";
export const widgetUri = (name: WidgetName): string => `ui://stockroom/${name}.${VERSION}.html`;

/** The `_meta` that links a tool to its screen. Hosts without screens ignore it and show the tool's text. */
export const showsWidget = (name: WidgetName) => ({ ui: { resourceUri: widgetUri(name) } });

// The widgets may contact no other site at all. This is the default, but saying it is clearer.
const UI = { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true };

export function registerWidgets(server: McpServer): void {
  for (const name of Object.keys(WIDGETS) as WidgetName[]) {
    const { title, description, html } = WIDGETS[name];
    const uri = widgetUri(name);
    registerAppResource(server, title, uri, { title, description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: UI } }, () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: { ui: UI } }],
    }));
  }
}
