# Changelog

Every release of Stockroom Inventory is listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers follow [Semantic Versioning](https://semver.org/). `RELEASE.md` (section 4) says what counts as a major, minor or patch change for this MCP server.

Stockroom Inventory is a new product, so it starts at 1.0.0. It was built from a copy of the step 20 sales server (sign-in, companies and roles, tenant isolation, the guard, confirmations, Durable Objects, Workflows, Stripe billing, CI/CD), with the sales tools removed. The sales server's own history is in `step-20-billing-and-distribution/CHANGELOG.md`.

## 1.0.0 (step 21, 2026-12-12): first release

### Added
- **Stock.** `list_products` (the stock-table screen), `get_product`, `update_stock` (sold, written off, counted) and `list_suppliers`. Stock on hand is the sum of an append-only ledger (`stock_movements`), never a stored number.
- **Reordering.** `open_reorder_form` (the reorder-form screen) suggests what to order for every product at or below its reorder point, counting what is already on order. `create_purchase_orders` makes one order per supplier, and a `request_key` makes a retry safe.
- **Purchase orders (extra A).** `list_purchase_orders`, `get_purchase_order` (the purchase-order card, with Approve and Book delivery buttons), `approve_purchase_order` and `reject_purchase_order` (managers), `cancel_purchase_order` (the maker or a manager, typed PO number), and `confirm_delivery`. A Workflow (`PurchaseOrderWorkflow`) runs each order: waits for a manager with daily reminders, expires after 3, re-checks the maker and the approver right before sending, then waits for the delivery with reminders.
- **Purchase-order draft (extra B).** `add_to_po_draft`, `view_po_draft`, `submit_po_draft` and `clear_po_draft`, kept per person in the `UserState` Durable Object, with a write limit of 20 a minute per person.
- **Dashboard.** `show_inventory_dashboard`: the model picks up to 4 panels (KPIs; stock value by supplier, weekly sales or weekly receipts; tables of low stock, top sellers, slow movers, open or overdue orders and recent changes; my work).
- **Catalogue (managers).** `add_supplier`, `add_product`, `update_product`.
- **Settings.** `auto_approve_below`: orders under this amount are approved by the server.
- **Plans (extra C).** Free (300 calls), Team ($49, 5,000 calls), Business ($149, 25,000 calls), with Stripe test-mode Checkout and webhook. See `BILLING.md`.
- Neon project `stockroom-inventory` with branches `production`, `staging` and `dev`; migrations `0001` to `0004` (connector role, inventory tables with forced row-level security, billing, sample data).
- 235 tests, including the cross-tenant suite, the data matrix for all 9 tables and every tool, an injection test on supplier terms and PO notes, and the Workflow from start to finish.
- `evals/prompts.json`: 25 realistic requests.
- `.github/workflows/step-21.yml`: the release pipeline.

### Removed (compared with the step 20 sales server)
- Orders, customers and sales tools, reports, bulk imports, events, skills, policy search, the dedicated (enterprise) tier and the KV settings cache. Each is listed in `NOTES.md` with the reason it was left out.
