// Rolling cloud backups — the safety net underneath the sync layer.
//
// Even with safe merging (db.js), data can still be lost by a bug or a mistaken bulk
// delete, and the free Supabase plan has no backups of its own. So the app keeps its
// own, in the same kv_store table (keys starting "backup:", which normal sync ignores):
//
//   backup:h:YYYYMMDDHH   one per hour (rewritten while the hour lasts); kept for 3 days
//   backup:d:YYYYMMDD     the FIRST backup of each day (i.e. the morning state); kept 45 days
//
// Each holds a gzip+base64 copy of every `data:*` list on this device. A backup is never
// taken while a save is blocked, and an hourly slot is never overwritten by a clearly
// SMALLER copy — so a bad state can't replace the good backup from earlier in the hour.
//
// Restoring never has to wipe anything: "add back missing records" merges the backup's
// records into the current data and keeps everything entered since.
import { supabase } from './supabaseClient.js';
import { DB } from './db.js';
import { recordCount, missingRecords, mergeAdditive } from './syncMerge.js';

const TABLE = 'kv_store';
const HOURLY = 'backup:h:';
const DAILY = 'backup:d:';
const SKIP_KEYS = new Set(['data:sourcingPhotos']);   // large image data — not worth backing up here
const MAX_KEY_CHARS = 3 * 1024 * 1024;
const KEEP_HOURLY_MS = 3 * 24 * 3600 * 1000;
const KEEP_DAILY_MS = 45 * 24 * 3600 * 1000;
const SIG_KEY = '__lastBackupSig';

export const KEY_LABELS = {
  'data:sales': 'Sales', 'data:payments': 'Customer receipts', 'data:purchases': 'Purchases',
  'data:supplierPayments': 'Supplier payments', 'data:txns': 'Accounts entries', 'data:parties': 'Parties',
  'data:items': 'Items & stock', 'data:orders': 'Sales orders', 'data:followups': 'Follow-ups',
  'data:freightCharges': 'Freight charges', 'data:stockAdjustments': 'Stock adjustments',
  'data:stockReconciliations': 'Stock reconciliations', 'data:supplierReconciliations': 'Supplier reconciliations',
  'data:users': 'Team members', 'data:repairExpenses': 'Repair expenses',
};
export const labelFor = key => KEY_LABELS[key] || key.replace(/^data:/, '');

// ── helpers ──────────────────────────────────────────────────────────────────
function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  const s = atob(b64); const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
async function pack(text) {
  if (typeof CompressionStream === 'undefined') return { gz: false, payload: text };
  const cs = new CompressionStream('gzip');
  const w = cs.writable.getWriter(); w.write(new TextEncoder().encode(text)); w.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return { gz: true, payload: toB64(new Uint8Array(buf)) };
}
async function unpack(v) {
  if (!v.gz) return v.payload;
  const ds = new DecompressionStream('gzip');
  const w = ds.writable.getWriter(); w.write(fromB64(v.payload)); w.close();
  return await new Response(ds.readable).text();
}
function fnv(str, h = 2166136261) {
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const pad = (n, w = 2) => String(n).padStart(w, '0');
function stamp(d, kind) {
  const base = d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
  return kind === 'h' ? base + pad(d.getUTCHours()) : base;
}
function stampToDate(s) {
  const y = +s.slice(0, 4), mo = +s.slice(4, 6) - 1, d = +s.slice(6, 8), h = s.length >= 10 ? +s.slice(8, 10) : 0;
  return new Date(Date.UTC(y, mo, d, h));
}
function totalRecords(counts) {
  return Object.values(counts || {}).reduce((s, n) => s + (typeof n === 'number' ? n : 0), 0);
}

// Everything this device holds under data:* (parsed), plus counts and a change signature.
function collect() {
  const data = {}, counts = {}, skipped = [];
  let sig = 2166136261;
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('data:')) keys.push(k); }
  keys.sort();
  for (const k of keys) {
    const raw = localStorage.getItem(k);
    if (SKIP_KEYS.has(k) || raw == null || raw.length > MAX_KEY_CHARS) { skipped.push(k); continue; }
    let v; try { v = JSON.parse(raw); } catch { continue; }
    data[k] = v; counts[k] = recordCount(v);
    sig = fnv(raw, fnv(k, sig));
  }
  return { data, counts, skipped, sig: String(sig) };
}

async function userId() {
  const s = await DB.getSession();
  return s?.user?.id || null;
}

// ── taking a backup ──────────────────────────────────────────────────────────
export async function runBackup({ force = false } = {}) {
  if (!supabase) return { skipped: 'cloud sync is not configured' };
  const uid = await userId();
  if (!uid) return { skipped: 'not signed in' };
  if (DB.getSyncStatus().blocked.length) return { skipped: 'a save is blocked — not backing up a questionable state' };
  const { data, counts, skipped, sig } = collect();
  if (!Object.keys(data).length) return { skipped: 'nothing to back up' };
  let last = null; try { last = localStorage.getItem(SIG_KEY); } catch {}
  if (!force && last === sig) return { skipped: 'unchanged since the last backup' };

  const now = new Date();
  const hourKey = HOURLY + stamp(now, 'h');
  const dayKey = DAILY + stamp(now, 'd');

  // Never replace this hour's backup with a clearly smaller copy.
  const { data: existing, error: e1 } = await supabase.from(TABLE).select('counts:value->counts').eq('user_id', uid).eq('key', hourKey).maybeSingle();
  if (e1) throw e1;
  const smaller = existing && totalRecords(existing.counts) > totalRecords(counts) * 1.05;

  const body = JSON.stringify(data);
  const packed = await pack(body);
  const value = { v: 1, at: now.toISOString(), counts, skipped, bytes: body.length, gz: packed.gz, payload: packed.payload };
  const rows = [];
  if (!smaller) rows.push({ user_id: uid, key: hourKey, value, updated_at: now.toISOString() });
  const { data: dayRow, error: e2 } = await supabase.from(TABLE).select('key').eq('user_id', uid).eq('key', dayKey).maybeSingle();
  if (e2) throw e2;
  if (!dayRow) rows.push({ user_id: uid, key: dayKey, value, updated_at: now.toISOString() });
  for (const row of rows) {
    const { error } = await supabase.from(TABLE).upsert(row);
    if (error) throw error;
  }
  try { localStorage.setItem(SIG_KEY, sig); } catch {}
  await pruneBackups(uid, now).catch(() => {});
  return { ok: true, wrote: rows.map(r => r.key), keptEarlier: !!smaller };
}

async function pruneBackups(uid, now) {
  const { data, error } = await supabase.from(TABLE).select('key').eq('user_id', uid).like('key', 'backup:%');
  if (error) throw error;
  for (const { key } of (data || [])) {
    const isH = key.startsWith(HOURLY), isD = key.startsWith(DAILY);
    if (!isH && !isD) continue;
    const at = stampToDate(key.slice(isH ? HOURLY.length : DAILY.length));
    const age = now.getTime() - at.getTime();
    if ((isH && age > KEEP_HOURLY_MS) || (isD && age > KEEP_DAILY_MS)) {
      await supabase.from(TABLE).delete().eq('user_id', uid).eq('key', key);
    }
  }
}

let started = false;
// Call once after sign-in/boot. First backup shortly after start, then every hour (only writes if data changed).
export function startBackups() {
  if (started || !supabase || typeof window === 'undefined') return;
  started = true;
  const tick = () => runBackup().catch(e => console.warn('[backup] failed:', e?.message || e));
  setTimeout(tick, 20000);
  setInterval(tick, 60 * 60 * 1000);
}

// ── listing / reading / comparing ────────────────────────────────────────────
export async function listBackups() {
  if (!supabase) return [];
  const uid = await userId();
  if (!uid) throw new Error('not signed in to the cloud on this device — backups can only be listed when signed in');
  const { data, error } = await supabase.from(TABLE)
    .select('key,updated_at,counts:value->counts,bytes:value->bytes')
    .eq('user_id', uid).like('key', 'backup:%').order('updated_at', { ascending: false }).limit(150);
  if (error) throw error;
  return (data || []).map(r => ({
    key: r.key, kind: r.key.startsWith(DAILY) ? 'day' : 'hour', at: r.updated_at, counts: r.counts || {}, bytes: r.bytes || 0,
    when: stampToDate(r.key.slice(r.key.startsWith(DAILY) ? DAILY.length : HOURLY.length)),
  }));
}

export async function loadBackup(key) {
  const uid = await userId();
  if (!uid) throw new Error('Sign in first.');
  const { data, error } = await supabase.from(TABLE).select('value').eq('user_id', uid).eq('key', key).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('That backup no longer exists.');
  return JSON.parse(await unpack(data.value));
}

// For each list in the backup: how many records it holds vs the app now, and how many the app lacks.
export function compareWithCurrent(backupData) {
  const out = [];
  for (const [key, bv] of Object.entries(backupData)) {
    let cur; try { cur = JSON.parse(localStorage.getItem(key)); } catch { cur = undefined; }
    const missing = Array.isArray(bv) ? missingRecords(bv, Array.isArray(cur) ? cur : []) : [];
    out.push({ key, label: labelFor(key), inBackup: recordCount(bv), now: cur === undefined ? null : recordCount(cur), missing: missing.length, isList: Array.isArray(bv) });
  }
  return out.sort((a, b) => b.missing - a.missing || a.label.localeCompare(b.label));
}

// "Add back missing": keep everything now, add records only the backup has. Goes through the safe save path.
export async function restoreMissing(backupData, keys) {
  const done = [];
  for (const key of keys) {
    const bv = backupData[key];
    if (!Array.isArray(bv)) continue;
    let cur; try { cur = JSON.parse(localStorage.getItem(key)); } catch { cur = undefined; }
    const merged = mergeAdditive(bv, Array.isArray(cur) ? cur : []);
    await DB.setAndNotify(key, merged);
    done.push(key);
  }
  return done;
}

// "Replace with backup": discards everything newer in those lists. Deliberate overwrite.
export async function restoreReplace(backupData, keys) {
  for (const key of keys) {
    if (key in backupData) await DB.forceSet(key, backupData[key]);
  }
  return keys;
}

export async function downloadBackupFile(key) {
  const data = await loadBackup(key);
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'upkaran-' + key.replace(/[^a-z0-9]+/gi, '-') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// A copy of everything on THIS device, straight to a file (no cloud involved).
export function downloadLocalCopy() {
  const { data } = collect();
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'upkaran-this-device-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
