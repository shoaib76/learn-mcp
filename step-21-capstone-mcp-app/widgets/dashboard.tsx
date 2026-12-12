/**
 * The inventory dashboard, shown with show_inventory_dashboard. The model chose the panels; the
 * server filled them for the caller's company; this screen only draws them, with the parts in
 * shared/parts.tsx. It calls no tools itself, so it works in every host that shows screens.
 */
import type { Dashboard, Panel } from "../src/dashboard";
import { type Check, isObject, Notice, start } from "./shared/host";
import { BarChart, DataTable, InfoList, KpiCards } from "./shared/parts";

const isDashboard: Check<Dashboard> = (value): value is Dashboard => isObject(value) && typeof value.title === "string" && Array.isArray(value.panels);

function PanelView({ panel, currency }: { panel: Panel; currency: string }) {
  const empty = (panel.kind === "bars" && panel.bars.length === 0) || (panel.kind === "table" && panel.rows.length === 0) || (panel.kind === "list" && panel.items.length === 0);
  return (
    <section className="panel">
      <h2>{panel.title}</h2>
      {empty ? (
        <Notice kind="info">{panel.note ?? "Nothing to show."}</Notice>
      ) : (
        <>
          {panel.kind === "kpis" && <KpiCards items={panel.items} currency={currency} />}
          {panel.kind === "bars" && <BarChart bars={panel.bars} title={panel.title} isMoney={panel.money} currency={currency} />}
          {panel.kind === "table" && <DataTable columns={panel.columns} rows={panel.rows} currency={currency} />}
          {panel.kind === "list" && <InfoList items={panel.items} />}
          {panel.note && <p className="sub">{panel.note}</p>}
        </>
      )}
    </section>
  );
}

function DashboardView({ data }: { data: Dashboard }) {
  return (
    <>
      <h1>{data.title}</h1>
      <p className="sub">{data.currency} · live data</p>
      <div className="panels">
        {data.panels.map((panel, index) => (
          <PanelView key={index} panel={panel} currency={data.currency} />
        ))}
      </div>
    </>
  );
}

start("stockroom-dashboard", isDashboard, DashboardView);
