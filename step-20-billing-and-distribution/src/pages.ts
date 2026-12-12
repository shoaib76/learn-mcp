/**
 * The four small web pages of the sign-in flow. Claude or ChatGPT opens them
 * in a browser window when the user connects:
 *
 *   /sign-in         sign in with email and password (Better Auth's loginPage)
 *   /sign-up         create an account (a new account gets its own company)
 *   /select-company  only shown when the user belongs to more than one company
 *   /consent         "Allow <app> to use your Stockroom sales data?"
 *   /accept-invitation  (new in step 7) an invited person signs in and joins a company
 *
 * Better Auth sends the user to /sign-in with a SIGNED query string (it ends
 * in &sig=...). The pages pass that query back as `oauth_query`, so Better
 * Auth knows which OAuth request to continue and can tell it was not changed.
 * The links between /sign-in and /sign-up keep the same query, so the user
 * can switch pages without losing their place in the flow.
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
const show = (text, kind = "error") => {
  const el = document.getElementById("message");
  el.textContent = text; el.hidden = !text; el.className = "message " + kind;
};
const busy = (button, on) => { if (button) { button.disabled = on; button.classList.toggle("loading", on); } };
async function follow(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { show(data.message || data.error_description || "Something went wrong. Please try again."); return false; }
  if (data.url) { location.href = data.url; return true; }
  show("Done. You can close this window and go back to Claude or ChatGPT.", "ok");
  return true;
}
// Keep the signed OAuth query on links between pages.
for (const link of document.querySelectorAll("a[data-keep-query]")) link.href = link.getAttribute("href") + location.search;
`;

/** Runs a form: collects its fields, calls Better Auth, shows errors. */
const FORM_SCRIPT = (id: string, path: string, fields: string[]) => `
document.getElementById("${id}").addEventListener("submit", async (e) => {
  e.preventDefault(); show("");
  const button = e.target.querySelector("button");
  const all = Object.fromEntries(new FormData(e.target));
  const body = { ${fields.map((f) => `${f}: all.${f}`).join(", ")}, oauth_query: oauthQuery || undefined };
  busy(button, true);
  const done = await follow(await api("${path}", body)).catch(() => { show("No connection. Please try again."); return false; });
  if (!done) busy(button, false);
});`;

export function signInPage(): Response {
  return page(
    "Sign in",
    `
<h1>Welcome back</h1>
<p class="lead">Sign in to connect your Stockroom sales data.</p>
<form id="sign-in">
  <label>Email <input name="email" type="email" autocomplete="email" required autofocus></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10"></label>
  <p id="message" class="message" role="alert" hidden></p>
  <button class="primary">Sign in</button>
</form>
<p class="switch">New here? <a href="/sign-up" data-keep-query>Create an account</a></p>`,
    `${HELPERS}${FORM_SCRIPT("sign-in", "/sign-in/email", ["email", "password"])}`,
  );
}

export function signUpPage(): Response {
  return page(
    "Create account",
    `
<h1>Create your account</h1>
<p class="lead">You will get your own company, and you will be its admin.</p>
<form id="sign-up">
  <label>Full name <input name="name" autocomplete="name" required maxlength="80" autofocus></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="new-password" required minlength="10">
    <span class="hint">At least 10 characters.</span></label>
  <p id="message" class="message" role="alert" hidden></p>
  <button class="primary">Create account</button>
</form>
<p class="switch">Already have an account? <a href="/sign-in" data-keep-query>Sign in</a></p>`,
    `${HELPERS}${FORM_SCRIPT("sign-up", "/sign-up/email", ["name", "email", "password"])}`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `
<h1>Choose a company</h1>
<p class="lead">You belong to more than one company. Pick the one this connection should use.</p>
<ul id="companies" class="choices"><li class="muted">Loading…</li></ul>
<p id="message" class="message" role="alert" hidden></p>`,
    `${HELPERS}
(async () => {
  const response = await api("/organization/list");
  const companies = response.ok ? await response.json() : [];
  const list = document.getElementById("companies");
  list.replaceChildren();
  if (!companies.length) { show("You are not in any company yet. Ask a company admin to add you."); return; }
  for (const company of companies) {
    const button = document.createElement("button");
    button.className = "choice";
    const badge = document.createElement("span");
    badge.className = "avatar";
    badge.textContent = (company.name || "?").slice(0, 1).toUpperCase();
    const name = document.createElement("span");
    name.textContent = company.name;
    button.append(badge, name);
    button.addEventListener("click", async () => {
      show(""); busy(button, true);
      const set = await api("/organization/set-active", { organizationId: company.id });
      const ok = set.ok ? await follow(await api("/oauth2/continue", { postLogin: true, oauth_query: oauthQuery })) : await follow(set);
      if (!ok) busy(button, false);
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
<h1><span id="app">This app</span> wants to use Stockroom sales data</h1>
<div class="who">
  <div><span class="muted">Signed in as</span> <strong id="who">…</strong></div>
  <div><span class="muted">Company</span> <strong id="company">…</strong></div>
</div>
<p class="muted">If you allow it, it will be able to:</p>
<ul class="can">
  <li>Read <strong>this company's</strong> sales data (customers, products, orders and sales policies) and record new orders</li>
  <li>If you are an admin: change the company's settings and policy documents, and invite or remove members</li>
  <li>See your name and email</li>
</ul>
<p id="message" class="message" role="alert" hidden></p>
<div class="row">
  <button id="deny" class="secondary">Deny</button>
  <button id="allow" class="primary">Allow</button>
</div>
<p class="fine">You can remove this connection at any time in Claude or ChatGPT.</p>`,
    `${HELPERS}
const params = new URLSearchParams(oauthQuery);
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
const answer = async (button, accept) => {
  show(""); busy(button, true);
  if (!(await follow(await api("/oauth2/consent", { accept, oauth_query: oauthQuery })))) busy(button, false);
};
document.getElementById("allow").addEventListener("click", (e) => answer(e.currentTarget, true));
document.getElementById("deny").addEventListener("click", (e) => answer(e.currentTarget, false));`,
  );
}

/**
 * /accept-invitation?id=... (new in step 7). An admin's invite_member tool
 * gives them this link to pass on. The invited person signs in (or creates an
 * account) here, sees which company invited them, and accepts. Better Auth's
 * organization plugin does the accepting, and it refuses unless the signed-in
 * account's email is the invited email.
 */
export function acceptInvitationPage(): Response {
  return page(
    "Join a company",
    `
<h1>Join a company</h1>
<p class="lead" id="lead">You were invited to a Stockroom company.</p>
<div id="signed-in" hidden>
  <div class="who"><div><span class="muted">Signed in as</span> <strong id="who">…</strong></div></div>
  <button id="accept" class="primary" hidden>Accept the invitation</button>
  <p class="switch"><a href="#" id="sign-out">Not you? Sign out</a></p>
</div>
<form id="sign-in" hidden>
  <p class="muted">Sign in with the email address the invitation is for.</p>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10"></label>
  <button class="primary">Sign in</button>
  <p class="switch">No account yet? <a href="#" id="to-sign-up">Create one</a></p>
</form>
<form id="sign-up" hidden>
  <p class="muted">Create your account with the email address the invitation is for.</p>
  <label>Full name <input name="name" autocomplete="name" required maxlength="80"></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="new-password" required minlength="10">
    <span class="hint">At least 10 characters.</span></label>
  <button class="primary">Create account</button>
  <p class="switch">Already have an account? <a href="#" id="to-sign-in">Sign in</a></p>
</form>
<p id="message" class="message" role="alert" hidden></p>`,
    `${HELPERS}
const invitationId = new URLSearchParams(location.search).get("id") || "";
const $ = (id) => document.getElementById(id);
const showOnly = (id) => { for (const p of ["signed-in", "sign-in", "sign-up"]) $(p).hidden = p !== id; };
async function refresh() {
  show("");
  if (!invitationId) { showOnly(""); show("This link has no invitation in it. Ask the admin who invited you for a new link."); return; }
  const session = await api("/get-session");
  const s = session.ok ? await session.json() : null;
  if (!s) { showOnly("sign-in"); return; }
  showOnly("signed-in");
  $("who").textContent = s.user.email;
  const found = await api("/organization/get-invitation?id=" + encodeURIComponent(invitationId));
  const invitation = found.ok ? await found.json() : null;
  if (!invitation) {
    $("accept").hidden = true;
    const data = await found.json().catch(() => ({}));
    show((data.message || "This invitation was not found.") + " It may be for another email, already used, or expired.");
    return;
  }
  $("lead").textContent = (invitation.inviterEmail || "An admin") + " invited you to " + invitation.organizationName + " as " + (invitation.role || "member") + ".";
  $("accept").hidden = false;
  $("accept").dataset.company = invitation.organizationName;
}
function onForm(id, path, fields) {
  $(id).addEventListener("submit", async (e) => {
    e.preventDefault(); show("");
    const button = e.target.querySelector("button");
    const all = Object.fromEntries(new FormData(e.target));
    busy(button, true);
    const response = await api(path, Object.fromEntries(fields.map((f) => [f, all[f]]))).catch(() => null);
    busy(button, false);
    if (!response || !response.ok) {
      const data = response ? await response.json().catch(() => ({})) : {};
      show(data.message || "That did not work. Please try again.");
      return;
    }
    await refresh();
  });
}
onForm("sign-in", "/sign-in/email", ["email", "password"]);
onForm("sign-up", "/sign-up/email", ["name", "email", "password"]);
$("to-sign-up").addEventListener("click", (e) => { e.preventDefault(); show(""); showOnly("sign-up"); });
$("to-sign-in").addEventListener("click", (e) => { e.preventDefault(); show(""); showOnly("sign-in"); });
$("sign-out").addEventListener("click", async (e) => { e.preventDefault(); await api("/sign-out", {}); await refresh(); });
$("accept").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  show(""); busy(button, true);
  const response = await api("/organization/accept-invitation", { invitationId }).catch(() => null);
  busy(button, false);
  if (!response || !response.ok) {
    const data = response ? await response.json().catch(() => ({})) : {};
    show(data.message || "The invitation could not be accepted. Please try again.");
    return;
  }
  button.hidden = true;
  show("You joined " + (button.dataset.company || "the company") + ". Now go back to Claude or ChatGPT, disconnect the Stockroom connector, connect again, and pick this company.", "ok");
});
refresh();`,
  );
}

/**
 * Step 20: the page Stripe's Checkout sends the person back to. It only says what happens next:
 * the plan changes when Stripe's webhook arrives, not because someone opened this page.
 */
export function billingPage(checkout: string | null): Response {
  const done = checkout === "done";
  return page(
    done ? "Payment received" : "Payment not finished",
    done
      ? "<h1>Thank you</h1><p>Stripe has your payment. Your company's plan changes within a minute, as soon as Stripe confirms it to Stockroom.</p><p>Go back to Claude or ChatGPT and ask: <b>What is my plan?</b></p>"
      : "<h1>No payment was made</h1><p>Nothing was charged and your plan is the same. You can close this page and go back to the chat.</p>",
    "",
  );
}

/** Wraps a page in the shared layout with strict security headers. */
function page(title: string, body: string, script: string): Response {
  // A fresh random nonce per page: only our own inline script and style may run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom</title>
<style nonce="${nonce}">${STYLES}</style>
</head>
<body>
<main class="card">
  <div class="brand"><span class="logo">S</span> Stockroom</div>
  ${body}
</main>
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

// One small style sheet for all pages. It follows the visitor's light or dark setting.
const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f4f6fb; --card: #ffffff; --text: #1b2333; --muted: #667085; --line: #e3e7ef;
  --brand: #2457d6; --brand-dark: #1b45ad; --danger: #c0392b; --ok: #1e8e5a; --soft: #eef3ff;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #0f1420; --card: #171e2d; --text: #e8ecf4; --muted: #98a2b3; --line: #2a3346; --soft: #1d2a47; }
}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; background: var(--bg); color: var(--text); line-height: 1.5; }
.card { width: 100%; max-width: 26rem; background: var(--card); border: 1px solid var(--line); border-radius: 1rem; padding: 2rem; box-shadow: 0 10px 30px #0000000f; }
.brand { display: flex; align-items: center; gap: .5rem; font-weight: 700; margin-bottom: 1.5rem; }
.logo { display: grid; place-items: center; width: 2rem; height: 2rem; border-radius: .5rem; background: var(--brand); color: #fff; }
h1 { font-size: 1.4rem; margin: 0 0 .3rem; }
.lead { color: var(--muted); margin: 0 0 1.5rem; }
form { display: grid; gap: 1rem; }
label { display: grid; gap: .35rem; font-size: .9rem; font-weight: 600; }
input { font: inherit; font-weight: 400; padding: .65rem .8rem; border-radius: .55rem; border: 1px solid var(--line); background: transparent; color: inherit; }
input:focus { outline: 2px solid var(--brand); outline-offset: 1px; border-color: transparent; }
.hint { font-weight: 400; font-size: .8rem; color: var(--muted); }
button { font: inherit; font-weight: 600; padding: .7rem 1rem; border-radius: .55rem; cursor: pointer; border: 1px solid transparent; }
button.primary { background: var(--brand); color: #fff; }
button.primary:hover { background: var(--brand-dark); }
button.secondary { background: transparent; color: inherit; border-color: var(--line); }
button:disabled { opacity: .6; cursor: wait; }
.switch { text-align: center; color: var(--muted); margin: 1.5rem 0 0; font-size: .9rem; }
a { color: var(--brand); font-weight: 600; text-decoration: none; }
a:hover { text-decoration: underline; }
.message { margin: 0; padding: .6rem .8rem; border-radius: .5rem; font-size: .9rem; }
.message.error { color: var(--danger); background: color-mix(in srgb, var(--danger) 10%, transparent); }
.message.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, transparent); }
.muted { color: var(--muted); }
.choices { list-style: none; padding: 0; margin: 0; display: grid; gap: .6rem; }
.choice { width: 100%; display: flex; align-items: center; gap: .75rem; text-align: left; background: transparent; color: inherit; border-color: var(--line); }
.choice:hover { background: var(--soft); border-color: var(--brand); }
.avatar { display: grid; place-items: center; width: 2rem; height: 2rem; border-radius: 50%; background: var(--soft); color: var(--brand); }
.who { display: grid; gap: .3rem; padding: .8rem 1rem; border-radius: .6rem; background: var(--soft); margin: 1rem 0; font-size: .9rem; }
.can { padding-left: 1.2rem; margin: .3rem 0 1.2rem; }
.can li { margin: .3rem 0; }
.row { display: grid; grid-template-columns: 1fr 1fr; gap: .6rem; }
.fine { font-size: .8rem; color: var(--muted); text-align: center; margin: 1rem 0 0; }
`;
