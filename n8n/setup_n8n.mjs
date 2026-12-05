// Install the store workflows into a running n8n.
//
// Usage (n8n running, Shopify + Gemini settings in ../.env):
//   set N8N_EMAIL and N8N_PASSWORD (your n8n login), optional N8N_URL, then
//   node n8n/setup_n8n.mjs
//
// It creates the data tables, saves two credentials (Shopify app client ID + secret, Gemini key)
// encrypted inside n8n, writes the workflow files to n8n/workflows/ (no secrets in them),
// and imports + publishes the four workflows. Safe to run again: old copies are replaced.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildWorkflows, TABLES } from './workflows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
const fail = (m) => { console.error(`Setup stopped: ${m}`); process.exit(1); };

async function readEnv(file) {
  const env = {};
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

const env = await readEnv(path.join(HERE, '..', '.env'));
const { N8N_EMAIL, N8N_PASSWORD } = process.env;
if (!N8N_EMAIL || !N8N_PASSWORD) fail('set N8N_EMAIL and N8N_PASSWORD to your n8n login.');
for (const k of ['SHOPIFY_STORE', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET', 'GEMINI_API_KEY']) {
  if (!env[k]) fail(`${k} is empty in .env`);
}

// 1. Write the workflow files (placeholders only) so they can be imported by hand too.
const workflows = buildWorkflows();
await mkdir(path.join(HERE, 'workflows'), { recursive: true });
for (const [file, wf] of Object.entries(workflows)) {
  await writeFile(path.join(HERE, 'workflows', file), JSON.stringify(wf, null, 2) + '\n');
}
console.log(`Wrote ${Object.keys(workflows).length} workflow files to n8n/workflows/`);

// 2. Log in and make a short-lived API key.
let cookie = '';
async function call(method, url, body, apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-N8N-API-KEY'] = apiKey; else if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && !apiKey) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) fail(`${method} ${url} returned ${res.status}: ${(data.message || text).slice(0, 300)}`);
  return data.data !== undefined && !Array.isArray(data) && Object.keys(data).length === 1 ? data.data : data;
}
await call('POST', '/rest/login', { emailOrLdapLoginId: N8N_EMAIL, password: N8N_PASSWORD });
const scopes = await call('GET', '/rest/api-keys/scopes');
const key = await call('POST', '/rest/api-keys', { label: `store setup ${Date.now()}`, scopes, expiresAt: Date.now() + 3600e3 });
const apiKey = key.rawApiKey || key.apiKey;
if (!apiKey) fail('n8n did not return an API key.');
const api = (method, url, body) => call(method, `/api/v1${url}`, body, apiKey);

// 3. Data tables, referenced by ID.
const existingTables = (await api('GET', '/data-tables?limit=100')).data || [];
const tableIds = {};
for (const [name, cols] of Object.entries(TABLES)) {
  const found = existingTables.find((t) => t.name === name);
  tableIds[name] = found ? found.id : (await api('POST', '/data-tables', { name, columns: cols.map((c) => ({ name: c, type: 'string' })) })).id;
  console.log(`${found ? 'Table exists' : 'Created table'}: ${name}`);
}

// 4. Credentials, stored encrypted in n8n. Names are unique to this project so other workflows are untouched.
// A full run replaces them; a partial run (workflow names given) keeps them, because the other
// workflows still point at the current credential IDs.
const only = process.argv.slice(2);
async function replaceCredential(name, type, data) {
  const saved = await call('GET', '/rest/credentials');
  const mine = (Array.isArray(saved) ? saved : []).filter((c) => c.name === name && c.type === type);
  if (only.length && mine.length) return mine[0].id;
  for (const old of mine) {
    await api('DELETE', `/credentials/${old.id}`);
  }
  return (await api('POST', '/credentials', { name, type, data })).id;
}
const shopifyCred = await replaceCredential('Shopify store app', 'httpCustomAuth', {
  json: JSON.stringify({ body: { client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET } }),
});
const geminiCred = await replaceCredential('Gemini API (store)', 'googlePalmApi', {
  host: 'https://generativelanguage.googleapis.com', apiKey: env.GEMINI_API_KEY,
});
console.log(only.length ? 'Using the saved Shopify and Gemini credentials' : 'Saved the Shopify and Gemini credentials');

// 5. Import and publish.
// Optional args pick workflows by file name, e.g. `node n8n/setup_n8n.mjs daily` redeploys only the
// daily summary (redeploying resets a workflow's memory of what it already processed).
const existing = (await api('GET', '/workflows?limit=200')).data || [];
for (const [file, wf] of Object.entries(workflows)) {
  if (only.length && !only.some((o) => file.includes(o))) continue;
  let text = JSON.stringify(wf)
    .replaceAll('__SHOP__', env.SHOPIFY_STORE)
    .replaceAll('__API_VERSION__', env.SHOPIFY_API_VERSION || '2026-10')
    .replaceAll('__SHOPIFY_CREDENTIAL_ID__', shopifyCred)
    .replaceAll('__GEMINI_CREDENTIAL_ID__', geminiCred)
    .replaceAll('"Gemini API"', '"Gemini API (store)"')
    .replace(/__TABLE_ID:(\w+)__/g, (_, t) => tableIds[t]);
  if (env.SLACK_WEBHOOK_URL) text = text.replaceAll('__SLACK_WEBHOOK_URL__', env.SLACK_WEBHOOK_URL);
  const ready = JSON.parse(text);
  if (env.SLACK_WEBHOOK_URL) for (const n of ready.nodes) if (n.name.startsWith('Post to Slack')) delete n.disabled;

  for (const old of existing.filter((w) => w.name === ready.name)) {
    if (old.active) await api('POST', `/workflows/${old.id}/deactivate`);
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${BASE}/api/v1/workflows/${old.id}`, { method: 'DELETE', headers: { 'X-N8N-API-KEY': apiKey } });
      if (res.ok || res.status === 404) break;
      if (res.status !== 409 || attempt === 15) fail(`could not remove the old "${ready.name}" (${res.status}).`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const created = await api('POST', '/workflows', { name: ready.name, nodes: ready.nodes, connections: ready.connections, settings: ready.settings });
  await api('POST', `/workflows/${created.id}/activate`);
  console.log(`Live: ${ready.name}  ${BASE}/workflow/${created.id}`);
}

console.log(`
Run now links:
  ${BASE}/webhook/run-order-alerts
  ${BASE}/webhook/run-cart-followups?min_age=0
  ${BASE}/webhook/run-daily-summary?day=today
Chat assistant handoffs: set HANDOFF_WEBHOOK_URL=${BASE}/webhook/support-handoff in .env`);
