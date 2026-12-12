/**
 * MCP Tasks (step 14): the standard way to follow a long job.
 * The rules: https://modelcontextprotocol.io/extensions/tasks/overview
 *
 *   app                                     server
 *   tools/call generate_sales_report   ->   starts the Workflow run
 *                                      <-   a task: { taskId, status: "working" }
 *   tasks/get { taskId }               ->   "working", "input_required" or "completed" with the report
 *   tasks/update { taskId, answers }   ->   hands the user's answer to the run
 *   tasks/cancel { taskId }            ->   terminates the run
 *
 * The task id IS the Workflow run's id and the report's id, so any copy of this Worker can answer.
 * Only the person who started a task, signed in to the same company, can reach it. Anyone else gets
 * the same "not found" as for an id that does not exist.
 *
 * An app says in EVERY request whether it knows Tasks. If it does not, generate_sales_report gives a
 * plain answer instead, and the tools in report-tools.ts do the rest.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type ClientCapabilities,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { chargeForReport, refundReport } from "./billing-tools";
import { confirmationInput } from "./confirm";
import { TYPED_TEXT_NOTE } from "./guard";
import { currentReport, periodName, reportResult, startRun, stopRun, type Caller } from "./report-runs";
import { ANSWER_EVENT, type Answer } from "./report-workflow";
import { monthsOf, type FoundReport } from "./reports";
import { errorResult } from "./results";
import { writeLimit } from "./write-limit";

const TASKS = "io.modelcontextprotocol/tasks";
/** A report of more months than this asks the user first. */
const MAX_MONTHS_UNASKED = 12;
const MAX_MONTHS = 60;

/** The question's name, and its two answers. */
const QUESTION = "confirm_period";
const YES = "Yes, make the report";
const NO = "No, stop";

export function registerTasks(server: McpServer, caller: Caller): void {
  const { tenant } = caller;

  // ---- generate_sales_report ----
  const month = (what: string) => z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/, "Use YYYY-MM").describe(what);
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        `Makes a full sales report for a period of 1 to ${MAX_MONTHS} months, in the background: totals, every month, the best products and customers. ` +
        "Use it when the user asks for a report on a year or on any other period. For a quick total or a chart, use get_sales_summary. " +
        `A report of more than ${MAX_MONTHS_UNASKED} months first asks the user to confirm. ` +
        "The finished report is the result. It is published to the whole company only after an admin approves it (approve_report).",
      inputSchema: z.object({ from: month("The first month, for example 2026-01"), to: month("The last month, included, for example 2026-12"), confirmation: confirmationInput }),
      // No outputSchema: the first answer is a task, and the report comes later, from tasks/get.
      // No screen either: Claude does not make a task of a tool that has one. get_report_status has the screen.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ confirmation, ...period }, ctx): Promise<CallToolResult> => {
      const limited = await writeLimit("generate_sales_report", tenant);
      if (limited) return limited;
      if (period.from > period.to) return errorResult(`The first month (${period.from}) is after the last one (${period.to}). Swap them and try again.`);
      const months = monthsOf(period).length;
      if (months > MAX_MONTHS) return errorResult(`That is ${months} months, and a report covers at most ${MAX_MONTHS}. Ask the user for a shorter period.`);

      const tasks = knowsTasks(ctx);
      const confirm = months > MAX_MONTHS_UNASKED;
      if (confirm && !(tasks && canAsk(ctx))) {
        return errorResult(
          `A report of more than ${MAX_MONTHS_UNASKED} months must be confirmed by the user, and this app cannot show that question here. Make one report for each year instead.`,
        );
      }
      // Step 20: the plan must include reports, and a report uses part of the month's calls (asked first when it is a lot).
      const charge = await chargeForReport(server, ctx, "generate_sales_report", caller, period, { ...period }, confirmation);
      if (charge) return charge as CallToolResult;
      const run = await startRun("generate_sales_report", caller, period, confirm);
      // Step 20: nothing new started, so the calls counted for it are given back.
      if (run.problem || !run.isNew) await refundReport(caller.tenant, period);
      if (run.problem) return run.problem;

      if (!tasks) {
        const text = `Report ${run.reportId} for ${periodName(period)} has started. Tell the user, and check with get_report_status in about 10 seconds.`;
        return { content: [{ type: "text", text }], structuredContent: { report_id: run.reportId, ...period } };
      }
      // The report is in Neon by now, so a tasks/get that comes straight after this finds it.
      const found = await currentReport(caller, run.reportId).catch(() => undefined);
      if (!found) return errorResult(`Report ${run.reportId} has started. Check it with get_report_status.`);
      // The SDK has no type for a task as a tool's result yet.
      return { resultType: "task", ...taskOf(found) } as unknown as CallToolResult;
    },
  );

  // ---- the three task methods ----
  server.server.registerCapabilities({ extensions: { [TASKS]: {} } });
  const params = z.object({ taskId: z.string().max(200) });

  /** Our own words for the app, and only a code in the log. */
  const orInternalError = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      console.error(JSON.stringify({ event: "task_error", what, requestId: tenant.requestId, orgId: tenant.orgId, code: typeof code === "string" ? code : "unknown" }));
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be reached just now. Try again in a moment.");
    }
  };

  /** The caller's own task, or an error. */
  const myTask = async (taskId: string, ctx: ServerContext): Promise<FoundReport> => {
    if (!knowsTasks(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS]: {} } } });
    // One error for "does not exist", "another company's" and "a colleague's", so an id tells nothing.
    const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
    if (!z.uuid().safeParse(taskId).success) throw notFound();
    const found = await orInternalError("read", () => currentReport(caller, taskId));
    if (!found?.isMine) throw notFound();
    return found;
  };

  server.server.setRequestHandler("tasks/get", { params }, async ({ taskId }, ctx) => taskDetails(await myTask(taskId, ctx)));

  server.server.setRequestHandler("tasks/update", { params }, async ({ taskId }, ctx) => {
    const { row } = await myTask(taskId, ctx);
    const yes = readAnswer(ctx.mcpReq.inputResponses?.[QUESTION]);
    // An answer to something we did not ask, or no longer ask, is ignored: the rules say so.
    if (row.status === "confirming" && yes !== undefined) {
      // index.ts has just checked that this person is a member. The run checks it once more.
      const payload: Answer = { orgId: tenant.orgId, userId: tenant.userId, yes };
      await orInternalError("update", async () => (await env.SALES_REPORTS.get(taskId)).sendEvent({ type: ANSWER_EVENT, payload }));
    }
    return {};
  });

  server.server.setRequestHandler("tasks/cancel", { params }, async ({ taskId }, ctx) => {
    await myTask(taskId, ctx);
    await orInternalError("cancel", () => stopRun(caller, taskId));
    return {};
  });
}

// ---------------------------------------------------------------------------
// What the app can do
// ---------------------------------------------------------------------------

// The SDK leaves this part of its type empty, so we say what it holds.
const abilities = (ctx: ServerContext) => (ctx.mcpReq.envelope as Record<string, ClientCapabilities | undefined> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];

const knowsTasks = (ctx: ServerContext): boolean => abilities(ctx)?.extensions?.[TASKS] !== undefined;

/** Whether the app can show the user a form. An empty `elicitation: {}` means that it can. */
function canAsk(ctx: ServerContext): boolean {
  const elicitation = abilities(ctx)?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

// ---------------------------------------------------------------------------
// A report, as a task
// ---------------------------------------------------------------------------

type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** Once there is a report, the task is done. Waiting for an admin's approval is not part of it. */
function taskStatus({ row }: FoundReport): TaskStatus {
  if (row.report) return "completed";
  if (row.status === "confirming") return "input_required";
  if (row.status === "running") return "working";
  return row.status === "failed" ? "failed" : "cancelled";
}

function taskMessage({ row }: FoundReport, status: TaskStatus): string {
  if (status === "working") return `${row.step}: ${row.orders_read} of ${row.orders_expected} orders`;
  if (status === "completed") return "The report is ready";
  return row.reason ?? row.step;
}

function taskOf(found: FoundReport) {
  const status = taskStatus(found);
  return {
    taskId: found.row.report_id,
    status,
    statusMessage: taskMessage(found, status),
    createdAt: found.createdAt,
    lastUpdatedAt: found.updatedAt,
    ttlMs: null, // no end: reports stay in Neon
    pollIntervalMs: 2000,
  };
}

/** The answer to tasks/get. */
function taskDetails(found: FoundReport) {
  const task = taskOf(found);
  if (task.status === "completed") {
    // The same answer get_report_status gives, with the same reminder that names in it are data (guard.ts).
    const result = reportResult(found.row);
    return { ...task, result: { ...result, content: [...result.content, { type: "text" as const, text: TYPED_TEXT_NOTE }] } };
  }
  if (task.status === "failed") return { ...task, error: { code: ProtocolErrorCode.InternalError, message: task.statusMessage } };
  if (task.status === "input_required") return { ...task, inputRequests: { [QUESTION]: question(found) } };
  return task;
}

function question({ row }: FoundReport) {
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This is a big report: ${monthsOf(row).length} months (${periodName(row)}) and ${row.orders_expected} orders. Should Stockroom make it?`,
      requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Your answer", enum: [YES, NO] } }, required: ["answer"] },
    },
  };
}

/** True for yes, false for no, and undefined for something that is not an answer. */
function readAnswer(response: unknown): boolean | undefined {
  const parsed = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.record(z.string(), z.unknown()).nullish() }).safeParse(response);
  if (!parsed.success) return undefined;
  return parsed.data.action === "accept" && parsed.data.content?.answer === YES;
}
