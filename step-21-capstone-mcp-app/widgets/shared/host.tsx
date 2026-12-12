/**
 * What every widget shares: the connection to the host (Claude or ChatGPT).
 *
 *   host -> widget   the tool's result arrives as a message (ontoolresult)
 *   widget -> host   callTool() asks the host to call a tool on our server. The host
 *                    does it with the user's own sign-in, so the server checks the
 *                    company again. The widget itself has no token and no network.
 *
 * Only the standard MCP Apps library is used: nothing made for one host.
 */
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

/** Checks that a value has the shape the widget needs, before the widget uses it. */
export type Check<T> = (value: unknown) => value is T;

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;

const UNREADABLE = "This screen could not read the answer. Ask again in the chat.";

const textOf = (result: ToolResult): string => (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(" ").trim();

/** `unsure` means we cannot tell whether the server did the work: the connection failed, for example. */
export type Outcome<T> = { data: T } | { error: string; unsure: boolean };

function outcomeOf<T>(result: ToolResult, check: Check<T>): Outcome<T> {
  if (result.isError) return { error: textOf(result) || UNREADABLE, unsure: false };
  if (check(result.structuredContent)) return { data: result.structuredContent };
  return { error: UNREADABLE, unsure: true };
}

/** Calls a tool on our server, through the host. */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>, check: Check<T>): Promise<Outcome<T>> {
  try {
    return outcomeOf(await app.callServerTool({ name, arguments: args }), check);
  } catch {
    return { error: "The connection to Stockroom failed.", unsure: true };
  }
}

/** Some hosts show widgets but do not let them call tools. Then the buttons that need it are hidden. */
export const canCallTools = (app: App): boolean => app.getHostCapabilities()?.serverTools !== undefined;

/** Connects to the host and draws `children` once the tool's result has arrived. */
function Widget<T>({ name, check, children }: { name: string; check: Check<T>; children: (data: T, app: App) => ReactNode }) {
  const [outcome, setOutcome] = useState<Outcome<T>>();
  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // Set before connecting, because the result can arrive straight after.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => setOutcome(outcomeOf(result as ToolResult, check));
      created.ontoolcancelled = () => setOutcome({ error: "The request was stopped.", unsure: false });
    },
  });
  // Copies the host's colours, fonts and light or dark theme onto the page.
  useHostStyles(app, app?.getHostContext());

  if (error) return <Notice kind="error">This screen could not connect to the chat app.</Notice>;
  if (!app || !outcome) return <Notice kind="info">Loading…</Notice>;
  if ("error" in outcome) return <Notice kind="error">{outcome.error}</Notice>;
  return children(outcome.data, app);
}

/** Starts a widget: the last line of each widget file. */
export function start<T>(name: string, check: Check<T>, View: (props: { data: T; app: App }) => ReactNode): void {
  createRoot(document.getElementById("root")!).render(
    <main>
      <Widget name={name} check={check}>
        {(data, app) => <View data={data} app={app} />}
      </Widget>
    </main>,
  );
}

export function Notice({ kind, children }: { kind: "info" | "error" | "success"; children: ReactNode }) {
  return (
    <p className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

// ---- Formats ----

/** An amount in the company's currency (a three-letter code). An unknown code falls back to "123.45 XYZ". */
export function money(amount: number, currency = "USD", whole = false): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, ...(whole ? { maximumFractionDigits: 0 } : {}) }).format(amount);
  } catch {
    return `${amount.toFixed(whole ? 0 : 2)} ${currency}`;
  }
}
export const wholeMoney = (amount: number, currency = "USD"): string => money(amount, currency, true);
export const count = (n: number, one: string): string => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/** "2026-11" -> "Nov 2026" and "2026-11-30" -> "Nov 30, 2026". Read as UTC, so the day never shifts. */
export function dateLabel(text: string): string {
  const day = text.length > 7;
  const date = new Date(`${day ? text : `${text}-01`}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return text;
  return date.toLocaleDateString("en-US", { year: "numeric", month: "short", timeZone: "UTC", ...(day ? { day: "numeric" } : {}) });
}
