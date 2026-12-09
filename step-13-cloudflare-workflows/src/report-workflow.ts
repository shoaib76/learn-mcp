/**
 * The generate_sales_report Workflow (step 13): one long job, as a list of saved steps.
 *
 *   begin -> read orders 1, 2, 3... -> compute totals -> save report
 *         -> wait for approval (up to 7 days) -> publish
 *
 * Cloudflare saves what each step.do returns. If the Worker crashes or is deployed again, run()
 * starts from the top, but a step that is done hands back its saved result instead of running.
 * So the code BETWEEN the steps must do nothing but put results together. A step that fails is
 * tried again, so each step must be safe to run twice (idempotent):
 *
 *   read orders     only reads, up to a fixed order, so a second time does no harm
 *   compute totals  only adds up what it was given
 *   the writes      each says which status it starts from, so a second time changes nothing
 *
 * While it waits for approval the run sleeps, saved by Cloudflare, and uses no CPU.
 *
 * The report may be published long after it was asked for. So the steps first check, in D1, that
 * the person who asked is STILL in the company, and publishing also checks who approved.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { endReport, makeReport, newestOrder, publishReport, readPage, saveReport, setStep, type Page, type ReportParams, type Sums } from "./reports";
import { recheckEnvelope, serviceTenant, type TenantContext } from "./tenant";
import { databaseFor } from "./tenant-router";

/** The event that approve_report sends, and what is in it. */
export const APPROVAL_EVENT = "report-approval";
export type Approval = { userId: string; requestId: string };

/** A failed step is tried 4 more times, after 10, 20, 40 and 80 seconds. */
const RETRY = { retries: { limit: 4, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
const APPROVAL_TIME = "7 days";
/** The free plan allows 1,024 steps in a run. This many pages is 200,000 orders. */
const MAX_PAGES = 1000;

/** Someone lost the right to do this. Thrown between the steps, never inside one. */
class Refused extends Error {}

const NOT_A_MEMBER = "The report was stopped, because the person who started it is no longer a member of this company.";
const NOT_AN_ADMIN = "The report was not published, because the person who approved it is no longer an admin of this company.";

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: string }> {
    const { tenant, year } = event.payload;
    const reportId = event.instanceId;

    /** A step that runs as the person who started the report, if they are still in the company. */
    const doAsStarter = async <T>(name: string, work: (starter: TenantContext) => Promise<T>): Promise<T> => {
      // The result goes through JSON, so that one type fits every step.
      const saved = await step.do(name, RETRY, async () => {
        const check = await recheckEnvelope(this.env.DB, tenant);
        // Returned, not thrown: trying again would give the same answer.
        return JSON.stringify(check.ok ? { value: await work(check.tenant) } : { refused: NOT_A_MEMBER });
      });
      const result = JSON.parse(saved) as { value: T } | { refused: string };
      if ("refused" in result) throw new Refused(result.refused);
      return result.value;
    };

    /** Ends the report. The person may have no rights left, so the server itself writes this down. */
    const end = async (status: "refused" | "expired" | "failed", reason: string) => {
      await step.do(`end as ${status}`, RETRY, async () => {
        const service = await serviceTenant(this.env.DB, tenant, "sales-reports");
        await databaseFor(service).run((query) => endReport(query, tenant, reportId, status, reason));
        console.log(JSON.stringify({ event: "sales_report_ended", status, requestId: tenant.requestId, orgId: tenant.orgId, reportId }));
      });
      return { status };
    };

    try {
      const upTo = await doAsStarter("begin", (starter) =>
        databaseFor(starter).run(async (query) => {
          // No such report for this company and person: do not go on, and do not try again.
          if (!(await setStep(query, tenant, reportId, "Reading the orders"))) throw new NonRetryableError("There is no running report with this id");
          return newestOrder(query, tenant.orgId);
        }),
      );

      const pages: Sums[] = [];
      let after: string | null = "0";
      while (after !== null) {
        if (pages.length === MAX_PAGES) throw new Error("Too many orders for one report");
        const from: string = after;
        const number = pages.length + 1;
        const page: Page = await doAsStarter(`read orders ${number}`, (starter) =>
          databaseFor(starter).run(async (query) => {
            await setStep(query, tenant, reportId, `Reading the orders (page ${number})`);
            return readPage(query, tenant.orgId, year, from, upTo);
          }),
        );
        pages.push(page.sums);
        after = page.next;
      }

      const report = await step.do("compute totals", RETRY, async () => makeReport(year, pages));

      await doAsStarter("save report", async (starter) => {
        await databaseFor(starter).run((query) => saveReport(query, tenant, reportId, report));
        return true;
      });

      let approval: Approval;
      try {
        approval = (await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIME })).payload;
      } catch {
        return await end("expired", "Nobody approved the report within 7 days. Start a new one.");
      }

      const published = await doAsStarter("publish", async () => {
        // NOW, not when they said yes: is the approver still an admin of THIS company?
        const approver = await recheckEnvelope(this.env.DB, { orgId: tenant.orgId, userId: approval.userId, requestId: approval.requestId });
        if (!approver.ok || approver.tenant.role !== "admin") return false;
        await databaseFor(approver.tenant).run((query) => publishReport(query, tenant.orgId, reportId, approver.tenant.userId));
        return true;
      });
      if (!published) throw new Refused(NOT_AN_ADMIN);
      return { status: "published" };
    } catch (error) {
      if (error instanceof Refused) return end("refused", error.message);
      // Write it down for the user, then fail, so the Cloudflare dashboard shows the run as errored.
      await end("failed", "The server tried several times and could not finish the report. Start a new one.");
      throw error;
    }
  }
}
