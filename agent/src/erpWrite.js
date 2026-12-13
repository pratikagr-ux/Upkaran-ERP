// The agent's only writes into the ERP's own data: a new Sales Order (typed in WhatsApp "message yourself").
// Same rule as the app's devices: a save only goes through if the cloud copy is the one just read (compare-and-swap on
// updated_at); otherwise it reads again and retries. The app merges the new record in like one from another device.
import { toJson } from './json.js';

export function createErpWriter({ url, serviceKey, userId = null, fetchImpl = fetch }) {
  const R = String(url || '').replace(/\/$/, '') + '/rest/v1';
  const H = { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' };
  let uid = userId;
  async function owner() {
    if (uid) return uid;
    const rows = await (await fetchImpl(`${R}/kv_store?select=user_id&key=eq.data:parties&limit=2`, { headers: H })).json();
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('could not tell which ERP user to write to (set OWNER_USER_ID)');
    return (uid = rows[0].user_id);
  }
  // change(list) → the new list (or null to give up)
  async function update(key, change) {
    const u = await owner();
    for (let i = 0; i < 5; i++) {
      const res = await fetchImpl(`${R}/kv_store?select=value,updated_at&user_id=eq.${u}&key=eq.${encodeURIComponent(key)}`, { headers: H });
      const row = (await res.json())[0];
      const next = change(row ? row.value : []);
      if (!next) return false;
      const ts = new Date().toISOString();
      const w = row
        ? await fetchImpl(`${R}/kv_store?user_id=eq.${u}&key=eq.${encodeURIComponent(key)}&updated_at=eq.${encodeURIComponent(row.updated_at)}`, { method: 'PATCH', headers: { ...H, Prefer: 'return=representation' }, body: toJson({ value: next, updated_at: ts, origin_id: 'agent' }) })
        : await fetchImpl(`${R}/kv_store`, { method: 'POST', headers: { ...H, Prefer: 'return=representation' }, body: toJson({ user_id: u, key, value: next, updated_at: ts, origin_id: 'agent' }) });
      if (!w.ok) throw new Error('the ERP refused the save: ' + (await w.text()).slice(0, 160));
      const out = await w.json();
      if (Array.isArray(out) && out.length) return true;
      await new Promise(r => setTimeout(r, 400 + Math.random() * 600));          // someone saved in between: read again
    }
    throw new Error('the ERP kept changing while saving — please try again');
  }
  return { addOrder: order => update('data:orders', list => [order, ...(Array.isArray(list) ? list : [])]), update };
}
