/**
 * The plan screen (step 20), shown with get_my_plan: the company's plan, this month's use and the
 * plans there are. There is NO checkout here, and no button that pays: an upgrade starts only when
 * the user asks for one (upgrade_plan), on Stripe's own page outside the chat.
 */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import type { MyPlan } from "../src/plans";
import { callTool, canCallTools, type Check, dateLabel, isObject, Notice, start } from "./shared/host";
import { DataTable, InfoList } from "./shared/parts";

const isMyPlan: Check<MyPlan> = (value): value is MyPlan => isObject(value) && isObject(value.plan) && typeof value.used === "number";

function PlanView({ data, app }: { data: MyPlan; app: App }) {
  const [current, setCurrent] = useState(data);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const share = Math.min(100, Math.round((current.used / Math.max(1, current.limit)) * 100));

  async function refresh() {
    setBusy(true);
    setError(undefined);
    const next = await callTool(app, "get_my_plan", {}, isMyPlan);
    setBusy(false);
    if ("error" in next) return setError(next.error);
    setCurrent(next.data);
  }

  return (
    <>
      <h1>{current.plan.name} plan</h1>
      <p className="sub">
        {current.plan.price_usd ? `$${current.plan.price_usd} a month` : "Free"} · subscription {current.status}
      </p>
      <h2>This month</h2>
      <div className="progress" role="progressbar" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100} aria-label="Calls used this month">
        <div style={{ width: `${share}%` }} />
      </div>
      <p className="sub">
        {current.used.toLocaleString("en-US")} of {current.limit.toLocaleString("en-US")} calls used ({share}%). The count starts again on {dateLabel(current.resets_at.slice(0, 10))}.
      </p>
      {share >= 100 && <Notice kind="error">The monthly limit is reached. Tools answer again next month{current.can_upgrade ? ", or after an upgrade" : ""}.</Notice>}
      <InfoList
        items={[
          { label: "Sales reports", value: current.plan.reports ? "Included" : "Not included" },
          { label: "Bulk imports", value: current.plan.imports ? "Included" : "Not included" },
        ]}
      />
      {current.plans.length > 0 && (
        <>
          <h2 className="gap">Plans</h2>
          <DataTable
            columns={[
              { key: "name", label: "Plan", money: false },
              { key: "price_usd", label: "Price a month", money: true },
              { key: "monthly_calls", label: "Calls a month", money: false },
              { key: "jobs", label: "Reports and imports", money: false },
            ]}
            rows={current.plans.map((p) => ({ name: p.id === current.plan.id ? `${p.name} (yours)` : p.name, price_usd: p.price_usd, monthly_calls: p.monthly_calls, jobs: p.reports ? "Yes" : "No" }))}
          />
          {current.can_upgrade && <p className="sub">To upgrade, ask in the chat. Payment happens on Stripe's secure page, never here.</p>}
        </>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      {canCallTools(app) && (
        <div className="row spread">
          <button type="button" disabled={busy} onClick={refresh}>
            {busy ? "Checking…" : "Refresh"}
          </button>
        </div>
      )}
    </>
  );
}

start("stockroom-plan", isMyPlan, PlanView);
