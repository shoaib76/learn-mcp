# Client file: Stockroom Inventory

> **What is still to do (by me, Shoaib).** Sections 2 and 3 (proposal and price) are written. Section 1 (discovery) needs a 30-minute interview with a real shop owner or a classmate playing one; the questions are ready below. If no real person is available, the bootcamp allows interviewing Claude as the domain expert, as long as each key claim is checked against a primary source and written as "AI expert, verified against [source]" (`docs/take-charge-of-your-own-learning.md`). Sections 4 and 5 are filled in after the live demo.

## 1. Discovery notes (30-minute interview)

**Who:** (name, business, city, how many staff, how many products) — to fill in
**Date:** — to fill in
**Interviewer:** Shoaib

Questions to ask, one at a time, writing their answer in their own words:

1. How do you track stock today (paper register, Excel, an app, memory)? Who updates it, and when?
2. When did you last run out of something that sells well? How did you find out, and what did it cost you?
3. How do you decide what to reorder, and how much? Who decides?
4. How do you place an order with a supplier (phone, WhatsApp, email)? Who has to agree before money is spent?
5. Has an order ever been placed twice, or forgotten? What happened?
6. What happens when a delivery arrives short or damaged?
7. How often do you count the shelves? Do the counts match the register?
8. Which numbers would you want to see every morning?
9. Who else needs to see the stock (a partner, an accountant)? Who must NOT see prices?
10. What do you pay today for software or for the time this takes? What would make a monthly fee worth it?

**What I heard (summary):** — to fill in after the interview
**Their three biggest pains, in their words:** — to fill in

## 2. Proposal (one page)

**The problem.** A small distributor or shop tracks stock in a register or a spreadsheet that is always a little out of date. Fast sellers run out before anyone notices, orders are placed by phone with no record of who agreed, and nobody knows which deliveries are late.

**What I will deliver.** Stockroom Inventory: the owner and staff run the stockroom by asking Claude or ChatGPT in plain words, and the right screen appears in the chat.

- **Stock:** "what is low?" shows a stock table; "we sold 12 packs" or "I counted 64 bottles" updates it. Stock can never go below zero, and every change is kept in a history.
- **Reordering:** a reorder form suggests what to order and how much, from each product's reorder point and what is already on order; one order per supplier.
- **Approvals:** staff make purchase orders; only a manager approves them (or orders under a limit the owner sets go through by themselves). Waiting orders get a daily reminder and expire after 4 days. If the person who made the order leaves the company, or the approver stops being a manager, the order is not sent.
- **Deliveries:** "the delivery arrived, 70 of the 80" books it in and updates the stock. Late deliveries get a reminder and show on the dashboard.
- **Dashboard:** "how is our stock?" shows the stock value, low and out-of-stock products, late deliveries and the day's work.
- **A draft order** that staff build over a day of checking shelves, then send for approval.
- **Safe and private:** each business sees only its own data; staff cannot approve, change suppliers or see members; risky actions (removing a person, cancelling an order, clearing a draft) ask the person to type a word first.

**Out of scope** (can be quoted later):

- Sending the order email to the supplier automatically (the order card shows the text; a person sends it).
- Barcode scanning, point-of-sale integration, accounting or tax invoices.
- More than one warehouse or branch per company.
- Importing an existing spreadsheet (I load the products by hand with the owner for the first setup).
- Listing in the Claude or ChatGPT app directories.

**Timeline.** Setup in one session: create the company, invite staff, load suppliers and products with their reorder points. Two weeks of use, then a review.

## 3. Price, and the costs behind it

**Price: Team plan, USD 49 a month** (Free for one person up to 300 requests a month; Business USD 149 for 10+ staff). Setup session included in the first month.

**My running costs** (checked on 2026-12-12 on the providers' pricing pages; prices change, so I check them again before each quote):

| Cost | Monthly | Notes |
| --- | --- | --- |
| Cloudflare Workers Paid | USD 5 (shared by all customers) | Includes 10 million requests, Durable Objects and Workflows allowances; one customer uses a tiny part |
| Neon Postgres (Launch, pay as you go) | about USD 3 to 10 (shared) | About USD 0.106 per compute hour; the database sleeps after 5 idle minutes; storage USD 0.35 per GB-month |
| Stripe | 2.9% + 30 cents of each payment (card rate for most countries; check the local rate) | About USD 1.72 on USD 49 |
| My time: support and updates | about 1 hour a month per customer | The real cost |

With 10 customers the hosting is about USD 1 to 2 per customer a month, so almost all of the USD 49 pays for my time and the value delivered. **Why USD 49:** one avoided stock-out of a fast seller, or one order not placed twice, is worth more than that to a shop; and it is below what a part-time clerk costs for the same counting and chasing. (Check this against the interview's answer to question 10.)

## 4. Demo notes and feedback

**Date of demo:** — to fill in
**What I showed:** the 3-minute demo script in `NOTES.md`
**Their feedback, in their words:** — to fill in
**What I changed after it:** — to fill in

## 5. Acceptance tests (in the client's words)

Drafts, to be rewritten in the client's own words at the demo, then tried by them and marked.

| # | Test | Result |
| --- | --- | --- |
| A1 | "When I ask what is running low, I see every product I need to reorder, and the numbers match my shelf." | not tried yet |
| A2 | "My staff can make an order, but it is not sent until I approve it." | not tried yet |
| A3 | "When a delivery comes in short, I can say how many came, and the stock shows the right number." | not tried yet |
| A4 | "Every morning I can see which deliveries are late without asking anyone." | not tried yet |
| A5 | "Another shop using Stockroom can never see my products, prices or suppliers." | not tried yet |
