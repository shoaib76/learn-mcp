/**
 * The rate limit (step 11): at most 20 write-tool calls per person per minute.
 * Every tool that changes something calls this FIRST:
 *
 *   const limited = await writeLimit("create_order", tenant);
 *   if (limited) return limited;
 *
 * test/user-state.test.ts checks that every tool that is not read-only does.
 */
import { errorResult } from "./results";
import type { TenantContext } from "./tenant";
import { userStateOf, WRITE_LIMIT, type WriteTurn } from "./user-state";

/** An error result when the person has to wait, or undefined when they may go on. */
export async function writeLimit(tool: string, tenant: TenantContext) {
  let turn: WriteTurn;
  try {
    turn = await userStateOf(tenant).takeWrite();
  } catch {
    // If we cannot count, we do not write.
    console.error(JSON.stringify({ event: "write_limit_error", tool, requestId: tenant.requestId, orgId: tenant.orgId }));
    return errorResult("The server could not check the write limit just now. Nothing was changed. Wait a moment and try again.");
  }
  if (turn.allowed) return undefined;
  return errorResult(
    `Rate limit reached: at most ${WRITE_LIMIT} changes a minute for each person. Nothing was changed by this call. ` +
      `Tell the user, wait ${turn.retryAfterSeconds} second(s), then try again. Reading still works.`,
  );
}
