import { McpServer } from "@modelcontextprotocol/server";
import type { DBAdapter } from "better-auth";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { registerBillingTools } from "./billing-tools";
import { registerCompanyTools } from "./company-tools";
import { confirmer, setConfirmer } from "./confirm";
import { registerDashboard } from "./dashboard-tool";
import { guardTools } from "./guard";
import { registerInventoryTools } from "./inventory-tools";
import { listCompanyMembers, type CompanyMember } from "./members";
import { registerPoDraftTools } from "./po-draft-tools";
import { registerPurchaseOrderTools } from "./po-tools";
import { errorResult } from "./results";
import type { TenantContext } from "./tenant";
import { databaseFor } from "./tenant-router";
import { registerWidgets } from "./widgets";

/**
 * Builds a brand-new MCP server for one request: Stockroom Inventory (the step 21 capstone).
 *
 * Core (every capstone has these):
 * - stock and suppliers      list_products, get_product, update_stock, list_suppliers,
 *                            add_supplier, add_product, update_product      (inventory-tools.ts)
 * - purchase orders          list_purchase_orders, get_purchase_order, create_purchase_orders,
 *                            approve_ / reject_ / cancel_purchase_order, confirm_delivery (po-tools.ts)
 * - screens chosen from intent: the stock table (list_products), the reorder form
 *                            (open_reorder_form), the purchase-order card (get_purchase_order) and
 *                            the dashboard (show_inventory_dashboard, dashboard-tool.ts)
 * - the company              list_my_companies, get/update_company_settings, invite_member,
 *                            remove_member, list_company_members           (company-tools.ts)
 *
 * Extras (NOTES.md says why each was chosen):
 * - A. the approval Workflow: each purchase order waits for a manager, is sent, and waits for the
 *      delivery, with reminders (po-workflow.ts)
 * - B. the purchase-order draft over several messages, in a Durable Object (po-draft-tools.ts),
 *      plus a write limit per person (write-limit.ts)
 * - C. plans and Stripe billing: get_my_plan and upgrade_plan (billing-tools.ts)
 *
 * `tenant` is the caller's tenant context (company, user, role), resolved ONCE for this request by
 * index.ts. Every database call goes through databaseFor(tenant).run() (tenant-router.ts), which
 * sets the company for that one transaction, and every query ALSO filters on it (org_id = $1).
 * No tool takes a company or user as input, and no tool accepts SQL.
 */
export function createServer(options: { tenant: TenantContext; authDatabase: () => Promise<DBAdapter> }): McpServer {
  const { tenant } = options;
  // Confirmations for destructive tools, sealed for this company and user (confirm.ts).
  const confirms = confirmer(tenant, env.CONFIRM_KEY);
  const server = new McpServer(
    { name: "learn-mcp-step-21", version: "1.0.0" },
    { requestState: { verify: (state, ctx) => confirms.codec.verify(state, ctx) } },
  );
  setConfirmer(server, confirms);
  // Every tool registered below goes through the guard (permission, limits, audit, untrusted text).
  guardTools(server, tenant);
  const data = databaseFor(tenant);
  const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  registerWidgets(server);
  registerInventoryTools(server, { tenant, data });
  registerPurchaseOrderTools(server, { tenant, data });
  registerPoDraftTools(server, { tenant, data });
  registerDashboard(server, { tenant, data });
  registerCompanyTools(server, { tenant, data, authDatabase: options.authDatabase });
  registerBillingTools(server, { tenant, data });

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
          "403 Forbidden: only managers (company admins) can list members. You are staff (a member) in this company. Ask a manager if you need the list.",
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

  return server;
}
