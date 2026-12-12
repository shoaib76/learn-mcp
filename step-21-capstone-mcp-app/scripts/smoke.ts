/**
 * Smoke test (step 18): a one-minute check, right after a deploy, that the deployed server really works.
 *
 *   npm run smoke               staging
 *   npm run smoke:production    production
 *
 * Without a token it checks what any client meets first:
 *   1. /mcp without a token answers 401, and points to where to sign in (WWW-Authenticate)
 *   2. /.well-known/oauth-protected-resource/mcp names THIS stage's /mcp as the resource, so a token
 *      made for staging can never be used on production (or the other way round)
 *   3. the sign-in page loads
 * With SMOKE_MCP_TOKEN_STAGING or SMOKE_MCP_TOKEN_PRODUCTION in .dev.vars (an access token for a TEST user
 * of THAT stage: a token is made for one stage's /mcp only, so each stage needs its own; see scripts/evals.ts
 * for how to get one in the MCP Inspector; it expires within the hour, never commit it), it also:
 *   4. lists the tools, and
 *   5. makes one read call (list_my_companies), as that user.
 * With the OTHER stage's token in .dev.vars too, it also checks:
 *   6. that token is REFUSED here (401): a token made for staging never opens production, and the other
 *      way round, because its audience is the other stage's /mcp.
 * It changes nothing. Exit code 0 means every check passed.
 */
import { existsSync } from "node:fs";
import { STAGES } from "../stages.ts";

const stage = process.argv.includes("--production") ? "production" : "staging";
const base = STAGES[stage].url;
if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");
const tokenName = `SMOKE_MCP_TOKEN_${stage.toUpperCase()}`;
const token = process.env[tokenName];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed++;
}

async function mcp(method: string, params: Record<string, unknown>, name?: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  // The answer may come as JSON or as one server-sent event ("data: {...}").
  const json = text.trim().startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "null");
  return { status: response.status, body: JSON.parse(json) as unknown };
}

console.log(`Smoke test of ${stage}: ${base}/mcp\n`);

const anonymous = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
check("/mcp without a token is refused", anonymous.status === 401, `status ${anonymous.status}`);
check("the refusal says where to sign in", (anonymous.headers.get("www-authenticate") ?? "").includes("resource_metadata"));

const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
const resource = metadata.ok ? ((await metadata.json()) as { resource?: string }).resource : undefined;
check("the resource is this stage's /mcp", resource === `${base}/mcp`, `resource ${resource ?? "missing"}`);

const signIn = await fetch(`${base}/sign-in`);
check("the sign-in page loads", signIn.status === 200, `status ${signIn.status}`);

if (!token) {
  console.log(`\n(No ${tokenName} in .dev.vars: skipped the signed-in checks 4 and 5.)`);
} else {
  const tools = await mcp("tools/list", {});
  const list = (tools.body as { result?: { tools?: { name: string }[] } }).result?.tools ?? [];
  check("tools/list as the test user", tools.status === 200 && list.length > 0, tools.status === 401 ? `401: is ${tokenName} expired, or a token for the other stage?` : `${list.length} tools`);
  const call = await mcp("tools/call", { name: "list_my_companies", arguments: {} }, "list_my_companies");
  const result = (call.body as { result?: { isError?: boolean } }).result;
  check("one read call (list_my_companies)", call.status === 200 && !!result && !result.isError, `status ${call.status}`);
}

const otherName = `SMOKE_MCP_TOKEN_${stage === "production" ? "STAGING" : "PRODUCTION"}`;
const otherToken = process.env[otherName];
if (otherToken) {
  const crossed = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-method": "tools/list", authorization: `Bearer ${otherToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  check(`the other stage's token (${otherName}) is refused here`, crossed.status === 401, `status ${crossed.status}`);
}

console.log(failed ? `\n${failed} check(s) FAILED: think about rolling back (RELEASE.md).` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
