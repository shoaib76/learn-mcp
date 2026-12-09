/** What a report looks like. Types only, in a file of their own, because the screen (widgets/task-status.tsx) uses them too. */

export type ReportStatus = "confirming" | "running" | "waiting" | "published" | "refused" | "expired" | "failed" | "cancelled";
/** The months a report covers, the last one included, for example { from: "2026-01", to: "2026-12" }. */
export type Period = { from: string; to: string };

export type Report = Period & {
  orders: number;
  revenue: number;
  average_order_value: number;
  /** Every month of the period. */
  months: { month: string; orders: number; revenue: number }[];
  top_products: { name: string; revenue: number; quantity: number }[];
  top_customers: { name: string; revenue: number; orders: number }[];
};

export type ReportRow = Period & {
  report_id: string;
  status: ReportStatus;
  step: string;
  orders_expected: number;
  orders_read: number;
  reason?: string;
  report?: Report;
};
