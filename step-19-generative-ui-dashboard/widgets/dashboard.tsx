/**
 * The dashboard (step 19), shown with show_dashboard. The model chose the panels; the server
 * filled them for the caller's company; this screen only draws them, with the parts in
 * shared/parts.tsx. It calls no tools itself, so it works in every host that shows screens.
 */
import type { Dashboard, Panel } from "../src/dashboard";
import { type Check, dateLabel, isObject, Notice, start } from "./shared/host";
import { BarChart, DataTable, InfoList, KpiCards } from "./shared/parts";

const isDashboard: Check<Dashboard> = (value): value is Dashboard => isObject(value) && typeof value.title === "string" && Array.isArray(value.panels);

function PanelView({ panel }: { panel: Panel }) {
  const empty =
    (panel.kind === "bars" && panel.bars.length === 0) || (panel.kind === "table" && panel.rows.length === 0) || (panel.kind === "list" && panel.items.length === 0);
  return (
    <section className="panel">
      <h2>{panel.title}</h2>
      {empty ? (
        <Notice kind="info">{panel.note ?? "Nothing in this period."}</Notice>
      ) : (
        <>
          {panel.kind === "kpis" && <KpiCards items={panel.items} />}
          {panel.kind === "bars" && <BarChart bars={panel.bars} title={panel.title} />}
          {panel.kind === "table" && <DataTable columns={panel.columns} rows={panel.rows} />}
          {panel.kind === "list" && <InfoList items={panel.items} />}
          {panel.note && <p className="sub">{panel.note}</p>}
        </>
      )}
    </section>
  );
}

function DashboardView({ data }: { data: Dashboard }) {
  const period =
    data.from || data.to ? `${data.from ? dateLabel(data.from) : "First sale"} to ${data.to ? dateLabel(data.to) : "latest sale"}` : "All time";
  return (
    <>
      <h1>{data.title}</h1>
      <p className="sub">{period} · US dollars · live data</p>
      <div className="panels">
        {data.panels.map((panel, index) => (
          <PanelView key={index} panel={panel} />
        ))}
      </div>
    </>
  );
}

start("stockroom-dashboard", isDashboard, DashboardView);
