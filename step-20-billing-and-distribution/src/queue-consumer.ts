/**
 * The queue consumer (step 12). Cloudflare calls it with a few messages at a time.
 *
 * A queue delivers each message AT LEAST once, so any message may come twice. imports.ts
 * makes that safe. What this file decides is: try again, or not?
 *
 *   Try again   the database or D1 could not be reached. Next time it may work.
 *   Do not      a bad row, a person who lost their rights, a message we cannot read.
 *               Trying again gives the same answer, so we record it and move on.
 *
 * A message that failed 4 times (1 try + 3 retries) moves to the dead-letter queue. The
 * same Worker reads that queue too, and marks the rows failed, so the import still ends.
 */
import { handleEventMessage } from "./event-queue";
import { failRows, importMessage, importRows, stopImport, type ImportMessage } from "./imports";
import { planIncludes } from "./billing";
import { recheckEnvelope, serviceTenant } from "./tenant";
import { databaseFor } from "./tenant-router";

export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (batch.queue.endsWith("-events")) return handleEvents(batch);
  const isDeadLetter = batch.queue.endsWith("-dlq");
  // One after the other, to be gentle with the database.
  for (const message of batch.messages) {
    const parsed = importMessage.safeParse(message.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "import_message_unreadable", queue: batch.queue, messageId: message.id }));
      message.ack();
      continue;
    }
    const { tenant, importId, rows } = parsed.data;
    const about = { queue: batch.queue, requestId: tenant.requestId, orgId: tenant.orgId, importId, rows: rows.length, attempt: message.attempts };
    try {
      const result = isDeadLetter ? await giveUp(env, parsed.data) : await work(env, parsed.data);
      // Each message is acknowledged by itself, so one bad message never makes the others run again.
      message.ack();
      console.log(JSON.stringify({ event: "import_message", result, ...about }));
    } catch (error) {
      // Only the error's code goes in the log: its text could quote a customer's data.
      const code = (error as { code?: unknown } | null)?.code;
      console.error(JSON.stringify({ event: "import_message_error", code: typeof code === "string" ? code : "unknown", ...about }));
      message.retry(); // after the retryDelay in cloudflare.config.ts
    }
  }
}

async function work(env: Env, message: ImportMessage): Promise<string> {
  // NOW, not when the import began: is the person still in the company, and still an admin?
  const check = await recheckEnvelope(env.DB, message.tenant);
  if (!check.ok || check.tenant.role !== "admin") {
    const lost = check.ok ? "an admin" : "a member";
    // The person may do nothing here any more, so the server itself writes this down.
    const service = await serviceTenant(env.DB, message.tenant, "order-imports");
    await databaseFor(service).run((query) =>
      stopImport(query, message.tenant, message.importId, "refused", `The import was stopped, because the person who started it is no longer ${lost} of this company.`),
    );
    return "refused";
  }
  // Step 20: NOW, not when the import began: does the company's plan still include imports? A
  // plan cancelled while rows wait on the queue stops the rest of them here.
  const stillPaid = await databaseFor(check.tenant).run(async (query) => {
    if (!(await planIncludes(query, message.tenant.orgId, "imports"))) return false;
    await importRows(query, message);
    return true;
  });
  if (!stillPaid) {
    const service = await serviceTenant(env.DB, message.tenant, "order-imports");
    await databaseFor(service).run((query) =>
      stopImport(query, message.tenant, message.importId, "refused", "The import was stopped, because the company's plan no longer includes bulk imports."),
    );
    return "plan_ended";
  }
  // Step 15: the rows may have taken a month over the sales threshold. Send that event, if so.
  await env.EVENTS.send({ kind: "publish", tenant: message.tenant }).catch(() => undefined);
  return "done";
}

/** The dead-letter queue. No person is needed for this: it only writes down that the rows failed. */
async function giveUp(env: Env, message: ImportMessage): Promise<string> {
  const service = await serviceTenant(env.DB, message.tenant, "order-imports");
  await databaseFor(service).run((query) => failRows(query, message, "The server tried several times and could not save this row"));
  return "gave_up";
}

/**
 * Step 15: the events queue (event-queue.ts). A message that fails is tried again later, up to the
 * maxRetries in cloudflare.config.ts. After that it is dropped: the event itself is safe in Neon, and
 * the app can still read it with events/poll or list_recent_events.
 */
async function handleEvents(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const about = { queue: batch.queue, messageId: message.id, attempt: message.attempts };
    try {
      const result = await handleEventMessage(message.body);
      message.ack();
      console.log(JSON.stringify({ event: "event_message", result, ...about }));
    } catch (error) {
      console.error(JSON.stringify({ event: "event_message_error", reason: error instanceof Error ? error.constructor.name : "unknown", ...about }));
      message.retry();
    }
  }
}
