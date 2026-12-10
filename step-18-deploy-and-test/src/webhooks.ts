/**
 * Calling an app's webhook (step 15): checking the address, signing, and sending.
 *
 * A webhook URL comes from the app, so it is untrusted input that makes OUR server send a request.
 * Without checks, someone could point it at an address inside a network ("server-side request
 * forgery"). We check it ourselves, every time we send, and do not rely on the platform:
 *
 *   - https only, no user name or password in it, and the normal port
 *   - the host is not localhost, an internal name, or a private, local or reserved address
 *   - the host's DNS answers (looked up over DNS-over-HTTPS) are all public addresses
 *   - redirects are never followed: a 3xx answer counts as a failed delivery
 *
 * What is left: DNS could change between our lookup and the request ("DNS rebinding"). A Worker
 * cannot connect to an address it chose itself over HTTPS, and Cloudflare's network does not let
 * a Worker reach private networks, so that gap is small. NOTES.md says so.
 *
 * Signing follows Standard Webhooks (https://www.standardwebhooks.com), as the Events extension asks:
 *   webhook-signature: v1,<base64 of HMAC-SHA256(secret, `${webhook-id}.${webhook-timestamp}.${body}`)>
 */

/** The app's secret: "whsec_" + base64 of 24 to 64 random bytes. */
export function secretBytes(secret: string): Uint8Array | undefined {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return undefined;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The address
// ---------------------------------------------------------------------------

/** The problem with an address the app gave, in words, or undefined when it is fine to try. */
export function urlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The callback URL is not a valid URL.";
  }
  if (url.protocol !== "https:") return "The callback URL must use https.";
  if (url.username || url.password) return "The callback URL must not contain a user name or password.";
  if (url.port && url.port !== "443") return "The callback URL must use the normal https port.";
  if (raw.length > 2000) return "The callback URL is too long.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isPrivateHost(host)) return "The callback URL must point to a public internet address.";
  return undefined;
}

const INTERNAL_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|localdomain)$/;

function isPrivateHost(host: string): boolean {
  if (host.startsWith("[")) return isPrivateIp(host.slice(1, -1));
  if (/^[\d.]+$/.test(host)) return isPrivateIp(host); // an IPv4 address (also odd forms, which we refuse)
  return !host.includes(".") || INTERNAL_NAMES.test(host);
}

/** True for every address that is not a normal public one (IANA's special-purpose lists). */
export function isPrivateIp(ip: string): boolean {
  const v4 = parseV4(ip);
  if (v4) return privateV4(v4);
  const v6 = parseV6(ip);
  if (!v6) return true; // not an address we understand: refuse
  const [a, b] = [v6[0]!, v6[1]!];
  if (v6.slice(0, 7).every((x) => x === 0) && v6[7]! <= 1) return true; // :: and ::1
  if (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) return privateV4([v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255]); // ::ffff:a.b.c.d
  if (a === 0x64 && b === 0xff9b) return true; // 64:ff9b::/96, NAT64
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7, private
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10, link-local
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x2001 && b < 0x0200) return true; // 2001::/23, IETF special purposes
  if (a === 0x2002) return true; // 6to4 can hide a private IPv4 address
  return false;
}

function parseV4(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p))) return undefined;
  const n = parts.map(Number);
  return n.every((x) => x <= 255) ? n : undefined;
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 || // this network, private, loopback, multicast and reserved
    (a === 100 && b! >= 64 && b! <= 127) || // shared address space (carrier NAT)
    (a === 169 && b === 254) || // link-local, where cloud metadata services live
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, documentation
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function parseV6(ip: string): number[] | undefined {
  if (!/^[0-9a-f:.]+$/i.test(ip) || ip.split("::").length > 2) return undefined;
  let tail: number[] = [];
  let text = ip;
  const lastColon = ip.lastIndexOf(":");
  if (ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseV4(ip.slice(lastColon + 1));
    if (!v4) return undefined;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    // "::ffff:1.2.3.4" -> "::ffff", and "::1.2.3.4" -> "::"
    text = ip[lastColon - 1] === ":" ? ip.slice(0, lastColon + 1) : ip.slice(0, lastColon);
  }
  const groups = (s: string) => (s === "" ? [] : s.split(":").map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN)));
  const [head, rest] = text.split("::") as [string, string | undefined];
  const left = groups(head);
  const right = rest === undefined ? [] : groups(rest);
  const missing = 8 - tail.length - left.length - right.length;
  if (missing < 0 || (rest === undefined && missing !== 0)) return undefined;
  const all = [...left, ...Array<number>(rest === undefined ? 0 : missing).fill(0), ...right, ...tail];
  return all.length === 8 && all.every((x) => Number.isInteger(x)) ? all : undefined;
}

/**
 * Looks the host up (A and AAAA) through Cloudflare's DNS-over-HTTPS. undefined when every answer
 * is a public address; otherwise what is wrong. An IP-literal host was checked by urlProblem already.
 */
export async function dnsProblem(raw: string): Promise<string | undefined> {
  const host = new URL(raw).hostname.replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return undefined;
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return "The callback host could not be looked up.";
    const answer = (await response.json()) as { Answer?: { type: number; data: string }[] };
    for (const record of answer.Answer ?? []) if (record.type === 1 || record.type === 28) addresses.push(record.data);
  }
  if (addresses.length === 0) return "The callback host has no address.";
  return addresses.some(isPrivateIp) ? "The callback URL must point to a public internet address." : undefined;
}

// ---------------------------------------------------------------------------
// Signing and sending
// ---------------------------------------------------------------------------

export async function sign(secrets: Uint8Array[], id: string, timestamp: number, body: string): Promise<string> {
  const signatures: string[] = [];
  for (const secret of secrets) {
    const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
    signatures.push(`v1,${btoa(String.fromCharCode(...mac))}`);
  }
  // During a secret change both are sent, space-separated, so the app accepts either.
  return signatures.join(" ");
}

export type Sent = { ok: true; body: string } | { ok: false; reason: "connection_refused" | "timeout" | "http_4xx" | "http_5xx" | "redirect" | "address"; status?: number };

/**
 * Checks the address again (it may have changed since the subscription), signs, and POSTs once.
 * The answer's body is read only for the verification challenge, and at most 1 KB of it.
 */
export async function postSigned(url: string, secrets: Uint8Array[], subscriptionId: string, webhookId: string, payload: object): Promise<Sent> {
  if (urlProblem(url) || (await dnsProblem(url).catch(() => "lookup failed"))) return { ok: false, reason: "address" };
  const body = JSON.stringify(payload); // these exact bytes are signed and sent
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual", // never follow a redirect: it could lead anywhere
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(secrets, webhookId, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    });
  } catch (error) {
    return { ok: false, reason: (error as Error).name === "TimeoutError" ? "timeout" : "connection_refused" };
  }
  if (response.status >= 300 && response.status < 400) return { ok: false, reason: "redirect", status: response.status };
  if (response.status >= 400) return { ok: false, reason: response.status < 500 ? "http_4xx" : "http_5xx", status: response.status };
  const text = (await response.text()).slice(0, 1024);
  return { ok: true, body: text };
}
