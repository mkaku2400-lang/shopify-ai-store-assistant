# Shopify AI Store Assistant

A chat assistant for a Shopify store that answers from **live store data**: product prices and stock, order status with tracking, and store policies. Refunds, returns and complaints go to a person, with a ready-made ticket.

Built and tested on a Shopify dev store ("Peak and Pine Outfitters") with fictional products, customers and orders.

## What it does

| Customer asks | What happens |
|---|---|
| "Is the Oxygen board in stock?" | Searches the Shopify catalog and answers with the real price and stock |
| "Where is my order #1003?" | Asks for the order email, checks it matches, then gives carrier, tracking number and ship date |
| Wrong email for an order | Same "couldn't find an order with that number and email" answer, so nobody can probe other people's orders |
| "What size board for 160 lb?" / "How long is shipping?" | Answers from the store's policy file only |
| "I want a refund" | Collects name and email, then logs a ticket for the team (and can post it to n8n, Slack or a helpdesk) |
| Off-topic or "ignore your rules" | Polite one-line refusal |

## How it works

```
customer message
   -> AI step 1: what do they want? (intent, product words, order number, email)
   -> the server runs the real Shopify Admin API lookups
   -> AI step 2: write the reply using only those facts + store_policies.md
   -> handoff? log to data/handoffs.jsonl and POST to HANDOFF_WEBHOOK_URL
```

The AI never talks to Shopify directly and never sees an order unless the order number and email match. Prices, stock and tracking numbers always come from the store, not from the model.

## n8n automations

Four workflows in `n8n/`, installed by one script. They read the store through the same Shopify app (client ID and secret kept as an encrypted n8n credential, never in the workflow files).

| Workflow | When | What it does |
|---|---|---|
| New order alert | every 5 minutes | One alert per new order with total, items and where it ships. Flags high value ($500+), first order from a customer, shipping outside the US, unpaid. Skips cancelled orders and never alerts twice. |
| Abandoned cart follow-up | every hour | Carts left 1 to 48 hours ago with an email: Gemini writes a short reminder email that names the items, never invents discounts, and gets the recovery link added. Saved as a **draft for review**, nothing is sent automatically. |
| Daily sales summary | 8:00 every morning | Yesterday's orders, revenue, average order, cancellations, top products, orders waiting to ship and any waiting over 2 days, plus a 3 to 5 sentence note from Gemini using only those numbers. |
| Support handoff inbox | when the chat hands off | Receives the chat assistant's ticket (name, email, order, reason, summary, transcript) and files it as an open ticket. |

Results go to n8n data tables (`order_alerts`, `cart_followups`, `daily_summaries`, `support_tickets`). Each workflow also has a Slack step, switched off until `SLACK_WEBHOOK_URL` is set; it can be swapped for email, Google Sheets or a helpdesk.

Example results from the dev store:

- Alert: *New order #1007: $699.95 from Sophia Turner (Toronto, ON, CA). 1 x The Complete Snowboard. Note: high value, first order from this customer, ships outside the US.*
- Summary: *Dec 4 brought 5 orders with a total revenue of $4707.75. There was 1 cancelled order. Top selling products included The Videographer Snowboard, The Minimal Snowboard, and The Collection Snowboard: Hydrogen.*

Install (n8n running, `.env` filled in):

```
$env:N8N_EMAIL="your n8n login"; $env:N8N_PASSWORD="your n8n password"
node n8n/setup_n8n.mjs            # all four; add a name (e.g. daily) to redeploy just one
node n8n/show_results.mjs         # last run of each workflow + newest table rows
```

Each workflow also has a "Run now" link for testing: `/webhook/run-order-alerts`, `/webhook/run-cart-followups?min_age=0`, `/webhook/run-daily-summary?day=2026-12-04`.

## Files

- `assistant/shopify.py` - Admin GraphQL client (client-credentials token, auto refresh, retries on throttling)
- `assistant/store.py` - product search and verified order lookup
- `assistant/brain.py` - the two AI calls with JSON-schema output (Gemini or OpenAI)
- `assistant/chat.py` - one chat turn, handoff tickets and webhook
- `server.py` + `static/index.html` - FastAPI chat API and a demo storefront with a chat widget
- `knowledge/store_policies.md` - shipping, returns, sizing, contact (edit this per store)
- `scripts/seed_store.py` - creates test orders (shipped, processing, cancelled)
- `scripts/try_chat.py` - scripted test conversations against the live store
- `n8n/workflows.mjs` - the four n8n workflows, defined in code; `n8n/workflows/*.json` - the same, ready for "Import from file"
- `n8n/setup_n8n.mjs` - creates tables and credentials, imports and publishes the workflows

## Run it

1. Shopify Dev Dashboard: create an app, install it on the store with `read_products`, `read_orders`, `read_customers` (plus `write_orders` and `write_fulfillments` only if you run the seed script). Under protected customer data, request name, email and address access.
2. Copy `.env.example` to `.env` and fill in the store domain, client ID, client secret and an AI key.
3. Install and start:

```
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python scripts\seed_store.py      # optional, test data
.venv\Scripts\uvicorn server:app --port 8009
```

Open http://localhost:8009 and use the chat button.

## Tested conversations

`python scripts/try_chat.py` runs: shipped order, wrong email, processing order, cancelled order, product in stock, product out of stock, sizing question, refund handoff, off-topic. All pass against the dev store.

## Adapting it to a real store

Swap the store domain and app credentials, rewrite `store_policies.md`, and point `HANDOFF_WEBHOOK_URL` at the team's n8n flow, Slack or helpdesk. The chat widget can be embedded in a Shopify theme as a small script that calls `/api/chat`.
