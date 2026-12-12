import { env, exports } from "cloudflare:workers";
import { testQuery } from "./setup";

// Every 2026-07-28 request carries the protocol version and client details in _meta.
// There is no initialize handshake and no session.
export const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// The parts of an MCP reply that these tests read.
// any: each method returns a different shape, so the tests read fields by name.
export type McpReply = { result?: Record<string, any>; error?: { code: number; message: string } };

const BASE = "http://localhost";
let nextId = 1;

// ---------------------------------------------------------------------------
// MCP requests
// ---------------------------------------------------------------------------

/** The headers every MCP request sends. A real HTTP client always sends Host; a test fetch does not, so we add it. */
export function mcpHeaders(method: string, name?: string, token?: string): Record<string, string> {
  return {
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(name ? { "mcp-name": name } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

export function mcpBody(method: string, params: Record<string, unknown>, abilities: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: { ...meta, "io.modelcontextprotocol/clientCapabilities": abilities } } });
}

// The token used when a test does not name one. Each test file signs in its own user first.
let defaultToken: string | undefined;
export function useToken(token: string): void {
  defaultToken = token;
}

/** Sends one MCP request to /mcp and returns the raw HTTP response. */
export function mcpFetch(method: string, params: Record<string, unknown>, options: { name?: string; token?: string; abilities?: Record<string, unknown> } = {}): Promise<Response> {
  return exports.default.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: mcpHeaders(method, options.name ?? mcpNameFor(params), options.token ?? defaultToken),
    body: mcpBody(method, params, options.abilities),
  });
}

/** Sends one MCP request to the Worker, the same way Claude or ChatGPT would, signed in. */
export async function mcpRequest(method: string, params: Record<string, unknown>, options: { name?: string; token?: string } = {}): Promise<McpReply> {
  const response = await mcpFetch(method, params, options);
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as McpReply;
}

export function callTool(name: string, args: Record<string, unknown>, token?: string): Promise<McpReply> {
  return mcpRequest("tools/call", { name, arguments: args }, { name, token });
}

export const textOf = (reply: McpReply): string => reply.result?.content?.[0]?.text ?? "";

// The Mcp-Name header must repeat the tool or prompt name, the resource URI or the task id, from the body.
function mcpNameFor(params: Record<string, unknown>): string | undefined {
  if (typeof params.name === "string") return params.name;
  if (typeof params.uri === "string") return params.uri;
  if (typeof params.taskId === "string") return params.taskId;
  return undefined;
}

// ---------------------------------------------------------------------------
// Signing in: the same OAuth steps Claude or ChatGPT run when a user connects
// ---------------------------------------------------------------------------

const REDIRECT_URI = "https://client.example/callback";
let clientId: string | undefined;

/** Registers one test app with Dynamic Client Registration (once per test file). */
async function testClientId(): Promise<string> {
  if (clientId) return clientId;
  const response = await exports.default.fetch(`${BASE}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Vitest client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (!response.ok) throw new Error(`register failed: HTTP ${response.status} ${await response.text()}`);
  clientId = ((await response.json()) as { client_id: string }).client_id;
  return clientId;
}

export type TestUser = { email: string; password: string; name: string; userId: string; personalOrgId: string };

/** Creates an account (which also creates the user's personal company). */
export async function createUser(name: string): Promise<TestUser> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const password = "correct-horse-battery";
  const response = await authPost("/api/auth/sign-up/email", { name, email, password });
  if (!response.ok) throw new Error(`sign-up failed: HTTP ${response.status} ${await response.text()}`);
  const { user } = (await response.json()) as { user: { id: string } };
  const row = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?1").bind(user.id).first<{ organizationId: string }>();
  // Test companies start on the Business plan (25,000 calls), so tests never meet the monthly
  // limit by accident. test/billing.test.ts makes its own Free companies.
  await putOnPlan(row!.organizationId, "business");
  return { email, password, name, userId: user.id, personalOrgId: row!.organizationId };
}

/**
 * Runs the whole connect flow for a user and returns an access token:
 * authorize -> sign-in page -> (select company) -> consent page -> code -> token.
 * `company` picks the company on the select-company page when the user has more than one.
 * With `deny: true` the user clicks Deny, and we return the URL the app is sent back to.
 * With `signUp: true` the user creates their account on the sign-in page instead of signing in.
 */
export async function connect(user: TestUser, company?: string, options: { deny?: boolean; signUp?: boolean } = {}): Promise<string> {
  const id = await testClientId();
  const verifier = randomString();
  const challenge = await s256(verifier);

  // 1. The app opens the authorize URL. Nobody is signed in, so we are sent to /sign-in.
  const authorize = new URL(`${BASE}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  }).toString();
  const first = await exports.default.fetch(authorize, { redirect: "manual" });
  let next = new URL(first.headers.get("location") ?? "", BASE);
  if (next.pathname !== "/sign-in") throw new Error(`expected /sign-in, got ${next.pathname}`);

  // 2. The sign-in page posts the email, password and signed query.
  const signIn = options.signUp
    ? await authPost("/api/auth/sign-up/email", { name: user.name, email: user.email, password: user.password, oauth_query: next.search.slice(1) })
    : await authPost("/api/auth/sign-in/email", { email: user.email, password: user.password, oauth_query: next.search.slice(1) });
  if (!signIn.ok) throw new Error(`sign-in failed: HTTP ${signIn.status} ${await signIn.text()}`);
  const cookie = sessionCookie(signIn);
  next = await redirectTarget(signIn);

  lastStops.push(next.pathname);
  // 3. Only for users in more than one company: pick one, then continue.
  if (next.pathname === "/select-company") {
    const orgId = company ?? user.personalOrgId;
    const set = await authPost("/api/auth/organization/set-active", { organizationId: orgId }, cookie);
    if (!set.ok) throw new Error(`set-active failed: HTTP ${set.status} ${await set.text()}`);
    next = await redirectTarget(await authPost("/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) }, cookie));
  }

  // 4. The consent page: the user clicks Allow (or Deny). Consent is remembered
  // per company, so connecting again to the same company skips this page.
  if (next.pathname === "/consent") {
    next = await redirectTarget(await authPost("/api/auth/oauth2/consent", { accept: !options.deny, oauth_query: next.search.slice(1) }, cookie));
    if (options.deny) return next.toString();
  } else if (options.deny) {
    throw new Error(`expected /consent, got ${next.pathname}`);
  }

  // 5. Back at the app with a code, which it trades for a token.
  const code = next.searchParams.get("code");
  if (!code) throw new Error(`no code in ${next}`);
  const token = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    // A different address each time, as for sign-ups, so a file that connects many
    // companies does not meet the token endpoint's rate limit.
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": randomIp() },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  if (!token.ok) throw new Error(`token failed: HTTP ${token.status} ${await token.text()}`);
  return ((await token.json()) as { access_token: string }).access_token;
}

/** Adds an existing user to a company with a role, as a company admin would. */
export async function addMember(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export async function setRole(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare("UPDATE member SET role = ?3 WHERE organizationId = ?1 AND userId = ?2").bind(orgId, userId, role).run();
}

export async function removeMember(orgId: string, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM member WHERE organizationId = ?1 AND userId = ?2").bind(orgId, userId).run();
}

/** Signs up a fresh user, connects them, and returns their token. */
export async function newSignedInUser(name: string): Promise<{ user: TestUser; token: string }> {
  const user = await createUser(name);
  return { user, token: await connect(user) };
}

/** Where the browser is sent next, for tests that check the page order. */
export const lastStops: string[] = [];

export function authPost(path: string, body: Record<string, unknown>, cookie?: string, ip = randomIp()): Promise<Response> {
  return exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      // Better Auth refuses cross-site POSTs, so the pages' own origin is sent, as a browser would.
      origin: BASE,
      // The rate limiter counts per visitor IP. Tests sign in many people quickly,
      // so each request gets its own made-up IP unless a test picks one.
      "cf-connecting-ip": ip,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function redirectTarget(response: Response): Promise<URL> {
  const data = (await response.json()) as { url?: string; message?: string };
  if (!response.ok || !data.url) throw new Error(`expected a redirect, got HTTP ${response.status} ${JSON.stringify(data)}`);
  return new URL(data.url, BASE);
}

function sessionCookie(response: Response): string {
  const cookies = response.headers.getSetCookie().map((c) => c.split(";")[0]);
  const session = cookies.find((c) => c?.startsWith("better-auth.session_token="));
  if (!session) throw new Error("no session cookie");
  return cookies.join("; ");
}

function randomIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

function randomString(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function s256(value: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return btoa(String.fromCharCode(...hash)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Signs a user in the way a browser does (no OAuth flow) and returns the
 * session cookie. Used for the pages a person opens directly, such as
 * /accept-invitation, and to try Better Auth's company endpoints.
 */
export async function browserSession(email: string, password: string): Promise<string> {
  const response = await authPost("/api/auth/sign-in/email", { email, password });
  if (!response.ok) throw new Error(`sign-in failed: HTTP ${response.status} ${await response.text()}`);
  return sessionCookie(response);
}

// ---------------------------------------------------------------------------
// Confirmations (step 16)
// ---------------------------------------------------------------------------

/** The token and the word from a "Not done yet" answer (an app without forms), if it is one. */
export function confirmationAsked(reply: McpReply): { token: string; word: string } | undefined {
  const text = textOf(reply);
  const token = /confirmation: \{ "token": "([^"]+)"/.exec(text)?.[1];
  const word = /ask them to type: (.+)\n/.exec(text)?.[1];
  return token && word ? { token, word } : undefined;
}

/**
 * Calls a tool the way an app without forms does when the user agrees: if the tool asks for
 * confirmation, call again with its token and the word (or `typed`). Any other answer (a refusal,
 * an error) comes back as it is.
 */
export async function confirmTool(name: string, args: Record<string, unknown>, token?: string, typed?: string): Promise<McpReply> {
  const first = await callTool(name, args, token);
  const asked = confirmationAsked(first);
  if (!asked) return first;
  return callTool(name, { ...args, confirmation: { token: asked.token, typed: typed ?? asked.word } }, token);
}

/** Calls a tool as an app that can show forms (elicitation). Pass `retry` to answer a question. */
export async function callToolWithForms(
  name: string,
  args: Record<string, unknown>,
  token?: string,
  retry?: { requestState?: string; inputResponses?: Record<string, unknown> },
): Promise<McpReply> {
  const response = await mcpFetch("tools/call", { name, arguments: args, ...retry }, { name, token, abilities: { elicitation: { form: {} } } });
  return (await response.json()) as McpReply;
}

/** Puts a company on a plan, as if Stripe had confirmed it. */
export async function putOnPlan(orgId: string, plan: "free" | "team" | "business"): Promise<void> {
  await testQuery("INSERT INTO company_billing (org_id, plan_id, status) VALUES ($1, $2, 'active') ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status", [orgId, plan]);
}

/** Gives a company its own copy of the sample inventory (what `npm run db:seed` does). Returns the product count. */
export async function seedInventory(orgId: string): Promise<number> {
  const [row] = await testQuery("SELECT copy_demo_data($1) AS n", [orgId]);
  return Number(row?.n ?? 0);
}

/** A signed-in user whose company has the sample inventory. */
export async function newStockroom(name: string): Promise<{ user: TestUser; token: string }> {
  const signedIn = await newSignedInUser(name);
  await seedInventory(signedIn.user.personalOrgId);
  return signedIn;
}

/** Stock on hand of one product, read behind the tools' backs. */
export async function onHand(orgId: string, sku: string): Promise<number> {
  const [row] = await testQuery(
    "SELECT coalesce(sum(m.quantity), 0)::int AS n FROM products p LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id WHERE p.org_id = $1 AND p.sku = $2",
    [orgId, sku],
  );
  return Number(row?.n ?? 0);
}
