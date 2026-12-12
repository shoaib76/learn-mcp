/**
 * Sends traffic to Worker versions: a gradual rollout (10/90), going to 100%, or a rollback.
 *
 *   npm run rollout -- --staging <versionId>=100
 *   npm run rollout -- --production <newId>=10 <oldId>=90
 *   npm run rollout -- --production <goodId>=100 --dry-run
 *
 * Why a script: `cf workers deployments create --versions` takes a JSON list. JSON typed in
 * PowerShell or cmd loses its quotes, and cf 1.1.0 rejects `--versions @file.json` as
 * "Invalid JSON". Node passes the JSON to cf as one argument, untouched, in every shell.
 */
import { cf } from "./cf.ts";
import { STAGES, stageFromArgs } from "../stages.ts";

const stage = stageFromArgs();
if (stage === "development") {
  console.error("Pick --staging or --production: a rollout changes a deployed Worker.");
  process.exit(1);
}
const worker = STAGES[stage].worker;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const versions = process.argv
  .slice(2)
  .filter((a) => !a.startsWith("--"))
  .map((pair) => {
    const [id, pct] = pair.split("=");
    const percentage = Number(pct);
    if (!id || !UUID.test(id) || !Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
      console.error(`"${pair}" is not <versionId>=<percent>. Find IDs with: npx cf workers versions list --worker ${worker}`);
      process.exit(1);
    }
    return { version_id: id, percentage };
  });

const total = versions.reduce((sum, v) => sum + v.percentage, 0);
if (versions.length === 0 || versions.length > 2 || total !== 100) {
  console.error("Give one version at 100, or two versions that add up to 100.");
  process.exit(1);
}

console.log(`${worker}: ${versions.map((v) => `${v.version_id} at ${v.percentage}%`).join(", ")}`);
const args = ["workers", "deployments", "create", "--worker", worker, "--strategy", "percentage", "--versions", JSON.stringify(versions)];
if (process.argv.includes("--dry-run")) args.push("--dry-run");
cf(args);
