// Drop-in replacement for window.storage → localStorage, now backed by a
// real cloud store (Supabase) for cross-device sync — localStorage stays as
// the fast local cache + offline write queue. Same async get/set/delete
// interface as before, so every existing call site (store.js's `save`
// object, loadAll(), loadTemplates()) works completely unchanged.
//
//  - get(key): always reads localStorage — instant, works offline. By the
//    time anything calls this, initSync() below has already pulled the
//    latest remote snapshot into localStorage (see App.jsx boot sequence).
//  - set(key, value): writes localStorage immediately, then pushes to the
//    cloud in the background (see "Safe cloud saves" below).
//  - onRemoteUpdate(cb): fires cb(key, value) when ANOTHER device's write
//    arrives via Supabase Realtime (this tab's own writes are filtered out
//    via a per-tab origin id, so a save doesn't boomerang back to itself).
//  - initSync(): call once after sign-in, BEFORE store.js's loadAll().
//  - signIn/signOut/getSession/onAuthChange: thin wraps over supabase.auth,
//    consumed only by the login screen in App.jsx.
//
// ── Safe cloud saves (why this is not a plain "last write wins") ─────────────
// Each list (sales, purchases, items …) lives in the cloud as ONE value. A
// plain overwrite let any device holding an OLD copy — a sleeping phone tab, an
// offline device replaying a queued save — silently wipe records another device
// had added. So now:
//   1. A save is a compare-and-swap: it is only accepted if the cloud copy is
//      still the exact version this device last saw (its `updated_at`).
//   2. If the cloud copy has moved on, the two versions are MERGED record by
//      record (src/syncMerge.js) — records added anywhere survive; a record is
//      only removed if this device really deleted it — then the save is retried.
//   3. A save that would remove a large share of a list is blocked and surfaced
//      to the user instead of being sent.
//   4. Unsent changes are remembered with the cloud version they were based on,
//      so they are merged — never replayed over newer data — after a reload or
//      when the device comes back online.
//   5. Anything that isn't reaching the cloud is reported (getSyncStatus), so a
//      failing save can't stay hidden.
//
// If VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY aren't configured, `supabase`
// is null and every cloud operation here becomes a no-op — the app still
// works, purely local, same as before this change (useful for a dev
// checkout with no Supabase project set up yet).

import { supabase } from './supabaseClient.js';
import { merge3, mergeAdditive, shrinkRisk, recordsLost, deepEqual, clone } from './syncMerge.js';

const TABLE = 'kv_store';
// Supabase Storage bucket for catalogue photos (Feature #2). Must be created
// once in the Supabase dashboard — see the setup note alongside TeamModule's
// equivalent one-time doc. Public-read, authenticated-upload RLS, same spirit
// as kv_store's row-level policy.
const PHOTO_BUCKET = 'item-photos';
const LEGACY_QUEUE_KEY = '__pendingSync';     // old format: [{key,value,isDelete}] — merged additively, then dropped
const PENDING_KEY = '__syncPending2';         // { [key]: { baseTok, ts } } — keys with changes not yet in the cloud
const BASE_PREFIX = '__syncBase:';            // saved copy of the cloud value a pending change was made against
// Per-tab id so a realtime echo of this tab's own write can be told apart
// from a genuine change made elsewhere.
const ORIGIN_ID = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()) + Date.now());
// A save that REMOVES records is tagged "del:" in origin_id. The optional database rule in
// supabase/kv_store_guard.sql refuses any other save that would drop records, so even a browser
// still running an old copy of the app cannot wipe newer data. (Tag is stripped to spot our own echoes.)
const DEL_TAG = 'del:';
const originFor = removes => (removes ? DEL_TAG : '') + ORIGIN_ID;
const baseOrigin = o => String(o || '').replace(/^del:/, '');

const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); return true; } catch (e) { console.error('[db] localStorage write failed', k, e?.name || e); return false; } };
const lsDel = k => { try { localStorage.removeItem(k); } catch {} };
function readLocal(key) {
  const raw = lsGet(key);
  if (raw == null) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

// ── what this tab believes the cloud currently holds, per key ────────────────
const baseVal = new Map();      // key → last value known to equal the cloud copy
const baseTok = new Map();      // key → that copy's `updated_at` (opaque version token)
function setBase(key, value, tok) {
  baseVal.set(key, clone(value)); baseTok.set(key, tok);
  if (lsGet(BASE_PREFIX + key) != null) lsSet(BASE_PREFIX + key, JSON.stringify(value));   // the stored copy moves with it, so nothing is applied twice
}

// ── unsent-change bookkeeping ────────────────────────────────────────────────
function readPending() {
  try { return JSON.parse(lsGet(PENDING_KEY) || '{}') || {}; } catch { return {}; }
}
function writePending(p) {
  if (!Object.keys(p).length) lsDel(PENDING_KEY); else lsSet(PENDING_KEY, JSON.stringify(p));
  emitStatus();
}
function markPending(key) {
  const p = readPending();
  if (!p[key]) { p[key] = { baseTok: baseTok.get(key) || null, ts: Date.now() }; writePending(p); }
}
function clearPending(key) {
  const p = readPending();
  if (p[key]) { delete p[key]; writePending(p); }
  lsDel(BASE_PREFIX + key);
}
// Called just BEFORE a first unsent change is written: keep what was there. Without this "before" copy a later merge can only
// add new records — a sale would reach the cloud but the stock it took off the item would be silently dropped.
function keepBeforeCopy(key) {
  if (readPending()[key]) return;                 // already holding the "before" of the first unsent change
  const before = baseVal.has(key) ? JSON.stringify(baseVal.get(key)) : lsGet(key);
  if (before != null) lsSet(BASE_PREFIX + key, before);
}
function saveBaseCopy(key) {
  if (baseVal.has(key)) lsSet(BASE_PREFIX + key, JSON.stringify(baseVal.get(key)));
}
function readSavedBase(key) {
  const raw = lsGet(BASE_PREFIX + key);
  if (raw == null) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

// ── sync status (shown to the user so failures can't be silent) ──────────────
const syncState = { lastError: '', lastOkAt: null, conflicts: 0, blocked: {} };
const statusListeners = new Set();
function getSyncStatus() {
  return {
    cloud: !!supabase,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    pendingKeys: Object.keys(readPending()),
    lastError: syncState.lastError,
    lastOkAt: syncState.lastOkAt,
    conflicts: syncState.conflicts,
    blocked: Object.entries(syncState.blocked).map(([key, b]) => ({ key, reason: b.reason })),
  };
}
function emitStatus() {
  const s = getSyncStatus();
  statusListeners.forEach(fn => { try { fn(s); } catch {} });
}

async function currentUserId() {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data?.session?.user?.id || null;
}

async function fetchRow(uid, key) {
  const { data, error } = await supabase.from(TABLE).select('value,updated_at').eq('user_id', uid).eq('key', key).maybeSingle();
  if (error) throw error;
  return data || null;
}

const remoteUpdateListeners = new Set();
function notifyListeners(key, value) {
  remoteUpdateListeners.forEach(fn => { try { fn(key, value); } catch (e) { console.warn('[db] listener failed', e?.message || e); } });
}
// Make `merged` this tab's copy (storage + live state) and remember `row` as the cloud version it sits on.
function adopt(key, merged, row) {
  const before = readLocal(key);
  lsSet(key, JSON.stringify(merged));
  setBase(key, row.value, row.updated_at);
  if (!deepEqual(before, merged)) notifyListeners(key, merged);     // don't remount screens for a no-op
}

class BlockedError extends Error { constructor(msg) { super(msg); this.blocked = true; } }
const forced = new Set();       // keys the user has explicitly allowed to shrink

// One reconciliation + save of a key. Throws on network/other failure (caller keeps it pending).
async function pushOnce(key) {
  if (!supabase) return;
  const uid = await currentUserId();
  if (!uid) throw new Error('not signed in');
  for (let attempt = 0; attempt < 5; attempt++) {
    const local = readLocal(key);
    if (local === undefined) return;
    const tok = baseTok.get(key) || null;

    if (!tok) {
      // Never seen the cloud copy of this key on this tab.
      const row = await fetchRow(uid, key);
      if (!row) {
        const ts = new Date().toISOString();
        const { data, error } = await supabase.from(TABLE).insert({ user_id: uid, key, value: local, updated_at: ts, origin_id: ORIGIN_ID }).select('updated_at');
        if (!error) { setBase(key, local, (data && data[0] && data[0].updated_at) || ts); return; }
        if (error.code === '23505') continue;                 // created by someone else meanwhile → loop & merge
        throw error;
      }
      const before = readSavedBase(key);                       // what this device changed it from, if we have it
      adopt(key, before !== undefined ? merge3(before, local, row.value) : mergeAdditive(local, row.value), row);   // no "before": only ADD what the cloud lacks
      continue;
    }

    // Refuse a save that would wipe a large part of what we last saw (stale / empty copy).
    if (!forced.has(key)) {
      const risk = shrinkRisk(baseVal.get(key), local);
      if (risk) {
        syncState.blocked[key] = { reason: risk.reason, remote: null, local };
        emitStatus();
        throw new BlockedError(risk.reason);
      }
    }

    // Compare-and-swap: only succeeds if the cloud copy is still the version we last saw.
    const ts = new Date().toISOString();
    const removes = recordsLost(baseVal.get(key), local).lost > 0;       // an intentional deletion, not a stale overwrite
    const { data, error } = await supabase.from(TABLE)
      .update({ value: local, updated_at: ts, origin_id: originFor(removes) })
      .eq('user_id', uid).eq('key', key).eq('updated_at', tok).select('updated_at');
    if (error) throw error;
    if (data && data.length) {
      setBase(key, local, data[0].updated_at || ts);
      delete syncState.blocked[key];
      return;
    }

    // The cloud copy moved on (another device saved) → merge, then try again.
    const row = await fetchRow(uid, key);
    if (!row) { baseTok.delete(key); continue; }
    syncState.conflicts++;
    const base = baseVal.get(key);
    const merged = base !== undefined ? merge3(base, local, row.value) : mergeAdditive(local, row.value);
    if (!forced.has(key)) {
      const risk = shrinkRisk(row.value, merged);
      if (risk) {
        syncState.blocked[key] = { reason: risk.reason, remote: row, local };
        emitStatus();
        throw new BlockedError(risk.reason);
      }
    }
    adopt(key, merged, row);
  }
  throw new Error('could not reconcile with the cloud copy after several tries');
}

// One save loop per key at a time; changes made while a save is running trigger another pass.
const inflight = new Map();
function schedulePush(key) {
  let s = inflight.get(key);
  if (!s) { s = { running: false, dirty: false, promise: null }; inflight.set(key, s); }
  if (s.running) { s.dirty = true; return s.promise; }
  s.running = true;
  s.promise = (async () => {
    try {
      do { s.dirty = false; await pushOnce(key); } while (s.dirty);
      forced.delete(key);
      clearPending(key);
      syncState.lastOkAt = Date.now();
      syncState.lastError = '';
    } catch (e) {
      if (!(e && e.blocked)) {
        const raw = String((e && e.message) || e);
        syncState.lastError = /egress|quota|restricted|exceed/i.test(raw + ' ' + String((e && e.code) || ''))
          ? 'Supabase has blocked this project (monthly data-transfer allowance used up) — nothing can be saved to the cloud until it is upgraded or the allowance resets'
          : raw.slice(0, 200);
        console.warn('[db] cloud save failed — will retry:', key, syncState.lastError);
      }
      saveBaseCopy(key);                       // so a reload can still merge these changes properly
    } finally {
      s.running = false;
      emitStatus();
    }
  })();
  return s.promise;
}

function flushPending() {
  const pend = Object.keys(readPending());
  for (const k of pend) {
    if (syncState.blocked[k]) continue;        // waiting for the user to decide
    schedulePush(k);
  }
  return Promise.all(pend.map(k => inflight.get(k)?.promise).filter(Boolean));
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { flushPending(); emitStatus(); });
  window.addEventListener('offline', () => emitStatus());
  // Some mobile browsers don't fire 'online' reliably — cheap no-op when nothing is pending.
  setInterval(() => { flushPending(); }, 30000);
  // If the tab closes mid-save, keep the cloud version the unsent change was based on.
  window.addEventListener('pagehide', () => { Object.keys(readPending()).forEach(saveBaseCopy); });
}

// A newer cloud copy of `key` has been seen (via realtime, or via the periodic check below):
// fold it into this device WITHOUT discarding changes this device hasn't sent yet.
function applyRemote(key, remote, tok) {
  const local = readLocal(key);
  const unsynced = !!readPending()[key] || !!(inflight.get(key)?.running);
  const bv = baseVal.has(key) ? baseVal.get(key) : unsynced ? readSavedBase(key) : undefined;
  let merged;
  if (local === undefined) merged = remote;
  else if (bv !== undefined && !unsynced && deepEqual(local, bv)) merged = remote;      // nothing of ours to keep
  else merged = bv !== undefined ? merge3(bv, local, remote) : mergeAdditive(local, remote);
  adopt(key, merged, { value: remote, updated_at: tok });
  // we hold changes the cloud doesn't have yet → send them
  if (!deepEqual(merged, remote)) { markPending(key); schedulePush(key); }
}
async function refreshKey(key) {
  const uid = await currentUserId();
  if (!uid) return;
  const row = await fetchRow(uid, key);
  if (row) applyRemote(key, row.value, row.updated_at);
}

const sameTime = (a, b) => { try { return new Date(a).getTime() === new Date(b).getTime(); } catch { return a === b; } };
// Safety net for a dropped realtime connection or an oversized update that arrived without its
// contents: compare every key's cloud version with the one this tab last saw and pull what moved.
let reconciling = false;
async function reconcileAll() {
  if (!supabase || reconciling) return;
  reconciling = true;
  try {
    const uid = await currentUserId();
    if (!uid) return;
    const { data, error } = await supabase.from(TABLE).select('key,updated_at').eq('user_id', uid).like('key', 'data:%');
    if (error) throw error;
    for (const r of (data || [])) {
      const tok = baseTok.get(r.key);
      if (tok && !sameTime(tok, r.updated_at)) await refreshKey(r.key);
    }
  } catch (e) {
    console.warn('[db] periodic cloud check failed', e?.message || e);
  } finally {
    reconciling = false;
  }
}
if (typeof window !== 'undefined') {
  const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
  setInterval(() => { if (visible()) reconcileAll(); }, 90000);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (visible()) { reconcileAll(); flushPending(); } });
  window.addEventListener('online', () => { reconcileAll(); });
}

let realtimeChannel = null;
function subscribeRealtime(uid) {
  if (!supabase || realtimeChannel) return;
  realtimeChannel = supabase
    .channel('kv_store_changes')
    .on('postgres_changes', { event: '*', schema: 'public', table: TABLE, filter: `user_id=eq.${uid}` }, (payload) => {
      const row = payload.new && Object.keys(payload.new).length ? payload.new : payload.old;
      if (!row?.key || !row.key.startsWith('data:')) return;     // ignore backups and anything else
      if (baseOrigin(row.origin_id) === ORIGIN_ID) return;        // our own write echoing back
      if (payload.eventType === 'DELETE') return;                 // never wipe local data because a cloud row vanished
      // Very large rows can arrive without their value — fetch the real thing instead of guessing.
      if (row.value === undefined || row.value === null) { refreshKey(row.key).catch(() => {}); return; }
      applyRemote(row.key, row.value, row.updated_at);
    })
    .subscribe();
}

export const DB = {
  get: async (key) => {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : null;
    } catch { return null; }
  },
  set: async (key, value) => {
    if (supabase && !key.startsWith('__')) keepBeforeCopy(key);
    if (!lsSet(key, JSON.stringify(value))) return false;
    if (supabase && !key.startsWith('__')) { markPending(key); schedulePush(key); }
    return true;
  },
  delete: async (key) => {
    lsDel(key);
    if (!supabase) return true;
    try {
      const uid = await currentUserId();
      if (uid) { await supabase.from(TABLE).delete().eq('user_id', uid).eq('key', key); baseVal.delete(key); baseTok.delete(key); clearPending(key); }
    } catch (e) { console.warn('[db] cloud delete failed', key, e?.message || e); }
    return true;
  },

  // ── Auth (used only by the login screen) ───────────────────────────────
  signIn: async (email, password) => {
    if (!supabase) throw new Error('Cloud sync is not configured for this build.');
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data.session;
  },
  signOut: async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
  },
  getSession: async () => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data?.session || null;
  },
  onAuthChange: (cb) => {
    if (!supabase) return () => {};
    const { data } = supabase.auth.onAuthStateChange((_event, session) => cb(session));
    return () => data?.subscription?.unsubscribe();
  },

  // ── Cross-device sync ───────────────────────────────────────────────────
  // Pulls the cloud copy of every data key into localStorage — but a key this device has
  // UNSENT changes for is MERGED with the cloud copy instead of being overwritten, and
  // nothing queued is ever replayed over a newer cloud copy.
  initSync: async () => {
    if (!supabase) return;
    const uid = await currentUserId();
    if (!uid) return;
    const pending = readPending();
    let legacy = [];
    try { legacy = JSON.parse(lsGet(LEGACY_QUEUE_KEY) || '[]') || []; } catch { legacy = []; }
    let rows = null;
    try {
      const { data, error } = await supabase.from(TABLE).select('key,value,updated_at').eq('user_id', uid).like('key', 'data:%');
      if (error) throw error;
      rows = data || [];
    } catch (e) {
      console.warn('[db] initSync pull failed — continuing with whatever is cached locally', e?.message || e);
    }
    if (rows) {
      for (const row of rows) {
        const key = row.key;
        const raw = lsGet(key);
        const legacyOps = legacy.filter(o => o && o.key === key && !o.isDelete);
        const hasUnsent = !!pending[key] || legacyOps.length > 0;
        if (hasUnsent && raw != null) {
          let local; try { local = JSON.parse(raw); } catch { local = undefined; }
          const savedBase = readSavedBase(key);
          let merged = local === undefined ? row.value : (savedBase !== undefined ? merge3(savedBase, local, row.value) : mergeAdditive(local, row.value));
          for (const op of legacyOps) merged = mergeAdditive(op.value, merged);     // old-format queue: add only
          const risk = shrinkRisk(row.value, merged);
          setBase(key, row.value, row.updated_at);
          if (risk) {
            // keep the local copy untouched and ask the user — never silently drop either side
            syncState.blocked[key] = { reason: risk.reason, remote: row, local };
            markPending(key);
            continue;
          }
          lsSet(key, JSON.stringify(merged));
          if (!deepEqual(merged, row.value)) markPending(key); else clearPending(key);
        } else {
          lsSet(key, JSON.stringify(row.value));
          setBase(key, row.value, row.updated_at);
        }
      }
      lsDel(LEGACY_QUEUE_KEY);
    }
    flushPending();                 // fire and forget — never hold up the app's boot
    subscribeRealtime(uid);
    emitStatus();
  },

  onRemoteUpdate: (cb) => { remoteUpdateListeners.add(cb); return () => remoteUpdateListeners.delete(cb); },

  // ── Sync health ─────────────────────────────────────────────────────────
  getSyncStatus,
  onSyncStatus: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb); },
  retrySyncNow: () => flushPending(),
  reconcileNow: () => reconcileAll(),
  // A blocked save (it would have removed lots of records): 'push' = I really mean it, 'discard' = drop my change, use the cloud copy.
  resolveBlocked: async (key, action) => {
    const b = syncState.blocked[key];
    if (!b) return;
    if (action === 'push') {
      forced.add(key);
      delete syncState.blocked[key];
      markPending(key);
      await schedulePush(key);
    } else {
      delete syncState.blocked[key];
      const uid = await currentUserId();
      const row = (b.remote) || (uid ? await fetchRow(uid, key) : null);
      if (row) adopt(key, row.value, row);
      clearPending(key);
      emitStatus();
    }
  },

  // Deliberate overwrite (used by "restore from backup → replace"). Not compare-and-swap on purpose.
  forceSet: async (key, value) => {
    if (!lsSet(key, JSON.stringify(value))) return false;
    if (!supabase) return true;
    const uid = await currentUserId();
    if (!uid) throw new Error('Sign in first.');
    const ts = new Date().toISOString();
    const { data, error } = await supabase.from(TABLE).upsert({ user_id: uid, key, value, updated_at: ts, origin_id: originFor(true) }).select('updated_at');
    if (error) throw error;
    setBase(key, value, (data && data[0] && data[0].updated_at) || ts);
    delete syncState.blocked[key];
    clearPending(key);
    notifyListeners(key, value);
    return true;
  },
  // Used by restore/merge screens: set a value through the normal safe path AND refresh live state.
  setAndNotify: async (key, value) => {
    const ok = await DB.set(key, value);
    notifyListeners(key, value);
    return ok;
  },

  // Re-sends every `data:*` key held on THIS device. Safe: the cloud copy is MERGED (records the
  // cloud lacks are added; nothing the cloud already has is overwritten or deleted).
  pushAllLocal: async () => {
    const uid = await currentUserId();
    if (!uid) throw new Error('Sign in first.');
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('data:')) keys.push(k);
    }
    for (const k of keys) { markPending(k); schedulePush(k); }
    await Promise.all(keys.map(k => inflight.get(k)?.promise).filter(Boolean));
    return keys.filter(k => !readPending()[k]).length;
  },

  // ── Catalogue photos (Feature #2) ───────────────────────────────────────
  // Uploads to the `item-photos` Storage bucket and returns its public URL
  // (stored in item.photos[] by the caller, same pattern as any other
  // state field — no new sync mechanism needed since the URL itself is
  // just a string that rides along with the item through the normal
  // kv_store sync path).
  uploadPhoto: async (file, itemId) => {
    if (!supabase) throw new Error('Cloud sync is not configured for this build.');
    const uid = await currentUserId();
    if (!uid) throw new Error('Sign in first.');
    const ext = (file.name && file.name.includes('.')) ? file.name.split('.').pop().toLowerCase() : 'jpg';
    const path = `${uid}/${itemId || 'misc'}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { error } = await supabase.storage.from(PHOTO_BUCKET).upload(path, file, { cacheControl: '3600', upsert: false });
    if (error) throw error;
    const { data } = supabase.storage.from(PHOTO_BUCKET).getPublicUrl(path);
    return data.publicUrl;
  },
  deletePhoto: async (url) => {
    if (!supabase || !url) return;
    try {
      const marker = `/${PHOTO_BUCKET}/`;
      const idx = url.indexOf(marker);
      if (idx === -1) return;
      const path = url.slice(idx + marker.length);
      await supabase.storage.from(PHOTO_BUCKET).remove([path]);
    } catch (e) {
      console.warn('[db] deletePhoto failed', e?.message || e);
    }
  },

  // ── Sound notifications (new Sales Order / new Dispatch) ───────────────
  // Deliberately NOT real Web Push — that needs a server (Edge Function +
  // VAPID keys + a Database Webhook), real infra to stand up and maintain.
  // Instead this rides the cross-device sync that already exists: every
  // device's Supabase Realtime subscription (see onRemoteUpdate below)
  // already receives every order-array write from every other signed-in
  // device, so store.js just diffs old-vs-new and calls DB.notify() —
  // which shows a browser Notification (with the OS's own notification
  // sound) via the Service Worker already registered in main.jsx. Zero
  // Supabase setup, zero secrets. The one real trade-off: this only fires
  // while the tab is open somewhere on that device (foreground or a
  // backgrounded tab) — a fully closed browser gets nothing, since that
  // needs true push and there's no way around it.
  notificationsSupported: () => typeof window !== 'undefined' && 'serviceWorker' in navigator && typeof Notification !== 'undefined',

  // 'unsupported' | 'default' (not yet asked) | 'granted' | 'denied'
  getNotificationPermission: () => {
    if (!DB.notificationsSupported()) return 'unsupported';
    return Notification.permission;
  },

  isNotificationsMuted: () => { try { return localStorage.getItem('__notifyMuted') === '1'; } catch { return false; } },
  setNotificationsMuted: (muted) => { try { localStorage.setItem('__notifyMuted', muted ? '1' : '0'); } catch {} },

  enableNotifications: async () => {
    if (!DB.notificationsSupported()) throw new Error('Notifications aren\'t supported in this browser.');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notification permission was not granted.');
    DB.setNotificationsMuted(false);
    return true;
  },

  // There's no browser API to revoke a permission already granted — only
  // the user can do that, from their own browser/site settings. "Disable"
  // here is a local mute flag DB.notify() checks, so it still has a real
  // effect without sending the user hunting through OS settings.
  disableNotifications: () => { DB.setNotificationsMuted(true); },

  // Core notify — called from store.js whenever a new order/dispatch is
  // detected (either locally, right after the action, or from another
  // device's Realtime update). Silently no-ops if unsupported/not
  // permitted/muted, so every call site can fire-and-forget this.
  notify: (title, body) => {
    if (!DB.notificationsSupported()) return;
    if (Notification.permission !== 'granted') return;
    if (DB.isNotificationsMuted()) return;
    // tag is unique per call (not just per-body) so a second notification
    // whose text happens to match an earlier still-visible one (e.g. the
    // same order's "New Sales Order" then "Dispatched" alerts, same
    // party/item/total) doesn't silently coalesce into it — a repeated tag
    // replaces the existing notification without re-alerting (no sound) by
    // default, which would look exactly like "nothing happened".
    navigator.serviceWorker.ready.then(reg => reg.showNotification(title, {
      body, icon: 'icon-192-v3.png', badge: 'icon-192-v3.png', vibrate: [200, 100, 200], tag: `${title}-${Date.now()}`,
    })).catch(e => console.warn('[notify] showNotification failed', e?.message || e));
  },

  testNotification: async () => {
    if (!DB.notificationsSupported()) throw new Error('Notifications aren\'t supported in this browser.');
    if (Notification.permission !== 'granted') throw new Error('Enable notifications first.');
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification('Upkaran ERP', {
      body: 'Test alert — if you heard/saw this, sound notifications are working on this device.',
      icon: 'icon-192-v3.png',
      vibrate: [200, 100, 200],
      tag: `test-${Date.now()}`,
    });
  },
};
