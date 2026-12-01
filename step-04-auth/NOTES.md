# Step 04 notes

Live MCP URL: https://learn-mcp-step-04.shoaib76.workers.dev/mcp

Defence video: (not needed yet; add the link here when recorded)

## What I built

The notes server from step 3, now behind sign-in.

- **Sign-in:** Better Auth is the OAuth server. Users and companies live in Cloudflare D1. Notes stay in Workers KV.
- **Pages:** `/sign-in` (sign in or create an account), `/select-company` (only if you are in more than one company) and `/consent` (Allow or Deny).
- **Companies:** your first sign-in makes your own company, with you as its `admin`.
- **The token** carries your user ID (`sub`) and your company (`org_id`). Tools never take a user or company as input.
- **Role:** read from D1 on every call, so a removal or demotion counts at once.
- **Notes keys:** `org:<orgId>:user:<userId>:note:<noteId>`. You see only your own notes.
- **New tool:** `list_company_members`, for admins only. A member gets a "403 Forbidden" error.

## Client registration: CIMD and DCR

- Our auth server supports **Client ID Metadata Documents (CIMD)**, the way the 2026-07-28 spec prefers. The app's ID is an https link to a small JSON file about the app.
- It also keeps **Dynamic Client Registration (DCR)** as the fallback for older apps.
- To see which one Claude and ChatGPT used, run this after connecting. A client ID that starts with `https://` is CIMD. A random ID is DCR.

```powershell
npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT clientId, name FROM oauthClient"
```

Result: **both used CIMD**, not DCR.
- Claude: `https://claude.ai/oauth/mcp-oauth-client-metadata`
- ChatGPT: `https://chatgpt.com/oauth/client.json`

## Tests

`npm test` runs 54 tests. Step 4 adds `test/auth.test.ts`:

- no token, a made-up token or a forged token gets 401, with the link to the discovery document
- the discovery documents are correct
- wrong password, short password, too many password guesses (429), and clicking Deny
- Sara cannot list, read, delete or attach Ali's note
- a member gets 403 from `list_company_members`, and a promotion or demotion counts on the next call
- a removed member is shut out on the next call, even with a token that has not expired

## Security review

- **Tokens:** `requireMcpAuth` checks the signature, issuer, audience (`/mcp` of this Worker) and expiry. A token made for another server is refused.
- **Redirect links:** Better Auth only sends the code back to a redirect link the app registered. PKCE (S256) is required.
- **Secrets:** `BETTER_AUTH_SECRET` is only in `.dev.vars` (not committed) and in Wrangler secrets.
- **Pages:** strict Content-Security-Policy, and no other site can show them in a frame (stops clickjacking on "Allow").
- **CORS:** not opened. Claude and ChatGPT call the server from their own servers, not from a browser.
- **Rate limit:** sign-in tries are counted per IP in D1.

## Manual tests in Claude and ChatGPT

I emptied the test data and started again from zero.

- **John in Claude** (`claude.png`): signed up, saved "Call with Ali at Karachi Foods", and `list_company_members` showed John as the only admin.
- **Shoaib in ChatGPT** (`chatgpt.png`): signed up, saved "Call with Munir", and saw only that 1 note, not John's. Shoaib is admin of his own company. (His email is hidden in the picture.)
- Tip: ChatGPT kept using the first account until I cleared the site's cookies, because the browser remembered the sign-in.
- Tip: in Claude, the step 02 and step 03 connectors were also on, so "List my notes" also showed their notes. Those steps have no login, so everyone shares their notes. Only the step 04 notes are private.
- **Member gets 403** (`chatgpt-member-403.png`): I added Shoaib to John's company as a `member`. Shoaib connected in ChatGPT and chose John's company. `list_company_members` answered "403 Forbidden: only company admins can list members", and `list_notes` showed 0 notes, so John's note stays John's.
- **Wrong password and Deny:** covered by the automated tests (`test/auth.test.ts`).
