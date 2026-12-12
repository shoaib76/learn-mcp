/**
 * Better Auth: the sign-in server for this MCP server.
 *
 * It plays two OAuth roles at once (book lessons 18.2 and 18.3):
 * - the AUTHORIZATION SERVER: Claude or ChatGPT send the user here to sign in,
 *   and get back an access token (a signed JWT) for /mcp;
 * - the publisher of the DISCOVERY documents clients read after a 401, so they
 *   know where to sign in.
 *
 * Users, sessions, companies, memberships and registered clients live in
 * Cloudflare D1 (auth data only). Sales data lives in Neon Postgres.
 *
 * This file imports no `cloudflare:workers` code, so the small script in
 * scripts/make-migration.ts can load the same settings in Node.js and write
 * the D1 tables as SQL.
 */
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthOptions, type DBAdapter } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";

/** Where the company ID travels inside the access token. Set at sign-in, never by a tool. */
export const ORG_CLAIM = "org_id";

/** Pages this Worker serves for the sign-in flow (see pages.ts). */
export const SIGN_IN_PATH = "/sign-in";
export const SIGN_UP_PATH = "/sign-up";
export const CONSENT_PATH = "/consent";
export const SELECT_COMPANY_PATH = "/select-company";
/** Where an invited person accepts an invitation (new in step 7). */
export const ACCEPT_INVITATION_PATH = "/accept-invitation";

/** Better Auth's own routes live under this path, for example /api/auth/sign-in/email. */
export const AUTH_BASE_PATH = "/api/auth";

export type AuthSettings = {
  /** The D1 database (or, in the migration script, a local SQLite file). */
  database: BetterAuthOptions["database"];
  /** A long random string that signs cookies and the sign-in links. Kept in .dev.vars and in each stage's Worker secrets. */
  secret: string;
  /** The Worker's public address, for example https://learn-mcp-step-18.<you>.workers.dev */
  baseURL: string;
};

export function createAuth(settings: AuthSettings) {
  const { baseURL } = settings;

  // Some hooks below need the database but get no context of their own.
  // They read it from here once Better Auth has started.
  let database: Promise<DBAdapter> | undefined;
  const getDatabase = (): Promise<DBAdapter> => {
    if (!database) throw new Error("Better Auth has not started yet");
    return database;
  };

  const auth = betterAuth({
    appName: "Stockroom sales",
    baseURL,
    basePath: AUTH_BASE_PATH,
    secret: settings.secret,
    database: settings.database,

    // People sign in with an email and a password. Later a company can add SSO.
    emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128 },

    // /token would hand out session JWTs signed with the same key as access
    // tokens. We only want OAuth access tokens, so we turn it off.
    disabledPaths: ["/token"],

    // Workers keep nothing in memory between requests, so the rate limiter
    // counts in the database, keyed by the visitor's IP from Cloudflare.
    rateLimit: { enabled: true, storage: "database" },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    databaseHooks: {
      session: {
        create: {
          // Runs at every sign-in (and right after sign-up, which signs the new user in).
          // A user's first sign-in makes their personal company, with them as its admin,
          // so every user always belongs to a tenant. The sign-in then starts with the
          // user's first company active; if they belong to more than one, the
          // select-company page lets them choose.
          before: async (session, ctx) => {
            const adapter = ctx?.context.adapter ?? (await getDatabase());
            let memberships = await companiesOf(adapter, session.userId);
            if (memberships.length === 0) {
              await createPersonalCompany(adapter, session.userId);
              memberships = await companiesOf(adapter, session.userId);
            }
            return { data: { ...session, activeOrganizationId: memberships[0]?.organizationId ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at /api/auth/jwks,
      // so /mcp can check a token without a database call for the signature.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. The creator of a company is its admin.
      organization({
        creatorRole: "admin",
        // Invitations made by the invite_member tool last 48 hours.
        invitationExpiresIn: 48 * 60 * 60,
        // Accepting checks that the signed-in user's email is the invited one.
        // This server sends no email, so no address is ever "verified": we say
        // so here instead of relying on a default. TENANCY.md explains what
        // that means and what a production server would do.
        requireEmailVerificationOnInvitation: false,
      }),

      // The OAuth 2.1 server, set up for MCP: tokens are bound to our /mcp address.
      mcp({
        resource: `${baseURL}/mcp`,
        loginPage: SIGN_IN_PATH,
        consentPage: CONSENT_PATH,

        // Claude and ChatGPT may also register by Dynamic Client Registration,
        // which the 2026-07-28 spec still allows as the fallback. They register
        // before anyone signs in, so registration cannot need a session.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",

        // After sign-in, ask which company to use when there is more than one.
        postLogin: {
          page: SELECT_COMPANY_PATH,
          shouldRedirect: async ({ session, isContinuation }) => {
            const memberships = await companiesOf(await getDatabase(), session.userId);
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            if (!memberships.some((m) => m.organizationId === active)) return true;
            return !isContinuation && memberships.length > 1;
          },
          // Consent is stored per company, and this value becomes the token's company.
          consentReferenceId: ({ session }) =>
            (session as { activeOrganizationId?: string | null }).activeOrganizationId ?? undefined,
        },

        // Put the chosen company into the access token. No company, no token.
        customAccessTokenClaims: ({ referenceId }) => {
          if (!referenceId) {
            throw new APIError("FORBIDDEN", { message: "Choose a company before connecting." });
          }
          return { [ORG_CLAIM]: referenceId };
        },
      }),

      // Client ID Metadata Documents, the client registration the 2026-07-28 spec
      // prefers: the client's ID is an https URL to a JSON file describing it.
      cimd({ fetchClientMetadataResource: fetchClientMetadataOnWorkers, metadataProfile: "mcp-2026-07-28" }),
    ],
  });

  // The adapter type is tied to these exact options; the plain DBAdapter type is all the hooks need.
  database = auth.$context.then((ctx) => ctx.adapter as unknown as DBAdapter);
  return auth;
}

/** Makes a company named after the user, with the user as its only member and admin. */
async function createPersonalCompany(adapter: DBAdapter, userId: string): Promise<void> {
  const user = await adapter.findOne<{ name: string; email: string }>({ model: "user", where: [{ field: "id", value: userId }] });
  const company = await adapter.create<{ name: string; slug: string; createdAt: Date }, { id: string }>({
    model: "organization",
    data: { name: `${user?.name || user?.email || "My"}'s company`, slug: `personal-${userId.toLowerCase()}`, createdAt: new Date() },
  });
  await adapter.create({
    model: "member",
    data: { organizationId: company.id, userId, role: "admin", createdAt: new Date() },
  });
}

/** The companies a user belongs to, oldest membership first. */
function companiesOf(adapter: DBAdapter, userId: string): Promise<{ organizationId: string }[]> {
  return adapter.findMany<{ organizationId: string }>({
    model: "member",
    where: [{ field: "userId", value: userId }],
    sortBy: { field: "createdAt", direction: "asc" },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * How our auth server downloads a client's metadata document (CIMD).
 *
 * The URL comes from a stranger, so we are careful: https only, GET or HEAD
 * only, no IP addresses or localhost (so nobody can point us at an internal
 * machine), and we never follow a redirect. A Worker's fetch() goes out to the
 * public internet, so it cannot reach a private network behind it.
 */
const fetchClientMetadataOnWorkers: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:") throw new TypeError("Client metadata must be served over https.");
  if (request.method !== "GET" && request.method !== "HEAD") throw new TypeError("Client metadata is read with GET or HEAD only.");
  const host = url.hostname.toLowerCase();
  const isIpAddress = /^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[");
  if (isIpAddress || host === "localhost" || host.endsWith(".localhost") || !host.includes(".")) {
    throw new TypeError("Client metadata must come from a public host name.");
  }
  return fetch(request, { redirect: "manual" });
};
