// Loads the ERP's data into the bundled app logic (dist/erp-core.mjs) and returns that logic.
// The app keeps each list under a "data:*" key (in the browser: localStorage, in the cloud: the kv_store table).
// Here a small in-memory localStorage stand-in is filled from either source, then the app's own loadAll() runs.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: k => { mem.delete(k); },
  key: i => [...mem.keys()][i] ?? null,
  get length() { return mem.size; },
};

let core = null;
async function getCore() {
  if (!core) core = await import(pathToFileURL(path.join(here, '../dist/erp-core.mjs')).href);
  return core;
}

// rows: { 'data:sales': [...], 'data:parties': [...], ... }
export async function loadErp(rows) {
  const c = await getCore();
  for (const k of [...mem.keys()]) if (k.startsWith('data:')) mem.delete(k);
  for (const [k, v] of Object.entries(rows)) if (k.startsWith('data:')) mem.set(k, JSON.stringify(v));
  c.state.loaded = false;                              // the app's loadAll() skips if it already ran once — force a real reload every time
  await c.loadAll();
  return c;
}

// Cloud: every data:* list for the owner, from the Supabase kv_store table (read-only call).
export async function fetchCloudRows({ url, serviceKey, userId }) {
  const q = `${url.replace(/\/$/, '')}/rest/v1/kv_store?select=user_id,key,value&key=like.data:%25${userId ? `&user_id=eq.${userId}` : ''}`;
  const res = await fetch(q, { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } });
  if (!res.ok) throw new Error(`cloud read failed: HTTP ${res.status}`);
  const rows = await res.json();
  const users = new Set(rows.map(r => r.user_id));
  if (users.size > 1) throw new Error('kv_store has more than one user — set OWNER_USER_ID in .env');
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}
