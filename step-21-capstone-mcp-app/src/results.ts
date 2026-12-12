/**
 * The two kinds of error result every tool returns, and the error type for mistakes a person can fix.
 */
import type { TenantContext } from "./tenant";

/** A mistake the user can fix (an unknown SKU, too few in stock...). Its message is written to be shown. */
export class UserFacingError extends Error {}

/** A recoverable error: the model reads the text and can try something else. */
export function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Turns a failure into advice the model can act on.
 *
 * The log line holds only the tool, the company, the Postgres error code and the time (book lesson
 * 19.10): never the error message, which can quote a row, and never SQL or the connection string.
 * The model gets a general message, never Postgres's own words.
 */
export function databaseError(tool: string, tenant: TenantContext, error: unknown) {
  if (error instanceof UserFacingError) return errorResult(error.message);
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    JSON.stringify({ event: "database_error", tool, requestId: tenant.requestId, orgId: tenant.orgId, code: typeof code === "string" ? code : "unknown" }),
  );
  // 42P01 is Postgres's code for "this table does not exist".
  if (code === "42P01") {
    return errorResult("The inventory tables are missing. The server owner needs to run the migrations (npm run db:migrate). Do not retry until then.");
  }
  return errorResult("The inventory database could not be reached just now. Nothing was changed. Wait a moment and try again.");
}
