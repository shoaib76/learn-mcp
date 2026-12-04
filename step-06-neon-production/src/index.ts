import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { AUTH_BASE_PATH, CONSENT_PATH, createAuth, SELECT_COMPANY_PATH, SIGN_IN_PATH, SIGN_UP_PATH } from "./auth";
import { identityFrom, resolveIdentity, toAuthInfo } from "./identity";
import { consentPage, selectCompanyPage, signInPage, signUpPage } from "./pages";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. Neither object keeps request data:
// Better Auth keeps everything in D1, sales data lives in Neon (reached through Hyperdrive), and the MCP
// handler makes a fresh McpServer for every request.
const auth = createAuth({ database: env.DB, secret: env.BETTER_AUTH_SECRET, baseURL: env.BETTER_AUTH_URL });

// The address tokens must be made for (their "audience"). A token for any
// other server is refused, even if its signature is good.
const MCP_RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;

// The factory gets the AuthInfo we pass in below. It holds the caller's
// identity, which index.ts has already checked, so createServer can trust it.
const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const identity = identityFrom(authInfo);
    // Never reached: /mcp only calls the handler after the checks below.
    if (!identity) throw new Error("MCP handler called without a verified identity");
    return createServer({ identity });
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
    // The token is real. Now check the person is STILL in that company, and read their role.
    const result = await resolveIdentity(env.DB, claims);
    if (!result.ok) {
      return Response.json({ jsonrpc: "2.0", error: { code: -32003, message: result.reason }, id: null }, { status: 403 });
    }
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    return mcpHandler.fetch(request, { authInfo: toAuthInfo(token, claims, result.identity, MCP_RESOURCE) });
  },
  { resource: MCP_RESOURCE },
);

export default {
  async fetch(request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") return protectedMcp(request);

    // Better Auth answers its own routes (/api/auth/...) and the discovery
    // documents clients read after a 401 (/.well-known/...).
    if (url.pathname.startsWith(`${AUTH_BASE_PATH}/`) || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The sign-in flow's pages. GET only: the forms talk to /api/auth with fetch().
    if (request.method === "GET") {
      if (url.pathname === SIGN_IN_PATH) return signInPage();
      if (url.pathname === SIGN_UP_PATH) return signUpPage();
      if (url.pathname === SELECT_COMPANY_PATH) return selectCompanyPage();
      if (url.pathname === CONSENT_PATH) return consentPage();
    }

    // A friendly page for people who open the Worker URL in a browser.
    if (url.pathname === "/") {
      return new Response(
        "learn-mcp step 06 (sales data in Neon through Hyperdrive, with row-level security) is running. Connect your MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
