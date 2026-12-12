# Observability: where to look when something breaks

The server runs as two Workers: `learn-mcp-step-19-staging` (staging) and `learn-mcp-step-19` (production). Everything below is in the Cloudflare dashboard: **Workers & Pages**, then the Worker, then the **Observability** tab. The dashboard shows each Worker on its own, so pick the right one first: a problem found while testing is usually in staging, a problem a client reports is in production. It is switched on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, both for every request), for both stages.

## What the server records

| What | Where it comes from | What it holds | What it never holds |
| --- | --- | --- | --- |
| **One log line per call** (`event: "audit"`) | `src/guard.ts`, for every tool and every `events/...` and `tasks/...` request | `requestId`, `orgId`, `userId`, `role`, `tool`, `outcome` (`ok`, `error`, `refused`, `rate_limited`, `asked`), `ms`, and `errorType` when it failed | arguments, answers, emails, error messages, tokens |
| **Error lines** (`event: "database_error"`, `"import_message_error"`, `"report_start_error"`, `"draft_error"` and others ending in `_error`) | the place the error happened | the same ids, a code and the step that failed | the Postgres message or a person's input |
| **Traces** | Cloudflare, by itself, for every request, plus our spans from `src/telemetry.ts` | how long each part took: the request, `tool <name>`, `db.transaction`, `queue.send`, `workflow.create`, each fetch and binding call | the same as the logs: ids and outcomes only |
| **Metrics** | Cloudflare, by itself | requests, errors, CPU time and duration over time | |

`errorType` tells you what kind of failure it was:

- `tool_error`: the tool answered with a clear error the person can fix (a wrong order number, an empty month). This is normal.
- `TypeError`, `Error` or another class name: the tool **threw**, so this is a bug or an outage. Look at it.
- No `errorType` and `outcome: "refused"` or `"rate_limited"`: the guard stopped the call on purpose.

## Where to look, by symptom

| Symptom | Look here | Filter |
| --- | --- | --- |
| "The app says the tool failed" | **Logs** | `event = audit` and `outcome = error`, then the `requestId` of that call |
| "It is slow" | **Traces**, sorted by duration | open the slow trace: is the time in `db.transaction` (Neon or Hyperdrive), in a fetch, or in the tool itself? |
| "Nothing happens after an import" | **Logs** for `tool = bulk_import_orders`, then `event = import_message` and `import_message_error` from the queue consumer; the queue's own page shows the backlog and the dead-letter queue | `queue.send` span in the trace of the import call |
| "The report never finishes" | **Workflows**, `learn-mcp-step-19-staging-sales-reports` (staging) or `learn-mcp-step-19-sales-reports` (production): each run, its steps and its errors | `workflow.create` span in the trace of the call that started it |
| "Many errors at once" | **Metrics** (error rate), then **Logs** grouped by `errorType` | `errorType` other than `tool_error` |
| "Someone may be misusing it" | **Logs**, `event = audit`, grouped by `userId` or `orgId` | `outcome = refused` or `rate_limited` |
| "Sign-in fails" | **Logs** for `/api/auth/...` requests (Cloudflare's own request lines) | status 401, 403 or 429 |

## Following one call from end to end

1. Find its audit line and copy the `requestId`.
2. Search the logs for that `requestId`: every line the request wrote has it, including the queue and Workflow lines of the work it started (the tenant envelope carries it).
3. Open the request's trace from its log line to see where the time went.

## Live tail while testing

```text
npx cf observability tail --worker learn-mcp-step-19-staging
```

Run it in the step folder. It shows every log line as it happens. Press Ctrl+C to stop. For production, use `--worker learn-mcp-step-19` instead.

## Limits

- Logs and traces are kept for a few days on the free plan, so this is for debugging, not a permanent audit archive.
- Every request is logged and traced now (`headSamplingRate: 1`). With real traffic, lower it in `cloudflare.config.ts` to keep within the free limits.
- A call refused by its input schema never reaches the guard, so it has no audit line; Cloudflare's request log still shows the request.
