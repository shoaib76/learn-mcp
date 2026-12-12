#!/usr/bin/env bash
# Architecture check (from step 17; rules updated for Stockroom Inventory in step 21). Run it with: npm run check:architecture  (CI runs it on every push)
#
# Each rule below is a boundary from ARCHITECTURE.md that a text search can check: "this may only
# appear in these files". It prints every break as RULE, FILE:LINE and the line, and exits 1.
# It also exits 1 (never 0) if a folder it reads is missing or a search itself fails.
#
# What it CANNOT catch (review these by hand, ARCHITECTURE.md says how):
# - The same thing written another way: a dynamic import(), a re-export from another file, a
#   string built in pieces ("set_" + "config"), or a driver other than pg.
# - Meaning: a tool that passes the wrong company to a helper, or a name built from tool input
#   before it reaches the helper. The cross-tenant tests catch those.
# - Code outside src/ and widgets/ (scripts/ and test/ are allowed to reach further).
set -u
cd "$(dirname "$0")/.." || { echo "architecture check: cannot find the step folder"; exit 1; }

for dir in src widgets; do
  [ -d "$dir" ] || { echo "architecture check: the folder $dir/ is missing"; exit 1; }
done

failed=0

# only RULE PATTERN ALLOWED_FILES_REGEX DIR...
# Fails for every line matching PATTERN in a .ts/.tsx file under DIR that is not an allowed file.
only() {
  local rule="$1" pattern="$2" allowed="$3"; shift 3
  local hits status
  hits=$(grep -rnE --include='*.ts' --include='*.tsx' -- "$pattern" "$@")
  status=$?
  if [ "$status" -gt 1 ]; then echo "architecture check: the search for rule '$rule' failed"; exit 1; fi
  [ -z "$hits" ] && return 0
  while IFS= read -r hit; do
    local file="${hit%%:*}"
    if ! printf '%s\n' "$file" | grep -qE "^($allowed)$"; then
      echo "BROKEN: $rule"
      echo "  $hit"
      failed=1
    fi
  done <<< "$hits"
}

# every RULE PATTERN MUST_CONTAIN DIR...
# Fails for every line matching PATTERN that does not also contain MUST_CONTAIN (a fixed string).
every() {
  local rule="$1" pattern="$2" must="$3"; shift 3
  local hits status
  hits=$(grep -rnE --include='*.ts' --include='*.tsx' -- "$pattern" "$@")
  status=$?
  if [ "$status" -gt 1 ]; then echo "architecture check: the search for rule '$rule' failed"; exit 1; fi
  [ -z "$hits" ] && return 0
  while IFS= read -r hit; do
    case "$hit" in
      *"$must"*) ;;
      *) echo "BROKEN: $rule"; echo "  $hit"; failed=1 ;;
    esac
  done <<< "$hits"
}

# 1. Only the database module talks to Postgres directly.
only "1. Only src/db.ts imports the Postgres driver (pg)" \
  "from ['\"](pg|pg/[^'\"]*|@neondatabase/[^'\"]*|postgres)['\"]|require\(['\"]pg['\"]\)" \
  "src/db.ts" src widgets

# 2. Only the tenant module opens a transaction and sets the company for it.
only "2a. Only src/tenant.ts opens a database transaction" \
  "\.transaction\(|['\"\`](BEGIN|COMMIT|ROLLBACK)( READ ONLY)?['\"\`]" \
  "src/tenant.ts|src/db.ts" src widgets
only "2b. Only src/tenant.ts sets the company (app.tenant_id)" \
  "app\.tenant_id" \
  "src/tenant.ts" src widgets

# 3. Only the tenant router chooses a company's database.
only "3. Only src/tenant-router.ts opens a database or calls forTenant" \
  "openDatabase\(|forTenant\(" \
  "src/tenant-router.ts|src/db.ts|src/tenant.ts" src widgets
only "3b. Only the tenant router and its list name the Hyperdrive bindings" \
  "HYPERDRIVE" \
  "src/tenant-router.ts|src/tenant-databases.ts|src/db.ts" src widgets

# 4. Names of per-tenant storage come only from the tenant helpers.
every "4a. Durable Object names are built only with tenantObjectName" \
  "(getByName|idFromName|newUniqueId)\(" \
  "(tenantObjectName(" src widgets
only "4b. Nothing touches Workers KV (Stockroom Inventory has none)" \
  "KVNamespace|\.CACHE\b" \
  "" src widgets
only "4c. Only src/po-runs.ts starts or wakes Workflow runs, with run ids from tenantRunId" \
  "env\.PURCHASE_ORDERS|tenantRunId\(" \
  "src/po-runs.ts|src/tenant.ts" src widgets

# 5. Secrets are read in one place each.
only "5. Only src/index.ts reads BETTER_AUTH_SECRET, src/server.ts CONFIRM_KEY, src/stripe.ts the Stripe keys" \
  "env\.(BETTER_AUTH_SECRET|CONFIRM_KEY|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)" \
  "src/index.ts|src/server.ts|src/stripe.ts" src widgets

# 6. The company and the user come from the token, never from input.
only "6. No input schema has a company or user id field" \
  "(orgId|userId|org_id|user_id|companyId|company_id|tenantId|tenant_id)\??[[:space:]]*:[[:space:]]*z\." \
  "" src widgets

# 7. Widgets run in the browser: they may borrow types from src/, never code.
every "7. widgets/ imports from src/ only with 'import type'" \
  "from ['\"](\.\./)+src/" \
  "import type " widgets
only "7b. widgets/ never use Worker-only modules" \
  "from ['\"]cloudflare:" \
  "" widgets

if [ "$failed" -ne 0 ]; then
  echo
  echo "Architecture check FAILED. Move the code behind the module the rule names, or, if the rule is wrong, change ARCHITECTURE.md and this script in their own commit first."
  exit 1
fi
echo "Architecture check passed: every rule in ARCHITECTURE.md that a search can check holds."
