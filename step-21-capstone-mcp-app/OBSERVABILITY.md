# Observability: where to look when something breaks

The server runs as two Workers: `learn-mcp-step-21-staging` (staging) and `learn-mcp-step-21` (production). Everything below is in the Cloudflare dashboard: **Workers & Pages**, then the Worker, then the **Observability** tab. The dashboard shows each Worker on its own, so pick the right one first: a problem found while testing is usually in staging, a problem a client reports is in production. It is switched on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, both for every request), for both stages.

## What the server records

| What | Where it comes from | What it holds | What it never holds |
| --- | --- | --- | --- |
| **One log line per call** (`event: "audit"`) | `src/guard.ts`, for every tool | `requestId`, `orgId`, `userId`, `role`, `tool`, `outcome` (`ok`, `error`, `refused`, `rate_limited`, `over_limit`, `asked`), `ms`, and `errorType` when it failed | arguments, answers, emails, error messages, tokens |
| **Purchase-order run lines** (`event: "po_run"`) | `src/po-workflow.ts`, as the server itself (`actor: "service:purchase-orders"`) | `what` (`sent`, `approval_reminder`, `delivery_reminder`, `expired`, `overdue`, `cancelled_maker_gone`, `approval_lost`), the PO number, `orgId`, `requestId` | supplier details, prices |
| **Error lines** (`event: "database_error"`, `"draft_error"`, `"po_run_start_error"`, `"po_run_wake_error"`, `"checkout_error"` and others ending in `_error`) | the place the error happened | the same ids, a code and the step that failed | the Postgres message or a person's input |
| **Traces** | Cloudflare, by itself, for every request, plus our spans from `src/telemetry.ts` | how long each part took: the request, `tool <name>`, `db.transaction`, `workflow.create`, each fetch and binding call | the same as the logs: ids and outcomes only |
| **Metrics** | Cloudflare, by itself | requests, errors, CPU time and duration over time | |

`errorType` tells you what kind of failure it was:

- `tool_error`: the tool answered with a clear error the person can fix (a wrong PO number, a sale bigger than the stock). This is normal.
- `TypeError`, `Error` or another class name: the tool **threw**, so this is a bug or an outage. Look at it.
- No `errorType` and `outcome: "refused"` or `"rate_limited"`: the guard stopped the call on purpose.

## Where to look, by symptom

| Symptom | Look here | Filter |
| --- | --- | --- |
| "The app says the tool failed" | **Logs** | `event = audit` and `outcome = error`, then the `requestId` of that call |
| "It is slow" | **Traces**, sorted by duration | open the slow trace: is the time in `db.transaction` (Neon or Hyperdrive), in a fetch, or in the tool itself? |
| "I approved it but it was never sent" | **Workflows**, `learn-mcp-step-21-staging-purchase-orders` (staging) or `learn-mcp-step-21-purchase-orders` (production): the run named `org-<orgId>-po-<number>`, its steps and its errors. Then **Logs**, `event = po_run` for that PO (`approval_lost` or `cancelled_maker_gone` mean the people check stopped it on purpose) | `workflow.create` span in the trace of the call that made the order |
| "The stock number looks wrong" | Not the logs: run `npm run db:sql -- scripts/stock-check.sql --staging` (or `--production`), which adds up the ledger for each company: products, how many are at or below their reorder point, and open orders. Compare it with the stock table | |
| "Many errors at once" | **Metrics** (error rate), then **Logs** grouped by `errorType` | `errorType` other than `tool_error` |
| "Someone may be misusing it" | **Logs**, `event = audit`, grouped by `userId` or `orgId` | `outcome = refused` or `rate_limited` |
| "Sign-in fails" | **Logs** for `/api/auth/...` requests (Cloudflare's own request lines) | status 401, 403 or 429 |

## Following one call from end to end

1. Find its audit line and copy the `requestId`.
2. Search the logs for that `requestId`: every line the request wrote has it, including the queue and Workflow lines of the work it started (the tenant envelope carries it).
3. Open the request's trace from its log line to see where the time went.

## Live tail while testing

```text
npx cf observability tail --worker learn-mcp-step-21-staging
```

Run it in the step folder. It shows every log line as it happens. Press Ctrl+C to stop. For production, use `--worker learn-mcp-step-21` instead.

## Limits

- Logs and traces are kept for a few days on the free plan, so this is for debugging, not a permanent audit archive.
- Every request is logged and traced now (`headSamplingRate: 1`). With real traffic, lower it in `cloudflare.config.ts` to keep within the free limits.
- A call refused by its input schema never reaches the guard, so it has no audit line; Cloudflare's request log still shows the request.
