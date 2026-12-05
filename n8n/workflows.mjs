// The four n8n workflows for the store, built in code so they stay readable and easy to change.
// setup_n8n.mjs exports them to n8n/workflows/*.json (with placeholders) and deploys them.
//
// Placeholders filled in at deploy time:
//   __SHOP__ / __API_VERSION__        Shopify store domain and Admin API version (.env)
//   __SHOPIFY_CREDENTIAL_ID__          n8n "Custom Auth" credential holding the app's client ID and secret
//   __GEMINI_CREDENTIAL_ID__           n8n Gemini credential
//   __TABLE_ID:<name>__                n8n data table IDs
//   __SLACK_WEBHOOK_URL__              optional; the Slack nodes ship disabled

import { randomUUID } from 'node:crypto';

const STORE_NAME = 'Peak and Pine Outfitters';
const TIMEZONE = 'America/Denver';
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

// ---------- node helpers ----------

let x = 0;
function node(name, type, typeVersion, parameters, extra = {}) {
  x += 240;
  return { id: randomUUID(), name, type, typeVersion, position: [x, extra.y ?? 300], parameters, ...extra, y: undefined };
}
const clean = (n) => { delete n.y; return n; };

const code = (name, js, extra) => node(name, 'n8n-nodes-base.code', 2, { jsCode: js.trim() }, extra);

const schedule = (name, interval) =>
  node(name, 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [interval] } }, { y: 200 });

const runNow = (name, path) =>
  ({ ...node(name, 'n8n-nodes-base.webhook', 2, { httpMethod: 'GET', path, responseMode: 'onReceived', options: {} }, { y: 420 }), webhookId: randomUUID(), position: [x, 420] });

const shopifyToken = () =>
  node('Get Shopify token', 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST',
    url: '=https://{{ $json.store }}/admin/oauth/access_token',
    authentication: 'genericCredentialType',
    genericAuthType: 'httpCustomAuth',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '{ "grant_type": "client_credentials" }',
    options: {},
  }, { credentials: { httpCustomAuth: { id: '__SHOPIFY_CREDENTIAL_ID__', name: 'Shopify store app' } } });

// GraphQL call; variables come from the settings node of each workflow.
const shopifyQuery = (name, query, settingsNode) =>
  node(name, 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST',
    url: `=https://{{ $('${settingsNode}').first().json.store }}/admin/api/{{ $('${settingsNode}').first().json.apiVersion }}/graphql.json`,
    sendHeaders: true,
    headerParameters: { parameters: [{ name: 'X-Shopify-Access-Token', value: '={{ $json.access_token }}' }] },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: `={{ JSON.stringify({ query: ${JSON.stringify(query)}, variables: $('${settingsNode}').first().json.variables }) }}`,
    options: {},
  });

// Gemini with a JSON schema, one call per input item. The item must carry `prompt`.
const gemini = (name, system, schema) =>
  node(name, 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST',
    url: `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    authentication: 'predefinedCredentialType',
    nodeCredentialType: 'googlePalmApi',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: `={{ JSON.stringify({ systemInstruction: { parts: [{ text: ${JSON.stringify(system)} }] }, contents: [{ role: 'user', parts: [{ text: $json.prompt }] }], generationConfig: { temperature: 0.3, responseMimeType: 'application/json', responseJsonSchema: ${JSON.stringify(schema).replaceAll('}}', '} }')} } }) }}`,
    // (n8n would read a "}}" inside the schema as the end of the expression.)
    options: { batching: { batch: { batchSize: 1, batchInterval: 1500 } } },
  }, { credentials: { googlePalmApi: { id: '__GEMINI_CREDENTIAL_ID__', name: 'Gemini API' } }, retryOnFail: true, maxTries: 3, waitBetweenTries: 3000 });

const saveTo = (name, table) =>
  node(name, 'n8n-nodes-base.dataTable', 1, {
    dataTableId: { __rl: true, mode: 'id', value: `__TABLE_ID:${table}__`, cachedResultName: table },
    columns: { mappingMode: 'autoMapInputData', value: {} },
    options: {},
  });

const slack = (textExpr) =>
  node('Post to Slack (turn on and add your webhook)', 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST',
    url: '__SLACK_WEBHOOK_URL__',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: `={{ JSON.stringify({ text: ${textExpr} }) }}`,
    options: {},
  }, { disabled: true });

function workflow(name, chain, extraTriggers = []) {
  // chain: [trigger, ...nodes] connected in order; extraTriggers connect to chain[1].
  const nodes = [...chain, ...extraTriggers].map(clean);
  const connections = {};
  const link = (from, to) => { connections[from.name] = { main: [[{ node: to.name, type: 'main', index: 0 }]] }; };
  for (let i = 0; i < chain.length - 1; i++) link(chain[i], chain[i + 1]);
  for (const t of extraTriggers) link(t, chain[1]);
  x = 0;
  return { name, nodes, connections, settings: { executionOrder: 'v1', timezone: TIMEZONE } };
}

const SETTINGS_HEAD = `const store = '__SHOP__';\nconst apiVersion = '__API_VERSION__';`;
const SHOPIFY_ERRORS = `if (res.errors) throw new Error('Shopify returned: ' + JSON.stringify(res.errors).slice(0, 300));`;

// ---------- 1. New order alert ----------

function newOrderAlert() {
  const trigger = schedule('Every 5 minutes', { field: 'minutes', minutesInterval: 5 });
  const run = runNow('Run now (GET /webhook/run-order-alerts)', 'run-order-alerts');
  const settings = code('Settings and time window', `
${SETTINGS_HEAD}
// Look back to the last check (2 minutes of overlap, duplicates are skipped below).
// The first run looks back 24 hours.
const state = $getWorkflowStaticData('global');
const now = new Date();
const since = state.lastCheck
  ? new Date(new Date(state.lastCheck).getTime() - 2 * 60e3).toISOString()
  : new Date(now.getTime() - 24 * 3600e3).toISOString();
return [{ json: { store, apiVersion, checkedAt: now.toISOString(), variables: { q: \`created_at:>='\${since}'\` } } }];
`);
  const token = shopifyToken();
  const fetchOrders = shopifyQuery('Fetch new orders', `query($q: String!) {
  orders(first: 50, query: $q, sortKey: CREATED_AT) { nodes {
    id name createdAt email cancelledAt displayFinancialStatus
    totalPriceSet { shopMoney { amount currencyCode } }
    customer { firstName lastName numberOfOrders }
    shippingAddress { city provinceCode countryCodeV2 }
    lineItems(first: 20) { nodes { title quantity } }
  } }
}`, 'Settings and time window');
  const build = code('Build one alert per new order', `
const s = $('Settings and time window').first().json;
const res = $input.first().json;
${SHOPIFY_ERRORS}
const state = $getWorkflowStaticData('global');
const seen = new Set(state.seen || []);
const fresh = res.data.orders.nodes.filter((o) => !seen.has(o.id) && !o.cancelledAt);
state.seen = [...seen, ...res.data.orders.nodes.map((o) => o.id)].slice(-1000);
state.lastCheck = s.checkedAt;

const HIGH_VALUE = 500;
return fresh.map((o) => {
  const money = o.totalPriceSet.shopMoney;
  const total = Number(money.amount);
  const name = [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(' ') || 'Guest';
  const a = o.shippingAddress || {};
  const shipTo = [a.city, a.provinceCode, a.countryCodeV2].filter(Boolean).join(', ');
  const items = o.lineItems.nodes.map((li) => \`\${li.quantity} x \${li.title}\`).join('; ');
  const flags = [];
  if (total >= HIGH_VALUE) flags.push('high value');
  if (String(o.customer?.numberOfOrders) === '1') flags.push('first order from this customer');
  if (a.countryCodeV2 && a.countryCodeV2 !== 'US') flags.push('ships outside the US');
  if (o.displayFinancialStatus !== 'PAID') flags.push('payment ' + o.displayFinancialStatus.toLowerCase());
  const text = \`New order \${o.name}: $\${total.toFixed(2)} from \${name}\${shipTo ? ' (' + shipTo + ')' : ''}. \${items}.\` +
    (flags.length ? ' Note: ' + flags.join(', ') + '.' : '');
  return { json: {
    created_at: o.createdAt, order: o.name, customer: name, email: o.email || '', total: \`\${total.toFixed(2)} \${money.currencyCode}\`,
    items, ship_to: shipTo, flags: flags.join(', '), alert_text: text,
  } };
});
`);
  const save = saveTo('Save to order_alerts table', 'order_alerts');
  const post = slack('$json.alert_text');
  return workflow('Shopify: new order alert', [trigger, settings, token, fetchOrders, build, save, post], [run]);
}

// ---------- 2. Abandoned cart follow-up drafts ----------

function abandonedCart() {
  const trigger = schedule('Every hour', { field: 'hours', hoursInterval: 1 });
  const run = runNow('Run now (GET /webhook/run-cart-followups?min_age=0)', 'run-cart-followups');
  const settings = code('Settings and time window', `
${SETTINGS_HEAD}
// Carts left between 48 hours and MIN_AGE minutes ago. "Run now" can pass ?min_age=0 for testing.
const query = $input.first().json.query || {};
const minAgeMinutes = query.min_age !== undefined ? Number(query.min_age) : 60;
const since = new Date(Date.now() - 48 * 3600e3).toISOString();
// ?sample=1 adds one fictional cart, to test the email step when the store has no abandoned checkouts.
const sample = query.sample === '1';
return [{ json: { store, apiVersion, minAgeMinutes, sample, variables: { q: \`created_at:>='\${since}'\` } } }];
`);
  const token = shopifyToken();
  const fetchCarts = shopifyQuery('Fetch abandoned checkouts', `query($q: String!) {
  abandonedCheckouts(first: 50, query: $q, sortKey: CREATED_AT, reverse: true) { nodes {
    id name createdAt completedAt abandonedCheckoutUrl
    customer { firstName defaultEmailAddress { emailAddress } }
    totalPriceSet { shopMoney { amount currencyCode } }
    lineItems(first: 10) { nodes { title variantTitle quantity } }
  } }
}`, 'Settings and time window');
  const pick = code('Pick carts to follow up', `
const s = $('Settings and time window').first().json;
const res = $input.first().json;
${SHOPIFY_ERRORS}
const state = $getWorkflowStaticData('global');
const done = new Set(state.drafted || []);
const cutoff = Date.now() - s.minAgeMinutes * 60e3;
const nodes = [...res.data.abandonedCheckouts.nodes];
if (s.sample) nodes.push({
  id: 'sample-' + Date.now(), name: 'SAMPLE', createdAt: new Date(Date.now() - 3 * 3600e3).toISOString(), completedAt: null,
  abandonedCheckoutUrl: 'https://' + s.store + '/checkouts/sample',
  customer: { firstName: 'Jake', defaultEmailAddress: { emailAddress: 'jake.miller@example.com' } },
  totalPriceSet: { shopMoney: { amount: '724.90', currencyCode: 'USD' } },
  lineItems: { nodes: [
    { title: 'The Complete Snowboard', variantTitle: 'Powder', quantity: 1 },
    { title: 'Selling Plans Ski Wax', variantTitle: 'Selling Plans Ski Wax', quantity: 1 },
  ] },
});
const carts = nodes.filter((c) =>
  !c.completedAt && !done.has(c.id) && new Date(c.createdAt).getTime() <= cutoff &&
  c.customer?.defaultEmailAddress?.emailAddress && c.lineItems.nodes.length);
state.drafted = [...done, ...carts.map((c) => c.id)].slice(-1000);

return carts.map((c) => {
  const total = Number(c.totalPriceSet.shopMoney.amount);
  const items = c.lineItems.nodes.map((li) => \`\${li.quantity} x \${li.title}\${li.variantTitle && !['Default Title', li.title].includes(li.variantTitle) ? ' (' + li.variantTitle + ')' : ''}\`);
  const facts = {
    store: '${STORE_NAME}',
    first_name: c.customer.firstName || '',
    items,
    cart_total: '$' + total.toFixed(2),
    free_standard_shipping: total > 100,
    support_email: 'support@peakandpine.example',
  };
  return { json: {
    checkout: c.name, created_at: c.createdAt, first_name: facts.first_name,
    email: c.customer.defaultEmailAddress.emailAddress, cart_total: facts.cart_total,
    items: items.join('; '), recovery_url: c.abandonedCheckoutUrl,
    prompt: 'Write the follow-up email for this cart. FACTS: ' + JSON.stringify(facts),
  } };
});
`);
  const write = gemini('Write the follow-up email (Gemini)',
    'You write short, friendly cart reminder emails for an outdoor gear shop. Use only the FACTS. ' +
    'Mention the items by name. If free_standard_shipping is true you may say standard shipping is free; otherwise say nothing about shipping cost. ' +
    'Never invent discounts, deadlines, stock levels or prices. Offer help with sizing via the support email. ' +
    'Body: 50 to 100 words, plain text, no emojis, start with "Hi <first_name>," (or "Hi there," if no name), ' +
    'do not include any link (it is added after your text), end with "The Peak and Pine team". Subject: under 60 characters, no clickbait.',
    { type: 'object', properties: { subject: { type: 'string' }, body: { type: 'string' } }, required: ['subject', 'body'] });
  const build = code('Build the draft record', `
const carts = $('Pick carts to follow up').all();
return $input.all().map((item, i) => {
  const c = carts[i].json;
  const text = item.json.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  let draft;
  try { draft = JSON.parse(text); } catch { draft = {}; }
  const body = (draft.body || '').trim();
  return { json: {
    created_at: c.created_at, checkout: c.checkout, first_name: c.first_name, email: c.email,
    cart_total: c.cart_total, items: c.items, recovery_url: c.recovery_url,
    subject: (draft.subject || 'You left something in your cart').trim(),
    body: body ? body.replace(/\\n*The Peak and Pine team\\s*$/, '') + '\\n\\nFinish your order here: ' + c.recovery_url + '\\n\\nThe Peak and Pine team' : '',
    status: c.checkout === 'SAMPLE' ? 'sample test, do not send' : body ? 'draft, review before sending' : 'AI draft failed, write by hand',
  } };
});
`);
  const save = saveTo('Save to cart_followups table', 'cart_followups');
  return workflow('Shopify: abandoned cart follow-up drafts', [trigger, settings, token, fetchCarts, pick, write, build, save], [run]);
}

// ---------- 3. Daily sales summary ----------

function dailySummary() {
  const trigger = schedule('Every day at 8:00', { field: 'days', daysInterval: 1, triggerAtHour: 8, triggerAtMinute: 0 });
  const run = runNow('Run now (GET /webhook/run-daily-summary?day=today)', 'run-daily-summary');
  const settings = code('Settings and day', `
${SETTINGS_HEAD}
// Default: yesterday in the store's time zone. "Run now" can pass ?day=today or ?day=2026-12-05.
const zone = '${TIMEZONE}';
const query = $input.first().json.query || {};
const today = DateTime.now().setZone(zone).startOf('day');
let start = today.minus({ days: 1 });
if (query.day === 'today') start = today;
else if (/^\\d{4}-\\d{2}-\\d{2}$/.test(query.day || '')) start = DateTime.fromISO(query.day, { zone });
const end = start.plus({ days: 1 });
const iso = (d) => d.toUTC().toISO({ suppressMilliseconds: true });
return [{ json: { store, apiVersion, day: start.toISODate(), variables: {
  day: \`created_at:>='\${iso(start)}' AND created_at:<'\${iso(end)}'\`,
  open: "fulfillment_status:unfulfilled AND status:open",
} } }];
`);
  const token = shopifyToken();
  const fetchOrders = shopifyQuery('Fetch the day\'s orders', `query($day: String!, $open: String!) {
  day: orders(first: 250, query: $day) { nodes {
    name cancelledAt totalPriceSet { shopMoney { amount } }
    lineItems(first: 20) { nodes { title quantity } }
  } }
  open: orders(first: 100, query: $open, sortKey: CREATED_AT) { nodes { name createdAt } }
}`, 'Settings and day');
  const numbers = code('Work out the numbers', `
const s = $('Settings and day').first().json;
const res = $input.first().json;
${SHOPIFY_ERRORS}
const orders = res.data.day.nodes;
const live = orders.filter((o) => !o.cancelledAt);
const revenue = live.reduce((sum, o) => sum + Number(o.totalPriceSet.shopMoney.amount), 0);
const qty = {};
for (const o of live) for (const li of o.lineItems.nodes) qty[li.title] = (qty[li.title] || 0) + li.quantity;
const top = Object.entries(qty).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, q]) => \`\${t} (\${q})\`);
const twoDaysAgo = Date.now() - 2 * 24 * 3600e3;
const open = res.data.open.nodes;
const late = open.filter((o) => new Date(o.createdAt).getTime() < twoDaysAgo).map((o) => o.name);
const facts = {
  day: s.day, orders: live.length, cancelled: orders.length - live.length,
  revenue: '$' + revenue.toFixed(2), average_order: live.length ? '$' + (revenue / live.length).toFixed(2) : '$0.00',
  top_products: top, waiting_to_ship: open.length, waiting_more_than_2_days: late,
};
return [{ json: { ...facts, prompt: 'FACTS: ' + JSON.stringify(facts) } }];
`);
  const write = gemini('Write the summary (Gemini)',
    'You write the morning sales note for the owner of a small online store. Use only the FACTS, with the exact numbers. ' +
    '3 to 5 short sentences, plain text, no headings, bullets or emojis. Start with the date (FACTS.day, written like "Dec 4"), then orders and revenue. Never say "yesterday" or "today". ' +
    'If waiting_more_than_2_days is not empty, say those orders need shipping today, by number. If there were no orders, say so plainly. No advice beyond the facts.',
    { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] });
  const build = code('Build the summary record', `
const f = $('Work out the numbers').first().json;
const text = $input.first().json.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
let summary = '';
try { summary = JSON.parse(text).summary || ''; } catch {}
if (!summary) summary = \`\${f.day}: \${f.orders} orders, \${f.revenue} revenue, \${f.waiting_to_ship} waiting to ship.\`;
return [{ json: {
  day: f.day, orders: String(f.orders), revenue: f.revenue, average_order: f.average_order, cancelled: String(f.cancelled),
  top_products: f.top_products.join('; '), waiting_to_ship: String(f.waiting_to_ship),
  late_orders: f.waiting_more_than_2_days.join(', '), summary,
} }];
`);
  const save = saveTo('Save to daily_summaries table', 'daily_summaries');
  const post = slack('$json.summary');
  return workflow('Shopify: daily sales summary', [trigger, settings, token, fetchOrders, numbers, write, build, save, post], [run]);
}

// ---------- 4. Support handoff inbox (tickets from the chat assistant) ----------

function handoffInbox() {
  const hook = { ...node('Ticket from the chat assistant (POST /webhook/support-handoff)', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'support-handoff', responseMode: 'onReceived', options: {} }), webhookId: randomUUID() };
  const build = code('Build the ticket', `
const t = $input.first().json.body || {};
const cut = (v, n) => String(v ?? '').slice(0, n);
const transcript = (Array.isArray(t.transcript) ? t.transcript : [])
  .map((m) => (m.role === 'user' ? 'Customer: ' : 'Assistant: ') + cut(m.content, 1000)).join('\\n');
return [{ json: {
  received_at: cut(t.time, 40) || new Date().toISOString(),
  customer_name: cut(t.customer_name, 120), customer_email: cut(t.customer_email, 200),
  order: cut(t.order, 20), reason: cut(t.reason, 200), summary: cut(t.summary, 1000),
  transcript: cut(transcript, 8000), status: 'open',
} }];
`);
  const save = saveTo('Save to support_tickets table', 'support_tickets');
  const post = slack("'New support ticket: ' + $json.summary + ' (' + $json.customer_email + ')'");
  return workflow('Shopify: support handoff inbox', [hook, build, save, post]);
}

export const TABLES = {
  order_alerts: ['created_at', 'order', 'customer', 'email', 'total', 'items', 'ship_to', 'flags', 'alert_text'],
  cart_followups: ['created_at', 'checkout', 'first_name', 'email', 'cart_total', 'items', 'recovery_url', 'subject', 'body', 'status'],
  daily_summaries: ['day', 'orders', 'revenue', 'average_order', 'cancelled', 'top_products', 'waiting_to_ship', 'late_orders', 'summary'],
  support_tickets: ['received_at', 'customer_name', 'customer_email', 'order', 'reason', 'summary', 'transcript', 'status'],
};

export function buildWorkflows() {
  return {
    'new_order_alert.json': newOrderAlert(),
    'abandoned_cart_followup.json': abandonedCart(),
    'daily_sales_summary.json': dailySummary(),
    'support_handoff_inbox.json': handoffInbox(),
  };
}
