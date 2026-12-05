// Print the last run of each store workflow (with any error) and the newest rows of each table.
// Usage: set N8N_EMAIL and N8N_PASSWORD, then  node n8n/show_results.mjs [rows-per-table]

import { TABLES } from './workflows.mjs';

const BASE = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
const ROWS = Number(process.argv[2] || 3);
let cookie = '';
async function rest(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: body && JSON.stringify(body) });
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${url}: ${res.status} ${data.message || ''}`);
  return data.data ?? data;
}
await rest('POST', '/rest/login', { emailOrLdapLoginId: process.env.N8N_EMAIL, password: process.env.N8N_PASSWORD });
const key = await rest('POST', '/rest/api-keys', { label: `results ${Date.now()}`, scopes: await rest('GET', '/rest/api-keys/scopes'), expiresAt: Date.now() + 600e3 });
const api = async (url) => {
  const res = await fetch(`${BASE}/api/v1${url}`, { headers: { 'X-N8N-API-KEY': key.rawApiKey || key.apiKey } });
  return res.json();
};

const workflows = (await api('/workflows?limit=200')).data.filter((w) => w.name.startsWith('Shopify:'));
for (const w of workflows) {
  const ex = (await api(`/executions?workflowId=${w.id}&limit=1&includeData=true`)).data?.[0];
  if (!ex) { console.log(`\n${w.name}: no runs yet`); continue; }
  const err = ex.data?.resultData?.error;
  const runs = ex.data?.resultData?.runData || {};
  const counts = Object.entries(runs).map(([n, r]) => `${n}=${r[0]?.data?.main?.[0]?.length ?? 0}`).join(', ');
  console.log(`\n${w.name}: ${ex.status} at ${ex.startedAt}${err ? `\n  ERROR in ${err.node?.name}: ${err.message} ${err.description || ''}` : ''}\n  items: ${counts}`);
}

const tables = (await api('/data-tables?limit=100')).data.filter((t) => t.name in TABLES);
for (const t of tables) {
  const rows = (await api(`/data-tables/${t.id}/rows?limit=100`)).data || [];
  console.log(`\n== ${t.name} (${rows.length} rows) ==`);
  for (const r of rows.slice(-ROWS)) {
    const show = Object.fromEntries(TABLES[t.name].map((c) => [c, r[c]]).filter(([, v]) => v !== '' && v != null));
    console.log(JSON.stringify(show, null, 1));
  }
}
