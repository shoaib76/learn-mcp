import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import type { DBAdapter } from "better-auth";
import { env } from "cloudflare:workers";
import { ACCEPT_INVITATION_PATH, AUTH_BASE_PATH, CONSENT_PATH, createAuth, SELECT_COMPANY_PATH, SIGN_IN_PATH, SIGN_UP_PATH } from "./auth";
import { acceptInvitationPage, billingPage, consentPage, selectCompanyPage, signInPage, signUpPage } from "./pages";
import { handleQueue } from "./queue-consumer";
import { createServer } from "./server";
import { handleStripeWebhook } from "./stripe-webhook";
import { resolveTenant, tenantFrom, toAuthInfo } from "./tenant";

// Created ONCE, when the Worker starts. Neither object keeps request data:
// Better Auth keeps everything in D1, sales data lives in Neon (reached through Hyperdrive), and the MCP
// handler makes a fresh McpServer for every request.
const auth = createAuth({ database: env.DB, secret: env.BETTER_AUTH_SECRET, baseURL: env.BETTER_AUTH_URL });

// Better Auth's own database adapter (over D1). The member tools write through
// it, so their rows look exactly like the ones Better Auth makes itself.
const authDatabase = (): Promise<DBAdapter> => auth.$context.then((ctx) => ctx.adapter as unknown as DBAdapter);

// The address tokens must be made for (their "audience"). A token for any
// other server is refused, even if its signature is good.
const MCP_RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;

// The factory gets the AuthInfo we pass in below. It holds the caller's
// tenant context, which was resolved below for this request, so createServer can trust it.
const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const tenant = tenantFrom(authInfo);
    // Never reached: /mcp only calls the handler after the checks below.
    if (!tenant) throw new Error("MCP handler called without a tenant context");
    return createServer({ tenant, authDatabase });
  },
  { route: "/mcp" },
);

// /mcp needs a valid access token. requireMcpAuth checks its signature (with
// the keys from /api/auth/jwks), issuer, audience and expiry. With no token,
// or a bad one, it answers 401 with a WWW-Authenticate header that points to
// /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT
// find out where to sign in.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    // The token is real. Now resolve the tenant context ONCE for this request:
    // is the person STILL in that company, with which role, and where is its data?
    const requestId = crypto.randomUUID();
    const result = await resolveTenant(env.DB, claims, requestId);
    if (!result.ok) {
      return Response.json({ jsonrpc: "2.0", error: { code: -32003, message: result.reason }, id: null }, { status: 403 });
    }
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    return mcpHandler.fetch(request, { authInfo: toAuthInfo(token, claims, result.tenant, MCP_RESOURCE) });
  },
  { resource: MCP_RESOURCE },
);

/** The largest /mcp request body we read: 256 KB. */
const MAX_MCP_BODY = 256 * 1024;

// Cloudflare finds the Durable Object class (step 11) by this export.
export { UserState } from "./user-state";
// ...and the Workflow class (from step 13) by this one.
export { SalesReportWorkflow } from "./report-workflow";
// ...and the events Durable Object (new in step 15) by this one.
export { CompanyEvents } from "./company-events";
// ...and the usage counter (new in step 20) by this one.
export { CompanyUsage } from "./usage";

export default {
  async fetch(request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      // Step 16: the biggest real request is a 50 KB CSV import. Refuse anything far bigger before
      // reading it or checking the token, so a huge body cannot tie up the Worker.
      if (Number(request.headers.get("content-length") ?? 0) > MAX_MCP_BODY) {
        return Response.json({ jsonrpc: "2.0", error: { code: -32600, message: "Request too large." }, id: null }, { status: 413 });
      }
      return protectedMcp(request);
    }

    // Step 20: Stripe's webhook. No token here: Stripe's signature is the check (stripe-webhook.ts).
    if (url.pathname === "/stripe/webhook") return handleStripeWebhook(request);

    // Better Auth answers its own routes (/api/auth/...) and the discovery
    // documents clients read after a 401 (/.well-known/...).
    if (url.pathname.startsWith(`${AUTH_BASE_PATH}/`) || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The sign-in flow's pages, and the page where an invited person accepts.
    // GET only: the forms talk to /api/auth with fetch().
    if (request.method === "GET") {
      if (url.pathname === SIGN_IN_PATH) return signInPage();
      if (url.pathname === SIGN_UP_PATH) return signUpPage();
      if (url.pathname === SELECT_COMPANY_PATH) return selectCompanyPage();
      if (url.pathname === CONSENT_PATH) return consentPage();
      if (url.pathname === ACCEPT_INVITATION_PATH) return acceptInvitationPage();
      // Step 20: where Stripe's Checkout sends the person back to. It shows no account data.
      if (url.pathname === "/billing") return billingPage(url.searchParams.get("checkout"));
    }

    // A friendly page for people who open the Worker URL in a browser.
    if (url.pathname === "/") {
      return new Response(
        "learn-mcp step 20 (billing and distribution) is running. Connect your MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },

  // From step 12: Cloudflare calls this when messages are waiting in one of our queues (three from step 15).
  queue: handleQueue,
} satisfies ExportedHandler<Env>;
