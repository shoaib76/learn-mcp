/**
 * Confirmations for destructive or irreversible tools (step 16).
 *
 * Before such a tool changes anything, the PERSON must confirm, by typing a word the tool names
 * (for example the email of the member to remove). The model cannot do this for them in an app that
 * shows forms: the form goes to the person, not to the model.
 *
 * Two ways, because not every app can show a form:
 *
 * 1. Elicitation (the app said it can show forms). The tool answers `input_required` with a form
 *    (an `elicitation/create` request) and a sealed `requestState`. The app shows the form, then
 *    calls the tool again with the person's answer and the same `requestState`.
 *
 * 2. Two calls (apps without forms, ChatGPT today). The first call changes nothing and gives back a
 *    summary and a sealed `confirmation_token`. The model shows the summary and asks the person to
 *    type the word; the second call must send back the token and what the person typed.
 *    This way depends on the model asking the person, so it is weaker than a form. It still stops
 *    a tool from running on the first, unconfirmed call, for example one an injected instruction
 *    talked the model into.
 *
 * Both are sealed with createRequestStateCodec from MCP SDK v2: an HMAC-SHA256 signature with
 * CONFIRM_KEY (a Wrangler secret), an expiry of 10 minutes, and a check in constant time.
 * The codec only binds what WE give it, so here is exactly what is bound:
 *   - bind():   the company and the user of THIS request. A confirmation made for anyone else, or
 *               for another company of the same person, fails the check.
 *   - payload:  the tool name, a SHA-256 hash of its arguments, and the word to type. A
 *               confirmation for another tool, or for changed arguments, is refused below.
 *   - expiry:   added by the codec (10 minutes).
 * The payload is signed, not encrypted: the client can read it, so it holds no secret and no
 * personal data (only a hash of the arguments). A form never asks for a password, a token or
 * payment details.
 */
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorResult } from "./results";
import type { TenantContext } from "./tenant";

export const CONFIRM_TTL_SECONDS = 10 * 60;

/** What a sealed confirmation holds. */
// Only the tool and a hash of its arguments: the word can be an email (remove_member), and the
// seal is signed, not encrypted. The word comes from the tool again on the second call.
type Sealed = { tool: string; args: string };

/** First answers of the two-call way ("not done yet"), so the audit log can call them "asked". */
const pending = new WeakSet<object>();
export const isPendingConfirmation = (result: unknown): boolean => typeof result === "object" && result !== null && pending.has(result);

/** The extra input every confirmed tool takes, for apps without forms. */
export const confirmationInput = z
  .object({
    token: z.string().max(2000).describe("The confirmation_token from the first call"),
    typed: z.string().max(200).describe("Exactly what the user typed to confirm"),
  })
  .optional()
  .describe(
    "Leave this out at first. If the tool asks for confirmation, show the user its summary, ask them to type the word it names, then call again with the token and what THEY typed. Never type it for them.",
  );

const answerSchema = z.object({ typed: z.string().max(200) });

/** Either "go ahead", or the result to return instead (a question, a summary or a refusal). */
export type Check = { ok: true } | { ok: false; result: Record<string, unknown> };

export type Confirmer = {
  codec: RequestStateCodec<Sealed>;
  /**
   * Call it after the tool's own checks (role, input, "does it exist?") and before it changes
   * anything. `args` are the tool's arguments WITHOUT `confirmation`.
   */
  confirm(ctx: ServerContext, tool: string, args: Record<string, unknown>, ask: { summary: string; word: string }, confirmation?: { token: string; typed: string }): Promise<Check>;
};

export function confirmer(tenant: Pick<TenantContext, "orgId" | "userId">, key: string): Confirmer {
  const codec = createRequestStateCodec<Sealed>({
    key,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    // The company and the person of THIS request. \0 cannot appear in either id.
    bind: () => `confirm\0${tenant.orgId}\0${tenant.userId}`,
  });

  const refuse = (why: string): Check => ({ ok: false, result: errorResult(`${why} Nothing was changed.`) });

  return {
    codec,
    async confirm(ctx, tool, args, ask, confirmation) {
      const hash = await argsHash(args);
      const matches = (sealed: Sealed) => sealed.tool === tool && sealed.args === hash;
      const typedRight = (typed: string | undefined) => typed !== undefined && plain(typed) === plain(ask.word);

      // ---- the app can show forms: elicitation ----
      if (canAsk(ctx)) {
        // Already checked by the SDK before we got here (ServerOptions.requestState.verify, below):
        // signature, expiry and bind. Missing means this is the first call.
        const sealed = ctx.mcpReq.requestState<Sealed>();
        if (sealed === undefined) {
          return {
            ok: false,
            result: inputRequired({
              inputRequests: {
                confirm: inputRequired.elicit({
                  message: `${ask.summary}\n\nTo confirm, type: ${ask.word}`,
                  requestedSchema: z.object({ typed: z.string().max(200).describe(`Type ${ask.word} to confirm`) }),
                }),
              },
              requestState: await codec.mint({ tool, args: hash }, ctx),
            }),
          };
        }
        if (typeof sealed !== "object" || !matches(sealed)) return refuse("This confirmation was made for another action.");
        const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
        if (answer.kind !== "elicit" || answer.action !== "accept") return refuse("The user did not confirm.");
        if (!typedRight(acceptedContent(ctx.mcpReq.inputResponses, "confirm", answerSchema)?.typed)) {
          return refuse(`What the user typed is not "${ask.word}".`);
        }
        return { ok: true };
      }

      // ---- no forms: two calls ----
      if (!confirmation) {
        const token = await codec.mint({ tool, args: hash }, ctx);
        // isError, so the app never mistakes it for the finished action (and the tool's output
        // schema does not apply). The text tells the model exactly what to do next.
        const result = {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `Not done yet: this needs the user's confirmation. Nothing was changed.\n\n${ask.summary}\n\n` +
                `Show the user this summary and ask them to type: ${ask.word}\n` +
                `Then call ${tool} again with the same arguments and confirmation: { "token": "${token}", "typed": <exactly what the user typed> }. ` +
                `The token works for ${CONFIRM_TTL_SECONDS / 60} minutes, only for this action and this user. Never type the word yourself.`,
            },
          ],
        };
        pending.add(result);
        return { ok: false, result };
      }
      let sealed: Sealed;
      try {
        sealed = await codec.verify(confirmation.token, ctx);
      } catch {
        return refuse("That confirmation is not valid: it was changed, it has expired, or it was made for someone else. Call again without confirmation to get a new one.");
      }
      if (!matches(sealed)) return refuse("This confirmation was made for another action. Call again without confirmation to get a new one.");
      if (!typedRight(confirmation.typed)) return refuse(`What the user typed is not "${ask.word}".`);
      return { ok: true };
    },
  };
}

/**
 * The typed word without what chat apps add around it: spaces, quotes, backticks, ** or _ for bold
 * or italics, a full stop. ChatGPT sent "**replace**" when the person typed replace. Letters are
 * never changed, so the word itself must still match (case does not matter).
 */
export function plain(text: string): string {
  return text.trim().replace(/^[\s"'`*_“”‘’]+|[\s"'`*_“”‘’.!]+$/g, "").toLowerCase();
}

/** SHA-256 of the arguments as canonical JSON (keys sorted), so the same arguments give the same hash. */
export async function argsHash(args: Record<string, unknown>): Promise<string> {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]))
        : value;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(args)))));
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
}

/** Whether the app can show the user a form. An empty `elicitation: {}` means that it can. */
export function canAsk(ctx: ServerContext): boolean {
  const abilities = (ctx.mcpReq.envelope as Record<string, ClientCapabilities | undefined> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const elicitation = abilities?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

// Each request has its own McpServer, and its own Confirmer (bound to that request's company and
// user). The tool files find it from the server they are given.
const confirmers = new WeakMap<object, Confirmer>();
export const setConfirmer = (server: object, confirms: Confirmer) => void confirmers.set(server, confirms);
export function confirmerOf(server: object): Confirmer {
  const found = confirmers.get(server);
  if (!found) throw new Error("No Confirmer for this server (server.ts sets one).");
  return found;
}
