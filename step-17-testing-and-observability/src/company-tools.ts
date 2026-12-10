/**
 * The company tools, new in step 7. They follow the same rules as every tool:
 * the company comes from the tenant context (never from an argument), the
 * role is checked on every call, and errors are clear and recoverable.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { DBAdapter } from "better-auth";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { confirmationInput, confirmerOf } from "./confirm";
import {
  cachedSettings,
  cacheSettings,
  clearSettingsCache,
  CompanyError,
  INVITATION_HOURS,
  inviteMember,
  listMyCompanies,
  readSettings,
  removeMember,
  requireAdmin,
  writeSettings,
  type CompanySettings,
} from "./company";
import { databaseError, errorResult } from "./results";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { writeLimit } from "./write-limit";

type Deps = { tenant: TenantContext; data: TenantData; authDatabase: () => Promise<DBAdapter> };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const settingsShape = z.object({
  currency: z.string(),
  fiscal_year_start_month: z.number(),
  sales_threshold: z.number(),
  updated_at: z.string().nullable(),
});

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describeSettings(s: CompanySettings): string {
  return [
    `- Currency: ${s.currency}`,
    `- Financial year starts in: ${MONTHS[s.fiscal_year_start_month - 1]} (month ${s.fiscal_year_start_month})`,
    `- Sales threshold: ${s.sales_threshold.toFixed(2)}`,
    `- Last changed: ${s.updated_at ? s.updated_at.slice(0, 10) : "never (these are the defaults)"}`,
  ].join("\n");
}

/** Turns a CompanyError into a clear result, and anything else into a general one. */
function companyFailure(tool: string, tenant: TenantContext, error: unknown) {
  if (error instanceof CompanyError) return errorResult(error.message);
  console.error(JSON.stringify({ event: "company_tool_error", tool, requestId: tenant.requestId, orgId: tenant.orgId }));
  return errorResult("That could not be done just now. Nothing was changed. Wait a moment and try again.");
}

const emailInput = z.email().max(254).describe('The person\'s email address, for example "shoaib@example.com".');

export function registerCompanyTools(server: McpServer, { tenant, data, authDatabase }: Deps): void {
  // ---- list_my_companies ----
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists every company the signed-in user belongs to, with their role in each, and marks the company this connection is using. " +
        "Every other tool works only in that current company. No tool can switch company: to work in another one, the user must disconnect " +
        "this connector and connect again in Claude or ChatGPT, then pick the other company on the sign-in page.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      let companies;
      try {
        companies = await listMyCompanies(env.DB, tenant);
      } catch (error) {
        return companyFailure("list_my_companies", tenant, error);
      }
      const lines = companies.map((c) => `- ${c.name}: ${c.role}${c.current ? " (this connection is using it)" : ""}`);
      const howToSwitch =
        companies.length > 1
          ? "\n\nTo work in another company: disconnect this connector, connect again, and pick that company on the sign-in page."
          : "";
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}${howToSwitch}` }],
        structuredContent: { companies },
      };
    },
  );

  // ---- get_company_settings ----
  server.registerTool(
    "get_company_settings",
    {
      title: "Show company settings",
      description:
        "Shows the current company's settings: its currency code, the month its financial year starts, and its sales threshold (a sales target). " +
        "Any member may read them. Only admins can change them, with update_company_settings.",
      inputSchema: z.object({}),
      outputSchema: settingsShape.extend({ from_cache: z.boolean() }),
      annotations: READ_ONLY,
    },
    async () => {
      // 1. The cached copy in Workers KV, under org:<orgId>:settings.
      let settings = await cachedSettings(env.CACHE, tenant);
      const fromCache = settings !== undefined;
      // 2. If there is none, read Postgres (with the company set) and keep a copy.
      if (!settings) {
        try {
          settings = await data.run((query) => readSettings(query, tenant.orgId), { readOnly: true });
        } catch (error) {
          return databaseError("get_company_settings", tenant, error);
        }
        await cacheSettings(env.CACHE, tenant, settings).catch(() => undefined);
      }
      return {
        content: [{ type: "text", text: `Your company's settings:\n${describeSettings(settings)}` }],
        structuredContent: { ...settings, from_cache: fromCache },
      };
    },
  );

  // ---- update_company_settings (admins only) ----
  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings",
      description:
        "Changes one or more of the current company's settings: currency (a three-letter code such as USD, EUR or PKR), " +
        "fiscal_year_start_month (1 = January to 12 = December) and sales_threshold (a sales target, 0 or more). Settings you leave out stay as they are. " +
        "Only company admins may use it; for a member it returns a permission error, so do not retry it. " +
        "Tell the user the old and new values and get their OK before calling it.",
      inputSchema: z.object({
        currency: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{3}$/, "A currency is three letters, like USD.")
          .optional()
          .describe('The currency code, three letters, for example "USD", "EUR" or "PKR".'),
        fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("The month the financial year starts: 1 = January ... 12 = December."),
        sales_threshold: z.number().min(0).max(1_000_000_000).optional().describe("The sales target, 0 or more, for example 50000."),
      }),
      outputSchema: settingsShape,
      // It replaces the old values, so it is destructive; doing it twice gives the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      const limited = await writeLimit("update_company_settings", tenant);
      if (limited) return limited;
      try {
        requireAdmin(tenant, "change company settings");
      } catch (error) {
        return companyFailure("update_company_settings", tenant, error);
      }
      const fields = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
      if (Object.keys(fields).length === 0) {
        return errorResult("Say which setting to change: currency, fiscal_year_start_month or sales_threshold. Nothing was changed.");
      }
      let settings: CompanySettings;
      try {
        settings = await data.run((query) => writeSettings(query, tenant, fields));
      } catch (error) {
        return databaseError("update_company_settings", tenant, error);
      }
      // Clear the cached copy, so the next read comes from Postgres.
      await clearSettingsCache(env.CACHE, tenant).catch(() => undefined);
      return {
        content: [{ type: "text", text: `Saved. Your company's settings are now:\n${describeSettings(settings)}` }],
        structuredContent: settings,
      };
    },
  );

  // ---- invite_member (admins only) ----
  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Invites a person, by email, to join the current company as a member or an admin. It returns an invitation link: the server sends NO email, " +
        `so give the link to the user to pass on. The person opens it, signs in (or creates an account) with that same email, and accepts. The link works for ${INVITATION_HOURS} hours. ` +
        "Asking again for the same email gives the same link. Only company admins may use it; for a member it returns a permission error, so do not retry it.",
      inputSchema: z.object({
        email: emailInput,
        role: z.enum(["member", "admin"]).default("member").describe('The role in the company: "member" (default) or "admin".'),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["admin", "member"]),
        expires_at: z.string(),
        accept_url: z.string(),
        already_pending: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      const limited = await writeLimit("invite_member", tenant);
      if (limited) return limited;
      try {
        const invitation = await inviteMember(await authDatabase(), tenant, email, role, env.BETTER_AUTH_URL);
        const text =
          `${invitation.already_pending ? "There is already an invitation waiting for" : "Invited"} ${invitation.email} as ${invitation.role}. ` +
          `Send them this link (it works until ${invitation.expires_at.slice(0, 16).replace("T", " ")} UTC):\n${invitation.accept_url}\n\n` +
          "They must sign in or sign up with that same email to accept. Then they connect to this server and pick your company.";
        return { content: [{ type: "text", text }], structuredContent: invitation };
      } catch (error) {
        return companyFailure("invite_member", tenant, error);
      }
    },
  );

  // ---- remove_member (admins only) ----
  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Removes a person, by email, from the current company. From their very next request they can no longer see or change this company's data, " +
        "even if their connector is still connected. It also cancels any invitation still waiting for them. You cannot remove yourself. " +
        "Name the person and get the user's OK before calling it. Only company admins may use it; for a member it returns a permission error, so do not retry it.",
      inputSchema: z.object({ email: emailInput, confirmation: confirmationInput }),
      outputSchema: z.object({ email: z.string(), role: z.enum(["admin", "member"]) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmation }, ctx) => {
      const limited = await writeLimit("remove_member", tenant);
      if (limited) return limited;
      try {
        // Step 16: the user must type the person's email before anyone is removed.
        const removed = await removeMember(await authDatabase(), tenant, email, async (who) => {
          const check = await confirmerOf(server).confirm(ctx, "remove_member", { email: who.email }, {
            summary: `Remove ${who.email} (${who.role}) from this company. They lose access to all of its data on their next request. To bring them back, an admin must invite them again.`,
            word: who.email,
          }, confirmation);
          return check.ok ? undefined : check.result;
        });
        // A question (input_required) or a refusal. Its own shape, so `never` lets it through.
        if ("stopped" in removed) return removed.stopped as never;
        return {
          content: [{ type: "text", text: `Removed ${removed.email} (${removed.role}) from your company. They lose access on their next request.` }],
          structuredContent: removed,
        };
      } catch (error) {
        return companyFailure("remove_member", tenant, error);
      }
    },
  );
}
