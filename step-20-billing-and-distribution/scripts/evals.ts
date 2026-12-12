/**
 * The eval set (step 17): does the model choose the right tool for a realistic request?
 *
 *   npm run evals                 both parts
 *   npm run evals -- --choice     part 1 only
 *   npm run evals -- --connector  part 2 only
 *   npm run evals:production      the same against production (staging is the default)
 *   npm run evals:dashboard       step 19: the 20 dashboard prompts in evals/dashboard.json, against production
 *
 * Step 18: it ends with a pass rate and exits 1 below EVAL_MIN_PASS_RATE (0.9 unless set), so CI can
 * stop a release whose tool choice got worse.
 *
 * Part 1, choice only. Reads the tool definitions from the deployed server's tools/list, sends each
 * of the 30 prompts in evals/prompts.json to the Claude API with those definitions, and checks the
 * tool and arguments the model chooses. Nothing runs: the model's choice is the result.
 *
 * Part 2, MCP connector. Sends the read-only prompts with the deployed server attached through the
 * Claude API's MCP connector, so the tools really run (write tools are switched off for it). The
 * connector returns no widgets, so screens are checked in the manual pass (evals/manual.md).
 *
 * It writes evals/results-api.md. It needs, in .dev.vars:
 *   ANTHROPIC_API_KEY   a Claude API key with credits (each full run costs a little)
 *   EVAL_MCP_TOKEN_STAGING (or _PRODUCTION)  an access token for THAT stage's server, for a TEST user (see below)
 * The server address comes from stages.ts: staging by default (the release gate), or --production.
 *
 * The token: in the MCP Inspector, connect to the deployed /mcp, sign in as a test user,
 * and copy the access token it shows. It expires within the hour; never commit it.
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { STAGES } from "../stages.ts";

type Expected = {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  tool: string;
  args: Record<string, unknown>;
  widget: string | null;
  read_only: boolean;
  also_ok?: string[];
};
// Step 19: for show_dashboard, "panel_kinds" in args means "the panels must include these kinds".
type Result = { id: string; part: "choice" | "connector"; expected: string; got: string; argsOk: boolean; pass: boolean; note: string };

const MODEL = "claude-opus-5-5";
// Step 19: --set dashboard reads the dashboard prompts instead of the step 17 set.
const setFile = process.argv.includes("--set") ? `evals/${process.argv[process.argv.indexOf("--set") + 1]}.json` : "evals/prompts.json";
const set = JSON.parse(readFileSync(setFile, "utf8")) as { today: string; prompts: Expected[] };
if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");
const apiKey = process.env.ANTHROPIC_API_KEY;
const tokenName = `EVAL_MCP_TOKEN_${process.argv.includes("--production") ? "PRODUCTION" : "STAGING"}`;
const token = process.env[tokenName];
// Step 18: the eval runs against STAGING before a release; add --production to check production.
const base = STAGES[process.argv.includes("--production") ? "production" : "staging"].url;
if (!apiKey || !token || !base) {
  console.error(`npm run evals needs ANTHROPIC_API_KEY and ${tokenName} in .dev.vars. Nothing was sent.`);
  process.exit(1);
}
const mcpUrl = `${base}/mcp`;
const client = new Anthropic({ apiKey });
const system = `You are the sales assistant of a Stockroom customer. Today is ${set.today}. Use the Stockroom tools to do what the user asks.`;

/** The deployed server's tools, as the Claude API wants them. */
async function serverTools(): Promise<Anthropic.Tool[]> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-method": "tools/list" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!response.ok) throw new Error(`tools/list answered ${response.status}. Is ${tokenName} still valid, and for this stage?`);
  const text = await response.text();
  // The answer is JSON, or one server-sent event holding the JSON.
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6)) as {
    result: { tools: { name: string; description?: string; inputSchema: Anthropic.Tool.InputSchema }[] };
  };
  return json.result.tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
}

/** Every expected argument is there with the same value (text compared without case). */
function argsMatch(expected: Record<string, unknown>, got: unknown): boolean {
  const actual = (got ?? {}) as Record<string, unknown>;
  return Object.entries(expected).every(([k, v]) =>
    k === "panel_kinds"
      ? (v as string[]).every((kind) => Array.isArray(actual.panels) && actual.panels.some((p) => (p as { kind?: string })?.kind === kind))
      : typeof v === "string"
        ? String(actual[k] ?? "").toLowerCase() === v.toLowerCase()
        : JSON.stringify(actual[k]) === JSON.stringify(v),
  );
}

function grade(p: Expected, part: Result["part"], got: string, input: unknown, note = ""): Result {
  const name = got || "(no tool)";
  const toolOk = name === p.tool || (p.also_ok ?? []).includes(name);
  // Arguments are graded only when the expected tool itself was chosen.
  const argsOk = got !== p.tool || argsMatch(p.args, input);
  return { id: p.id, part, expected: p.tool, got: got || "(no tool)", argsOk, pass: toolOk && argsOk, note };
}

async function choice(tools: Anthropic.Tool[]): Promise<Result[]> {
  const results: Result[] = [];
  for (const p of set.prompts) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system,
      tools,
      tool_choice: { type: "auto" },
      output_config: { effort: "low" },
      messages: [{ role: "user", content: p.prompt }],
    });
    if (response.stop_reason === "refusal") {
      results.push(grade(p, "choice", "", undefined, "refused"));
      continue;
    }
    const call = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    results.push(grade(p, "choice", call?.name ?? "", call?.input));
    console.log(`${p.id} ${results.at(-1)!.pass ? "pass" : "FAIL"}  ${p.tool} -> ${call?.name ?? "(no tool)"}`);
  }
  return results;
}

async function connector(tools: Anthropic.Tool[]): Promise<Result[]> {
  // Only tools that only read may run: every write tool is switched off for this part.
  const readOnly = new Set(set.prompts.filter((p) => p.read_only).flatMap((p) => [p.tool, ...(p.also_ok ?? [])]));
  const configs = Object.fromEntries(tools.map((t) => [t.name, { enabled: readOnly.has(t.name) }]));
  const results: Result[] = [];
  for (const p of set.prompts.filter((x) => x.read_only)) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["mcp-client-2025-11-20"],
      system,
      mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: token }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs }],
      output_config: { effort: "low" },
      messages: [{ role: "user", content: p.prompt }],
    });
    const call = response.content.find((b): b is Anthropic.Beta.BetaMCPToolUseBlock => b.type === "mcp_tool_use");
    const failed = response.content.some((b) => b.type === "mcp_tool_result" && b.is_error === true);
    results.push(grade(p, "connector", call?.name ?? "", call?.input, failed ? "the tool returned an error" : ""));
    console.log(`${p.id} ${results.at(-1)!.pass ? "pass" : "FAIL"}  ${p.tool} -> ${call?.name ?? "(no tool)"} (ran)`);
  }
  return results;
}

function table(results: Result[]): string {
  const rows = results.map((r) => `| ${r.id} | ${r.expected} | ${r.got} | ${r.argsOk ? "yes" : "no"} | ${r.pass ? "pass" : "FAIL"} | ${r.note} |`);
  const passed = results.filter((r) => r.pass).length;
  return [`${passed} of ${results.length} passed.`, "", "| Prompt | Expected tool | Chosen tool | Arguments right | Result | Note |", "| --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}

const only = process.argv.includes("--choice") ? "choice" : process.argv.includes("--connector") ? "connector" : "both";
const tools = await serverTools();
const parts: string[] = [`# Eval results from the Claude API\n\nModel \`${MODEL}\`, server ${mcpUrl}, ${tools.length} tools, run ${new Date().toISOString()}.`];
const all: Result[] = [];
if (only !== "connector") {
  const results = await choice(tools);
  all.push(...results);
  parts.push(`## Part 1: which tool the model chooses (nothing runs)\n\n${table(results)}`);
}
if (only !== "choice") {
  const results = await connector(tools);
  all.push(...results);
  parts.push(`## Part 2: read-only prompts through the MCP connector (the tools run)\n\n${table(results)}`);
}
const resultsFile = setFile === "evals/prompts.json" ? "evals/results-api.md" : setFile.replace(".json", "-results-api.md");
writeFileSync(resultsFile, parts.join("\n\n") + "\n");
console.log(`Wrote ${resultsFile}`);

// Step 18: the release gate. CI runs this against staging before the production approval, and a pass
// rate below the bar (EVAL_MIN_PASS_RATE, 0.9 unless set) stops the release.
const bar = Number(process.env.EVAL_MIN_PASS_RATE ?? "0.9");
const rate = all.length ? all.filter((r) => r.pass).length / all.length : 0;
console.log(`Pass rate ${(rate * 100).toFixed(0)}% (the bar is ${(bar * 100).toFixed(0)}%).`);
if (rate < bar) {
  console.error("Below the bar: do not release this version to production.");
  process.exit(1);
}
