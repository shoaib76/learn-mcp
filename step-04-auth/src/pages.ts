/**
 * The three small web pages of the sign-in flow. Claude or ChatGPT opens them
 * in a browser window when the user connects:
 *
 *   /sign-in         sign in, or create an account (a new account gets its own company)
 *   /select-company  only shown when the user belongs to more than one company
 *   /consent         "Allow <app> to use your Stockroom notes?"
 *
 * Better Auth sends the user here with a SIGNED query string (it ends in
 * &sig=...). Each page passes that query back as `oauth_query`, so Better Auth
 * knows which OAuth request to continue and can tell it was not changed.
 *
 * The pages are plain HTML with a little script. Text that comes from
 * elsewhere (an app's name, a company name) is set with textContent, never as
 * HTML, so it cannot inject code.
 */
import { AUTH_BASE_PATH } from "./auth";

/** Shared script: talk to Better Auth and follow the redirect it returns. */
const HELPERS = `
const oauthQuery = location.search.startsWith("?") ? location.search.slice(1) : "";
const api = (path, body) => fetch("${AUTH_BASE_PATH}" + path, body === undefined
  ? { credentials: "same-origin" }
  : { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const show = (text) => { const el = document.getElementById("message"); el.textContent = text; el.hidden = !text; };
async function follow(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { show(data.message || data.error_description || "Something went wrong. Please try again."); return; }
  if (data.url) { location.href = data.url; return; }
  show("Done. You can close this window and go back to Claude or ChatGPT.");
}`;

export function signInPage(): Response {
  return page(
    "Sign in to Stockroom notes",
    `
<h1>Sign in to Stockroom notes</h1>
<p>Claude or ChatGPT wants to use your notes. Sign in, or create an account.</p>
<form id="sign-in">
  <h2>I have an account</h2>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10"></label>
  <button>Sign in</button>
</form>
<form id="sign-up">
  <h2>I am new</h2>
  <label>Name <input name="name" autocomplete="name" required maxlength="80"></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password (at least 10 characters) <input name="password" type="password" autocomplete="new-password" required minlength="10"></label>
  <button>Create account</button>
</form>
<p id="message" role="alert" hidden></p>`,
    `${HELPERS}
const fields = (form) => Object.fromEntries(new FormData(form));
document.getElementById("sign-in").addEventListener("submit", async (e) => {
  e.preventDefault(); show("");
  const { email, password } = fields(e.target);
  await follow(await api("/sign-in/email", { email, password, oauth_query: oauthQuery || undefined }));
});
document.getElementById("sign-up").addEventListener("submit", async (e) => {
  e.preventDefault(); show("");
  const { name, email, password } = fields(e.target);
  await follow(await api("/sign-up/email", { name, email, password, oauth_query: oauthQuery || undefined }));
});`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `
<h1>Choose a company</h1>
<p>You belong to more than one company. Pick the one whose notes this connection should use.</p>
<ul id="companies"></ul>
<p id="message" role="alert" hidden></p>`,
    `${HELPERS}
(async () => {
  const response = await api("/organization/list");
  const companies = response.ok ? await response.json() : [];
  if (!companies.length) { show("You are not in any company yet. Ask a company admin to add you."); return; }
  const list = document.getElementById("companies");
  for (const company of companies) {
    const button = document.createElement("button");
    button.textContent = company.name;
    button.addEventListener("click", async () => {
      show("");
      const set = await api("/organization/set-active", { organizationId: company.id });
      if (!set.ok) { await follow(set); return; }
      await follow(await api("/oauth2/continue", { postLogin: true, oauth_query: oauthQuery }));
    });
    const item = document.createElement("li");
    item.append(button);
    list.append(item);
  }
})();`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access?",
    `
<h1>Allow <span id="app">this app</span> to use Stockroom notes?</h1>
<p>Signed in as <strong id="who">…</strong>, for the company <strong id="company">…</strong>.</p>
<p>It will be able to read, create and delete <em>your own</em> notes in this company, and see your name and email.</p>
<p>Asked for: <code id="scopes"></code></p>
<div class="row">
  <button id="allow">Allow</button>
  <button id="deny" class="secondary">Deny</button>
</div>
<p id="message" role="alert" hidden></p>`,
    `${HELPERS}
const params = new URLSearchParams(oauthQuery);
document.getElementById("scopes").textContent = params.get("scope") || "(none)";
(async () => {
  const client = await api("/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""));
  if (client.ok) { const c = await client.json(); if (c.client_name) document.getElementById("app").textContent = c.client_name; }
  const session = await api("/get-session");
  const s = session.ok ? await session.json() : null;
  if (s) document.getElementById("who").textContent = s.user.email;
  const orgs = await api("/organization/list");
  const list = orgs.ok ? await orgs.json() : [];
  const active = list.find((o) => o.id === s?.session?.activeOrganizationId);
  document.getElementById("company").textContent = active ? active.name : "(none)";
})();
const answer = async (accept) => { show(""); await follow(await api("/oauth2/consent", { accept, oauth_query: oauthQuery })); };
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );
}

/** Wraps a page in simple HTML with strict security headers. */
function page(title: string, body: string, script: string): Response {
  // A fresh random nonce per page: only our own inline script may run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 28rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  form { display: grid; gap: .6rem; margin: 1.5rem 0; padding: 1rem; border: 1px solid #8884; border-radius: .6rem; }
  label { display: grid; gap: .2rem; }
  input, button { font: inherit; padding: .5rem .7rem; border-radius: .4rem; border: 1px solid #8886; }
  button { cursor: pointer; background: #2457d6; color: white; border: none; }
  button.secondary { background: transparent; color: inherit; border: 1px solid #8886; }
  ul { list-style: none; padding: 0; display: grid; gap: .5rem; }
  .row { display: flex; gap: .6rem; }
  #message { color: #c0392b; }
</style>
</head>
<body>${body}
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our script and style run, nothing loads from other sites, and no
      // other site may show these pages in a frame (that would let it trick
      // people into clicking "Allow").
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}
