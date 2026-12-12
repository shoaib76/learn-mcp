/**
 * Bulk imports (step 12): the parts that the tools and the queue consumer share.
 *
 *   bulk_import_orders          the queue               queue-consumer.ts
 *   (import-tools.ts)   --->   one message    --->   importRows() below saves
 *   readFile, startImport      per 50 rows           the orders in Neon
 *
 * One row of the file is one order, with one product.
 */
import { z } from "zod";
import { parseCsv } from "./csv";
import type { Query } from "./db";
import { checkOrderDate } from "./order-output";
import { checkThreshold } from "./events";
import { lockOrders, nextOrderNumber, orderNumber, UserFacingError } from "./orders";
import type { TenantEnvelope } from "./tenant";

export const MAX_ROWS = 500;
/** In bytes. A queue message may be 128 KB, and even one message with the whole file must fit. */
export const MAX_FILE = 50_000;
export const ROWS_PER_MESSAGE = 50;

const REQUIRED = ["customer", "order_date", "product", "quantity"] as const;
const COLUMNS = [...REQUIRED, "unit_price"] as const;
type Column = (typeof COLUMNS)[number];

// ---------------------------------------------------------------------------
// The message on the queue
// ---------------------------------------------------------------------------

/** What one queue message holds. The consumer checks it again, because a message is input too. */
export const importMessage = z.object({
  /** Who the work is for: the step 7 tenant envelope. */
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }) satisfies z.ZodType<TenantEnvelope>,
  importId: z.uuid(),
  columns: z.array(z.enum(COLUMNS)),
  rows: z
    .array(z.object({ line: z.number().int().min(2), cells: z.array(z.string()) }))
    .min(1)
    .max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof importMessage>;

// ---------------------------------------------------------------------------
// Reading the file (in the tool, before anything is saved)
// ---------------------------------------------------------------------------

export type ImportFile = Pick<ImportMessage, "columns" | "rows"> & { hash: string };

/** Checks the file as a whole. Single rows are checked later, by the consumer. */
export async function readFile(csv: string): Promise<ImportFile> {
  const bytes = new TextEncoder().encode(csv);
  if (bytes.length > MAX_FILE) throw new UserFacingError(`The file is too big: at most ${MAX_FILE / 1000} KB. Split it into smaller files.`);
  // Tabs and line ends are fine. Other control characters mean this is not a plain text file.
  if (/[^\P{Cc}\t\n\r]/u.test(csv)) throw new UserFacingError("The file has characters that do not belong in a CSV text file.");
  const all = parseCsv(csv);
  if (!all) throw new UserFacingError('A quote (") is opened and never closed. Fix it and send the file again.');
  const [header, ...rows] = all;
  if (!header || header.line !== 1) throw new UserFacingError(`The first line must be the header: ${COLUMNS.join(",")}`);

  const columns = header.cells.map((name) => name.toLowerCase().replace(/\s+/g, "_"));
  const unknown = columns.filter((name) => !COLUMNS.includes(name as Column));
  const missing = REQUIRED.filter((name) => !columns.includes(name));
  if (unknown.length > 0 || missing.length > 0 || new Set(columns).size < columns.length) {
    throw new UserFacingError(
      `The first line must name the columns, each once, with commas between them: ${REQUIRED.join(",")} and, if you like, unit_price.` +
        (missing.length > 0 ? ` Missing: ${missing.join(", ")}.` : "") +
        (unknown.length > 0 ? ` Not known: ${unknown.slice(0, 10).map(short).join(", ")}.` : ""),
    );
  }
  if (rows.length === 0) throw new UserFacingError("The file has a header but no rows.");
  if (rows.length > MAX_ROWS) throw new UserFacingError(`The file has ${rows.length} rows, and at most ${MAX_ROWS} fit in one import. Split it into smaller files.`);

  // The file's fingerprint. The same file always gives the same one, so a file that is sent again is recognized.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([columns, rows])));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { columns: columns as Column[], rows, hash };
}

/** Cuts the file into messages of 50 rows, each with the tenant envelope. */
export function toMessages(tenant: TenantEnvelope, importId: string, file: ImportFile): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < file.rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ tenant, importId, columns: file.columns, rows: file.rows.slice(i, i + ROWS_PER_MESSAGE) });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Starting and stopping an import
// ---------------------------------------------------------------------------

/**
 * On the free plan the queue forgets a message after 24 hours. An import that has not moved
 * for longer than that will never move again.
 */
const STALLED = "(i.status = 'running' AND i.updated_at < now() - interval '25 hours')";
const STALLED_REASON = "The import stopped before every row was done.";

export type Started = { importId: string; state: "new" | "already_running" | "already_saved" };

/**
 * Records a new import, unless this same file is being imported now, or every row of it was saved before.
 * A file that was only partly saved may come again: importRows saves what is missing, and nothing twice.
 */
export async function startImport(query: Query, tenant: TenantEnvelope, file: ImportFile): Promise<Started> {
  // Two calls with the same file at the same moment: the second waits here, then finds the first.
  await query("SELECT pg_advisory_xact_lock(hashtext('import:' || $1))", [tenant.orgId]);
  await query(`UPDATE imports i SET status = 'failed', reason = $2 WHERE i.org_id = $1 AND ${STALLED}`, [tenant.orgId, STALLED_REASON]);
  const [before] = await query(
    `SELECT i.import_id::text AS import_id, i.status FROM imports i
      WHERE i.org_id = $1 AND i.file_hash = $2
        AND (i.status = 'running'
             OR i.rows_total = (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.order_no IS NOT NULL))
      ORDER BY i.created_at DESC LIMIT 1`,
    [tenant.orgId, file.hash],
  );
  if (before) return { importId: String(before.import_id), state: before.status === "running" ? "already_running" : "already_saved" };
  const importId = crypto.randomUUID();
  await query("INSERT INTO imports (org_id, import_id, user_id, file_hash, rows_total) VALUES ($1, $2::uuid, $3, $4, $5)", [
    tenant.orgId,
    importId,
    tenant.userId,
    file.hash,
    file.rows.length,
  ]);
  return { importId, state: "new" };
}

/** Stops a running import. Its rows that still wait in the queue will not be saved. */
export async function stopImport(query: Query, tenant: TenantEnvelope, importId: string, status: "refused" | "failed", reason: string): Promise<void> {
  await query(
    `UPDATE imports SET status = $4, reason = $5, updated_at = now()
      WHERE org_id = $1 AND import_id = $2::uuid AND user_id = $3 AND status = 'running'`,
    [tenant.orgId, importId, tenant.userId, status, reason],
  );
}

// ---------------------------------------------------------------------------
// Saving the rows (in the queue consumer)
// ---------------------------------------------------------------------------

type Result = { row_no: number; order_no?: string; problem?: string };
type GoodRow = { line: number; customer: string; date: string; product: string; quantity: number; price?: string };

/**
 * Saves one message's rows as orders. It runs inside one transaction (forTenant), so either the
 * whole message is saved or none of it, and a retry starts clean.
 */
export async function importRows(query: Query, message: ImportMessage): Promise<void> {
  const { rows: waiting, fileHash } = await openRows(query, message);
  if (waiting.length === 0) return;
  const { orgId } = message.tenant;

  // Each row has a key made from the file and the line, and no two orders may have the same key.
  // So when the same file comes again, the rows that were saved the first time are found here.
  const keyOf = (line: number) => `import:${fileHash}:${line}`;
  const found = await query("SELECT request_key, order_no FROM orders WHERE org_id = $1 AND request_key = ANY ($2::text[])", [orgId, waiting.map((row) => keyOf(row.line))]);
  const savedBefore = new Map(found.map((order) => [String(order.request_key), String(order.order_no)]));
  const results: Result[] = [];
  const rows = waiting.filter((row) => {
    const order_no = savedBefore.get(keyOf(row.line));
    if (order_no) results.push({ row_no: row.line, order_no });
    return !order_no;
  });

  const good: GoodRow[] = [];
  for (const row of rows) {
    const read = readRow(message.columns, row.cells);
    if ("problem" in read) results.push({ row_no: row.line, problem: read.problem });
    else good.push({ line: row.line, ...read });
  }

  // All the names at once: two queries, however many rows there are. The database makes the names
  // lower case on both sides, so both sides are always lower-cased the same way.
  const names = (column: "customer" | "product") => JSON.stringify(good.map((row) => ({ line: row.line, name: row[column] })));
  const customers = await query(
    `SELECT x.line, c.customer_id::text AS id
       FROM jsonb_to_recordset($2::text::jsonb) AS x(line int, name text)
       JOIN customers c ON c.org_id = $1 AND (lower(c.name) = lower(x.name) OR lower(c.email) = lower(x.name))`,
    [orgId, names("customer")],
  );
  const products = await query(
    `SELECT x.line, p.product_id::text AS id, p.list_price::text AS list_price
       FROM jsonb_to_recordset($2::text::jsonb) AS x(line int, name text)
       JOIN products p ON p.org_id = $1 AND lower(p.name) = lower(x.name)`,
    [orgId, names("product")],
  );

  const orders: Record<string, unknown>[] = [];
  let next: number | undefined;
  for (const row of good) {
    const who = customers.filter((c) => Number(c.line) === row.line);
    const what = products.filter((p) => Number(p.line) === row.line);
    // The same words whether a name is missing or another company's.
    let problem: string | undefined;
    if (who.length === 0) problem = `No customer called ${short(row.customer)}`;
    else if (who.length > 1) problem = `More than one customer is called ${short(row.customer)}. Use the email`;
    else if (what.length === 0) problem = `No product called ${short(row.product)}`;
    else if (what.length > 1) problem = `More than one product is called ${short(row.product)}`;
    if (problem) {
      results.push({ row_no: row.line, problem });
      continue;
    }
    if (next === undefined) {
      await lockOrders(query, orgId);
      next = await nextOrderNumber(query, orgId);
    }
    const order_no = orderNumber(next++);
    results.push({ row_no: row.line, order_no });
    orders.push({
      line: row.line,
      order_no,
      customer_id: who[0]!.id,
      order_date: row.date,
      request_key: keyOf(row.line),
      product_id: what[0]!.id,
      quantity: row.quantity,
      // The price the customer paid, when the file says. Otherwise today's list price.
      unit_price: row.price ?? what[0]!.list_price,
    });
  }

  if (orders.length > 0) {
    // One statement for all the orders, and one for all their lines.
    await query(
      `INSERT INTO orders (org_id, order_no, customer_id, order_date, request_key)
       SELECT $1, x.order_no, x.customer_id, x.order_date, x.request_key
         FROM jsonb_to_recordset($2::text::jsonb) AS x(line int, order_no text, customer_id bigint, order_date date, request_key text)
        ORDER BY x.line`,
      [orgId, JSON.stringify(orders)],
    );
    await query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, o.order_id, 1, x.product_id, x.quantity, x.unit_price
         FROM jsonb_to_recordset($2::text::jsonb) AS x(order_no text, product_id bigint, quantity int, unit_price numeric)
         JOIN orders o ON o.org_id = $1 AND o.order_no = x.order_no`,
      [orgId, JSON.stringify(orders)],
    );
    // Step 15: an import makes no order.created events (a file of 2,000 orders would be 2,000
    // alerts), but it can take a month over the sales threshold, and that is worth one event.
    const added = new Map<string, number>();
    for (const o of orders) {
      const month = String(o.order_date).slice(0, 7);
      added.set(month, (added.get(month) ?? 0) + Number(o.quantity) * Number(o.unit_price));
    }
    for (const [month, amount] of added) await checkThreshold(query, orgId, message.tenant.userId, month, amount);
  }
  await saveResults(query, message, results);
}

/** For the dead-letter queue: these rows kept failing, so they are marked failed. */
export async function failRows(query: Query, message: ImportMessage, problem: string): Promise<void> {
  const { rows } = await openRows(query, message);
  if (rows.length > 0) await saveResults(query, message, rows.map((row) => ({ row_no: row.line, problem })));
}

/**
 * The message's rows that still have to be done. None, when the import is not this company's
 * and user's, or has stopped, or when this message was done before.
 */
async function openRows(query: Query, { tenant, importId, rows }: ImportMessage): Promise<{ rows: ImportMessage["rows"]; fileHash: string }> {
  // FOR UPDATE locks this import until the end of the transaction, so two messages of the
  // same import take turns. The last one then always sees that it is the last.
  const [found] = await query("SELECT status, file_hash FROM imports WHERE org_id = $1 AND import_id = $2::uuid AND user_id = $3 FOR UPDATE", [tenant.orgId, importId, tenant.userId]);
  if (found?.status !== "running") return { rows: [], fileHash: "" };
  const done = await query("SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid", [tenant.orgId, importId]);
  const before = new Set(done.map((row) => Number(row.row_no)));
  return { rows: rows.filter((row) => !before.has(row.line)), fileHash: String(found.file_hash) };
}

async function saveResults(query: Query, { tenant, importId }: ImportMessage, results: Result[]): Promise<void> {
  await query(
    `INSERT INTO import_rows (org_id, import_id, row_no, order_no, problem)
     SELECT $1, $2::uuid, x.row_no, x.order_no, x.problem
       FROM jsonb_to_recordset($3::text::jsonb) AS x(row_no int, order_no text, problem text)`,
    [tenant.orgId, importId, JSON.stringify(results)],
  );
  await query(
    `UPDATE imports i
        SET updated_at = now(),
            status = CASE WHEN (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = $2::uuid) >= i.rows_total THEN 'finished' ELSE i.status END
      WHERE i.org_id = $1 AND i.import_id = $2::uuid`,
    [tenant.orgId, importId],
  );
}

/** Checks one row's cells: the values, or what is wrong with them. */
function readRow(columns: Column[], cells: string[]): Omit<GoodRow, "line"> | { problem: string } {
  if (cells.length !== columns.length) return { problem: `The row has ${cells.length} cell(s), and the header has ${columns.length}` };
  const cell = (name: Column) => cells[columns.indexOf(name)] ?? "";
  const customer = cell("customer");
  const product = cell("product");
  if (!customer) return { problem: "The customer is missing" };
  if (!product) return { problem: "The product is missing" };
  const date = cell("order_date");
  if (!z.iso.date().safeParse(date).success) return { problem: `The date ${short(date)} is not a real date written as YYYY-MM-DD` };
  const checked = checkOrderDate(date);
  if ("problem" in checked) return { problem: checked.problem };
  const quantity = cell("quantity");
  if (!/^\d{1,5}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > 10_000) return { problem: `The quantity ${short(quantity)} is not a whole number from 1 to 10,000` };
  // An empty unit_price cell means "today's list price", the same as no such column.
  const price = columns.includes("unit_price") ? cell("unit_price") : "";
  if (price && !/^\d{1,7}(\.\d{1,2})?$/.test(price)) return { problem: `The price ${short(price)} is not a plain number like 13.75` };
  return { customer, date, product, quantity: Number(quantity), ...(price ? { price } : {}) };
}

/** A value from the file, in quotes and cut short, for a message. */
function short(value: string): string {
  const letters = Array.from(value.replace(/\s+/g, " "));
  return JSON.stringify(letters.length > 60 ? `${letters.slice(0, 60).join("")}...` : letters.join(""));
}

// ---------------------------------------------------------------------------
// The status
// ---------------------------------------------------------------------------

const MAX_PROBLEMS = 10;

export type ImportStatus = {
  import_id: string;
  status: "running" | "finished" | "refused" | "failed";
  finished: boolean;
  rows_total: number;
  rows_done: number;
  rows_failed: number;
  /** Not done yet, or never done when the import was stopped. */
  rows_left: number;
  reason?: string;
  /** What went wrong. The same problem in many rows is one entry. */
  problems: { problem: string; count: number; rows: number[] }[];
  /** How many more kinds of problem there are than shown. */
  more_problems: number;
};

/** One of the USER's own imports: the one asked for, or their newest. */
export async function readStatus(query: Query, tenant: TenantEnvelope, importId?: string): Promise<ImportStatus | undefined> {
  const [found] = await query(
    `SELECT i.import_id::text AS import_id, i.status, i.reason, i.rows_total, ${STALLED} AS stalled,
            (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.order_no IS NOT NULL)::int AS done,
            (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.problem IS NOT NULL)::int AS failed
       FROM imports i
      WHERE i.org_id = $1 AND i.user_id = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
      ORDER BY i.created_at DESC LIMIT 1`,
    [tenant.orgId, tenant.userId, importId ?? null],
  );
  if (!found) return undefined;
  const groups = await query(
    `SELECT problem, count(*)::int AS count, string_agg(row_no::text, ',' ORDER BY row_no) AS rows
       FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid AND problem IS NOT NULL
      GROUP BY problem ORDER BY count(*) DESC, min(row_no)`,
    [tenant.orgId, found.import_id],
  );
  const status = found.stalled ? "failed" : (found.status as ImportStatus["status"]);
  const reason = found.stalled ? STALLED_REASON : found.reason;
  const [total, done, failed] = [Number(found.rows_total), Number(found.done), Number(found.failed)];
  return {
    import_id: String(found.import_id),
    status,
    finished: status !== "running",
    rows_total: total,
    rows_done: done,
    rows_failed: failed,
    rows_left: total - done - failed,
    ...(reason ? { reason: String(reason) } : {}),
    problems: groups.slice(0, MAX_PROBLEMS).map((g) => ({ problem: String(g.problem), count: Number(g.count), rows: String(g.rows).split(",").slice(0, 10).map(Number) })),
    more_problems: Math.max(0, groups.length - MAX_PROBLEMS),
  };
}
