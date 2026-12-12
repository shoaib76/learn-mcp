# Release checklist and runbook

This file is how the Stockroom sales server goes from your computer to staging and then to production. It also says how to roll back when a release goes wrong, and what to watch after each release.

Who runs what:

- **Claude runs the `cf` commands**, and you approve each one (and ask Claude to explain any you do not understand). See `docs/cloudflare-cli-with-your-agent.md` in the bootcamp.
- **You run a command in your own terminal** when it touches a password or a secret: the `db:*`, `auth:migrate:*` and `hyperdrive:create:*` scripts, the first deploy with a secrets file, and `cf workers secrets update`. Then no secret ever enters a chat.
- **You commit, tag and push** in GitHub Desktop. Claude never does.

All commands run in the step folder (`step-19-generative-ui-dashboard`).

## 1. The three stages

`stages.ts` is the one list of what each stage uses. `cloudflare.config.ts` and the scripts read it, so they always agree.

| Stage | Worker | Address | D1 (sign-in database) | Neon branch | How it is deployed |
| --- | --- | --- | --- | --- | --- |
| development | none (runs on your computer) | `http://localhost:8787` | local copy of `learn-mcp-step-19-dev-auth` | `step-19-dev` | `npm run dev` |
| staging | `learn-mcp-step-19-staging` | `https://learn-mcp-step-19-staging.shoaib76-mcp.workers.dev` | `learn-mcp-step-19-staging-auth` | `step-19-staging` | the pipeline, on every push to `main` (or `npm run deploy:staging`) |
| production | `learn-mcp-step-19` | `https://learn-mcp-step-19.shoaib76-mcp.workers.dev` | `learn-mcp-step-19-auth` | `step-19` | the pipeline, after you approve it in GitHub (or `npm run deploy:production`) |

The MCP address is the stage's address plus `/mcp`. There is no custom domain, because this bootcamp account has none, so the `workers.dev` address is the production address. The commented `domains` line in `cloudflare.config.ts` shows where one would go.

Staging and production share nothing: not the D1, not the KV namespace, not the queues, not the Workflow, not the Hyperdrive configs and not the Neon branch. So a test on staging can never change a client's data.

## 2. One-time setup

Do this once for staging, then once for production. Below, `<stage>` means `staging` or `production`, and `<worker>` means `learn-mcp-step-19-staging` or `learn-mcp-step-19`.

### 2a. Cloudflare and Neon resources for each stage

**1. Make the Cloudflare resources.** Claude runs these, and you approve each one. For staging:

```text
npx cf d1 create --name learn-mcp-step-19-staging-auth
npx cf kv namespaces create --title learn-mcp-step-19-staging-cache
npx cf queues create --queue-name learn-mcp-step-19-staging-order-imports
npx cf queues create --queue-name learn-mcp-step-19-staging-order-imports-dlq
npx cf queues create --queue-name learn-mcp-step-19-staging-events
```

For production:

```text
npx cf d1 create --name learn-mcp-step-19-auth
npx cf kv namespaces create --title learn-mcp-step-19-cache
npx cf queues create --queue-name learn-mcp-step-19-order-imports
npx cf queues create --queue-name learn-mcp-step-19-order-imports-dlq
npx cf queues create --queue-name learn-mcp-step-19-events
```

The free plan allows 10 D1 databases. If you already have 10, stop and see `docs/costs-and-cleanup.md` in the bootcamp.

**2. Put the IDs in `stages.ts`.** Each `create` command prints an ID. Copy the D1 ID into `d1.id` and the KV ID into `kvId` for that stage, in place of the `REPLACE-...` text. Queues are found by name, so they need no ID. The Workflow and the rate limit namespace need nothing: the deploy makes them.

**3. Make the Neon branches.** In the Neon console, open the project `learn-mcp-2`, then **Branches**, then **Create branch**:

- `step-19-staging`, with parent `step-17`
- `step-19`, with parent `step-17`
- `step-19-dev`, with parent `step-19-staging`

A branch is a copy of its parent, with both databases (`neondb` and `stockroom_enterprise`) and their data. For each branch, click **Connect**, pick the role `neondb_owner`, and copy the address into `.dev.vars` (`STAGING_DATABASE_URL`, `DEPLOY_DATABASE_URL` or `DATABASE_URL`; see `.dev.vars.example`). Never paste it in a chat.

**4. Prepare the database and the sign-in database.** Run these in your own terminal, one at a time, and read what each one prints:

```text
npm run db:migrate:<stage>
npm run db:app-role:<stage>
npm run db:check:<stage>
npm run auth:migrate:<stage>
npm run hyperdrive:create:<stage>
```

- `db:migrate` brings the branch up to date.
- `db:app-role` gives `stockroom_app` a new random password on that branch and writes its address into `.dev.vars`.
- `db:check` proves `stockroom_app` cannot skip row-level security. Stop if it fails.
- `auth:migrate` makes the sign-in tables in that stage's D1.
- `hyperdrive:create` makes the stage's two Hyperdrive configs, with caching off. Copy the two IDs it prints into `stages.ts` (`hyperdrive.shared` and `hyperdrive.enterprise`).

For your computer, the same list without a stage is `npm run db:migrate`, `npm run db:app-role`, `npm run db:check` and `npm run auth:migrate:local`.

**5. First deploy, with the stage's own secrets.** Make a file `.dev.vars.staging` (or `.dev.vars.production`) with two lines, `BETTER_AUTH_SECRET=` and `CONFIRM_KEY=`, each set to a NEW random value. Make each value with:

```text
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

These files are in `.gitignore`. Never reuse the development values, and never use the same values for staging and production. Then, in your own terminal:

```text
npm run build:staging
npx cf deploy --prebuilt --mode staging --secrets-file .dev.vars.staging
```

For production:

```text
npm run build:production
npx cf deploy --prebuilt --mode live --secrets-file .dev.vars.production
```

When the deploy has finished, delete the secrets file. The secrets now live on the Worker. Later changes go through section 3.

**6. Check it, then add the test users.** Run `npm run smoke` (or `npm run smoke:production`). Then connect the stage's `/mcp` address in Claude as John (shared tier) and in ChatGPT as Shoaib (dedicated tier), so their accounts and companies exist. Then, in your own terminal, in this order:

```text
npm run tenant:dedicated -- <Shoaib's email> --<stage>
npm run db:seed -- <John's email> --<stage>
npm run db:seed -- <Shoaib's email> --<stage>
npm run embed -- <John's email> --<stage>
npm run embed -- <Shoaib's email> --<stage>
```

Make Shoaib's company dedicated BEFORE you seed it.

### 2b. One-time setup in GitHub, for the pipeline

The pipeline is `.github/workflows/step-19.yml` at the repo root. Its `check` job runs on every push and needs nothing. The deploy jobs need the setup below. All of it is on github.com, in your own fork.

**1. Make a Cloudflare API token.** In the Cloudflare dashboard, open **Manage account**, then **Account API tokens**, then **Create Token**. Pick the **Edit Cloudflare Workers** template. Then:

- Under **Permissions**, add **D1 Read**, **Hyperdrive Read** and **Queues Edit** (the deploy connects the Worker to its queue as a consumer).
- Under **Account Resources**, include only this bootcamp account (the one whose ID is in `cloudflare.config.ts`).
- Under **Zone Resources**, keep it to this account's zones. It has none.

If a deploy in the pipeline later fails with a permission error, the log names the missing permission. Add only that one. Copy the token once and keep it out of any chat.

**2. Make two environments.** Open **Settings**, then **Environments**, then **New environment**:

- `staging`: no rules needed.
- `production`: tick **Required reviewers** and add yourself. Leave **Prevent self-review** off, because you are the one who pushes. Under **Deployment branches and tags**, pick **Selected branches and tags** and add `main`. Click **Save protection rules**.

**3. Add the Cloudflare secrets to EACH environment, not to the repository.** Open **Settings**, then **Environments**, click `staging`, and under **Environment secrets** click **Add environment secret** twice:

- `CLOUDFLARE_API_TOKEN`: the token from step 1.
- `CLOUDFLARE_ACCOUNT_ID`: the same ID as `accountId` in `cloudflare.config.ts`.

Then do the same in `production`. Why not repository secrets: every job can read a repository secret, so a job with no approval could deploy to production with it. An environment secret is only given to a job in that environment, and the production one only after you approve. (The token itself can still deploy either Worker, because both are in one account. Full separation would need a second account for production.)

**4. Turn the deploy jobs on.** Open **Settings**, then **Secrets and variables**, then **Actions**, then the **Variables** tab, then **New repository variable**: name `STEP19_DEPLOY`, value `true`. Without it, the pipeline only runs the checks, which is what a fork without Cloudflare secrets wants.

**5. Optional: the automated eval gate.** Add two repository secrets, `ANTHROPIC_API_KEY` (a Claude API key with credits) and `EVAL_MCP_TOKEN_STAGING` (an access token for a staging TEST user, from the MCP Inspector). Without them, the `evals-staging` job shows a notice and you do the manual pass in `evals/manual.md` instead. The token expires within the hour, so you update it before each release.

## 3. Secrets for each stage

Each stage has its own two secrets:

| Secret | What it does | What happens when it changes |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | signs sign-in cookies and links | everyone on that stage is signed out and connects again |
| `CONFIRM_KEY` | seals the confirmations that destructive tools ask for (step 16) | a confirmation that is waiting has to be asked again |

`BETTER_AUTH_URL` is not a secret: `cloudflare.config.ts` sets it from `stages.ts`.

**To rotate one** (for example after a leak, or on a schedule), make a new value with the `node -e` command in section 2a, then run this in your own terminal and paste the value when it asks:

```text
npx cf workers secrets update BETTER_AUTH_SECRET --worker learn-mcp-step-19-staging
```

Use `CONFIRM_KEY` for the other secret, and `--worker learn-mcp-step-19` for production. Do not use the `--text` option: it would put the value in your terminal history. Changing a secret makes a new version of the Worker straight away, so run `npm run smoke` (or `smoke:production`) after it.

Rules:

- Secrets never go in a chat, in git, in an issue or in a screenshot.
- Staging and production never share a value.
- To see which secrets a Worker has (names only, never values), Claude can run `npx cf workers secrets list --worker learn-mcp-step-19-staging`.

## 4. Before each release

- [ ] **Version.** Bump `version` in `package.json` and the matching `version` in `src/server.ts`, using semantic versioning (MAJOR.MINOR.PATCH). For an MCP server, the "API" is the tools, their inputs and outputs, the resources and the skills:
  - **Major** (2.0.0): something a client or a saved prompt relies on breaks. A tool is renamed or removed, an input becomes required, an output field is removed or renamed, or a tool now needs a different role.
  - **Minor** (1.1.0): something new that breaks nothing. A new tool, a new optional input, a new output field, a new resource or skill.
  - **Patch** (1.0.1): a fix that changes no contract. A bug fix, a faster query, clearer error text.
  - A changed tool description can change how the model uses the tool, so treat it as at least a minor change and run the evals.
- [ ] **Changelog.** Add an entry at the top of `CHANGELOG.md`: the version, the date, and what was Added, Changed, Fixed or Removed.
- [ ] **Database changes: expand, then contract.** A migration runs BEFORE the code that needs it, and it must also work with the code that is running now:
  1. Expand: add the new column or table, without removing anything. `npm run db:migrate:staging`, test on staging, then `npm run db:migrate:production`.
  2. Release the code that uses it.
  3. Contract: only in a LATER release, when no running version reads the old column, remove it (staging first, then production).

  This also keeps a rollback safe, because the old version still finds what it needs.
- [ ] **Tests green.** The `check` job in GitHub Actions is green for the commit you will release: types, architecture check, security check, the cross-tenant suite, all tests, the retrieval question set, and both builds.

## 5. Release steps

1. **Merge to `main`** and push in GitHub Desktop.
2. **The pipeline deploys staging.** The `deploy-staging` job builds once, deploys that build to `learn-mcp-step-19-staging` and runs the smoke test. If it fails, stop and fix it. Production is untouched.
3. **Smoke test.** The job runs `npm run smoke` for you. You can run it again on your computer. With `SMOKE_MCP_TOKEN_STAGING` (or `SMOKE_MCP_TOKEN_PRODUCTION`) in `.dev.vars`, it also lists the tools and makes one read call.
4. **Eval gate.** If the eval secrets exist, `evals-staging` runs the eval set against staging and stops the release below a 90% pass rate. If not, do the manual pass in `evals/manual.md` against staging, and do not go on unless it passes.
5. **Cross-client test plan on staging.** Run `TEST-PLAN.md` against the staging address: John in Claude (claude.ai and Claude Desktop), Shoaib in ChatGPT. Record the results.
6. **Approve production.** In GitHub, open **Actions**, then the run, then **Review deployments**, tick `production`, then **Approve and deploy**. To stop a release here, choose **Reject**.
7. **Smoke test production.** The job runs `npm run smoke:production`. Then make one real call in Claude against production, and watch the first hour (section 8).
8. **Tag the release** in GitHub Desktop (for example `v1.1.0`) on the commit you released.

Without the pipeline, `npm run deploy:staging` and `npm run deploy:production` do the same deploys from your computer. Only deploy when you mean to: a deploy changes a public address.

Always use these npm scripts, never a bare `npx cf deploy`. Without `--mode`, cf would build "production", so `stages.ts` refuses it: production is `--mode live`, which only `npm run deploy:production` and the pipeline use.

## 6. Gradual rollout

A gradual rollout sends a new version to a small share of requests first (for example 10%), while the rest still go to the current version. If it behaves, you raise it to 100%. If not, you send everyone back.

The pipeline's production job deploys to 100% at once. For a gradual rollout, choose **Reject** at step 6 of section 5, then do these steps instead. Claude runs the `cf` commands, and you approve each one.

**1. Build and upload the new version without deploying it.** It gets a version ID but no traffic yet:

```text
npm run build:production
npx cf workers versions create --prebuilt --mode live --tag v1.1.0 --message "1.1.0: what changed"
```

Note the version ID it prints.

**2. Find the version that serves traffic now:**

```text
npx cf workers deployments list --worker learn-mcp-step-19
```

The first deployment in the list is the live one. Note its version ID.

**3. Send 10% of requests to the new version** (put in the two real IDs):

```text
npm run rollout -- --production NEW-VERSION-ID=10 OLD-VERSION-ID=90
```

`scripts/rollout.ts` runs `cf workers deployments create --strategy percentage` for you. It exists because that command takes a JSON list: JSON typed in PowerShell or cmd loses its quotes, and cf 1.1.0 rejects `--versions @file.json` as "Invalid JSON" (checked on 2026-12-12). Add `--dry-run` to see the request without changing anything.

**4. Watch it** for at least 30 minutes (section 8). With little traffic, 10% may get few calls, so also make some calls yourself in Claude and ChatGPT.

**5. Go to 100%:**

```text
npm run rollout -- --production NEW-VERSION-ID=100
```

If it goes wrong instead, put the OLD version at 100% (that is a rollback, section 7).

Two rules:

- **Durable Object class changes need a full deploy.** Adding, renaming or deleting a Durable Object class in `exports` (in `cloudflare.config.ts`) cannot be uploaded as a version. Release it with a full `cf deploy`, on its own, with no other code changes. After it, you cannot roll back to a version from before it.
- **Two versions run at the same time.** During a rollout, one person's calls can go to the old version and the next call to the new one. So both versions must work with the same database (expand, then contract, section 4), the same queue messages and the same Workflow steps.

While a split is live, a normal `cf deploy` (and so the pipeline) stops and asks before it replaces the split. Finish the rollout, or roll back, before you merge the next change.

## 7. Rollback

A rollback puts a version that worked before back at 100% of traffic. It takes effect within seconds, without a new build.

**1. Find the version to go back to:**

```text
npx cf workers deployments list --worker learn-mcp-step-19
npx cf workers versions list --worker learn-mcp-step-19
```

The first command shows the recent deployments (the first one is live, the second one is the release before it). The second shows every uploaded version, with its tag and message. Pick the last version that worked.

**2. Roll back:**

```text
npm run rollout -- --production GOOD-VERSION-ID=100
npm run smoke:production
```

**Or in the dashboard:** **Workers & Pages**, then `learn-mcp-step-19`, then **Deployments**, then the three dots next to the good version, then **Rollback**.

For staging, use `--staging` instead of `--production`, and `--worker learn-mcp-step-19-staging` in the list commands.

**3. Fix forward.** The rollback only buys time. Fix the bug in code, and release the fix through the pipeline as a new version (section 5).

**What a rollback does NOT undo:**

- **Database changes.** Neon migrations stay. This is why migrations must be expand-then-contract: the old code must still work with the new schema.
- **Data.** Rows in Neon, users in D1, values in KV and Durable Object storage stay as the new version left them.
- **Work in flight.** Queue messages and Workflow runs that the new version started may be handled by the old code.
- **Durable Object class changes.** You cannot roll back past a version that added, renamed or deleted a Durable Object class.
- **Bindings.** Resources connected to the Worker are not changed by a rollback.

**Secrets:** each version carries the secrets it was made with, so Cloudflare blocks a rollback to a version from before a secret change. There is a `--bypass-deployment-checks` option, but forcing it would bring the OLD secret back. Never force it after rotating a leaked secret.

### Practice rollback

Do one on staging (or production, before real clients use it), then fill this in.

| | |
| --- | --- |
| Date | 2026-12-12, 06:13 UTC |
| Worker | `learn-mcp-step-19-staging` |
| From version (ID and tag) | `80a424e2-948b-4765-ba2d-ac4e83a68c6a`, tag `v1.0.1-practice` (uploaded with `cf workers versions create`, sent to 10%, then 100%) |
| To version (ID and tag) | `887ff4b3-48af-4780-aeb4-44dff694aaea`, the first staging deploy |
| How you found the good version | `npx cf workers deployments list --worker learn-mcp-step-19-staging`: the deployment before the live one |
| How long it took, from deciding to smoke test passing | 3 seconds (`npm run rollout -- --staging 887ff4b3-...=100`, then `npm run smoke`) |
| Smoke test result after | All checks passed, and the deployments list shows `887ff4b3` at 100% |
| What you would do differently | Write the good version ID down before every release, so a rollback needs no searching. `--versions @file.json` failed in cf 1.1.0, so `scripts/rollout.ts` now passes the JSON for you |

## 8. What to watch after each release (the first hour)

Open the Cloudflare dashboard: **Workers & Pages**, then the Worker, then **Observability**. `OBSERVABILITY.md` says where each thing is and how to filter. For a live view while you test, Claude can run `npx cf observability tail --worker learn-mcp-step-19`.

| Watch | Where | Healthy |
| --- | --- | --- |
| Error rate | Metrics, then Logs with `event = audit`, `outcome = error`, grouped by `errorType` | about the same as before the release; `tool_error` is normal, any other `errorType` is a bug |
| Tool-call durations | Traces, sorted by duration; the `ms` field of audit lines | about the same as before; look where the time goes (`db.transaction`, a fetch, the tool) |
| 401 and 403 counts | Logs for `/mcp` and `/api/auth/...` requests | no jump; a jump means sign-in or tokens broke |
| Refused and rate-limited calls | Logs, `outcome = refused` or `rate_limited` | no jump |
| Dead-letter queue | the queue `learn-mcp-step-19-order-imports-dlq` in the dashboard, and `import_message_error` lines | no new messages |
| Workflow failures | Workflows, `learn-mcp-step-19-sales-reports` | no failed runs |

**Roll back at once (section 7), then investigate, if:**

- any sign that one company saw another company's data. Treat it as an incident, not a bug.
- the smoke test fails after the release.
- a tool that worked before the release now fails for everyone (an `errorType` other than `tool_error`).
- 401 or 403 answers jump for users whose sign-in worked before the release.
- more than 1 call in 20 fails with an `errorType` other than `tool_error`.

**Investigate first, and roll back if it is not fixed within 30 minutes, if:**

- tool calls are clearly slower than before (for example twice as slow).
- new messages land in the dead-letter queue, or Workflow runs fail, after the release.

If you are not sure, roll back. Rolling back a good release costs a few minutes. Keeping a bad one costs your clients' trust.

## Note: how these commands were checked

On 10 December 2026, with `cf` 1.1.0, every `cf` command above was checked with `npx cf cli search` and `npx cf <command> --help` (no command that changes anything on Cloudflare was run):

- `npx cf d1 create --name ...`
- `npx cf kv namespaces create --title ...`
- `npx cf queues create --queue-name ...`
- `npx cf deploy --prebuilt --mode <stage> --secrets-file ...` (and `--message`, `--tag`)
- `npx cf workers versions create --prebuilt --mode live --tag ... --message ...`
- `npx cf workers versions list --worker ...`
- `npx cf workers deployments list --worker ...`
- `npx cf workers deployments create --worker ... --strategy percentage --versions ...` (the help says `--versions` takes inline JSON or `@file.json`, but in cf 1.1.0 on Windows `@file.json` fails with "Invalid JSON"; inline JSON works, which is what `scripts/rollout.ts` sends. Percentages must add up to 100; it also lists `--bypass-deployment-checks`)
- `npx cf workers secrets update <NAME> --worker ...`
- `npx cf workers secrets list --worker ...`
- `npx cf observability tail --worker ...`

That `cf workers secrets update` asks for the value when you leave out `--text` was not tested here, because testing it would change a real Worker. The notes on rollbacks, secrets and Durable Objects come from Cloudflare's docs pages on rollbacks and on gradual deployments with Durable Objects.
