// Self-test for the cloud-sync safety layer (src/syncMerge.js + src/db.js).
//   node scripts/test-sync.mjs        (or: npm run test:sync)
//
// Runs several simulated "devices" (each with its own localStorage, in its own
// sandbox) against ONE in-memory fake of the Supabase kv_store table — including
// compare-and-swap updates and realtime events — and replays the failure that lost
// data in production: a device holding an OLD copy saving over a newer cloud copy.
import { build } from 'esbuild';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── bundle src/db.js for the sandbox, with supabaseClient swapped for a fake ──
const bundled = await build({
  stdin: { contents: "export * from './backup.js'; export { DB } from './db.js';", resolveDir: path.join(ROOT, 'src'), loader: 'js' },
  bundle: true, write: false, format: 'iife', globalName: 'MOD', platform: 'neutral',
  plugins: [{
    name: 'fake-supabase',
    setup(b) {
      b.onResolve({ filter: /supabaseClient/ }, () => ({ path: 'fake-supabase', namespace: 'fake' }));
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: 'export const supabase = globalThis.__FAKE_SUPABASE__;', loader: 'js' }));
    },
  }],
});
const dbCode = bundled.outputFiles[0].text;
const mergeBundle = await build({ entryPoints: [path.join(ROOT, 'src/syncMerge.js')], bundle: true, write: false, format: 'iife', globalName: 'M', platform: 'neutral' });
const M = (() => { const ctx = vm.createContext({}); vm.runInContext(mergeBundle.outputFiles[0].text + '\n;globalThis.M=M;', ctx); return ctx.M; })();

// ── fake Supabase server (kv_store) ───────────────────────────────────────────
class FakeServer {
  constructor() { this.rows = new Map(); this.subs = []; this.tick = 0; this.failWrites = false; this.log = []; }
  now() { this.tick++; return new Date(Date.UTC(2026, 10, 27, 10, 0, 0, this.tick)).toISOString(); }
  // Postgres returns e.g. 2026-11-27T10:00:00.12+00:00 (trailing zeros dropped)
  norm(ts) { return new Date(ts).toISOString().replace(/\.?0+Z$/, '+00:00').replace(/Z$/, '+00:00'); }
  same(a, b) { return new Date(a).getTime() === new Date(b).getTime(); }
  k(uid, key) { return uid + '|' + key; }
  broadcast(eventType, row, old) {
    for (const s of this.subs) {
      if (s.paused) continue;
      const payload = { eventType, new: eventType === 'DELETE' ? {} : JSON.parse(JSON.stringify(row)), old: old ? { key: old.key } : {} };
      Promise.resolve().then(() => s.handler(payload));
    }
  }
  client(device) {
    const srv = this;
    return {
      auth: { getSession: async () => ({ data: { session: { user: { id: 'u1', email: 'owner@example.com' } } } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
      channel() {
        const ch = { on(_t, _f, handler) { ch.sub = { handler, paused: false, device }; srv.subs.push(ch.sub); return ch; }, subscribe() { return ch; } };
        return ch;
      },
      from() { return new Query(srv); },
    };
  }
}
class Query {
  constructor(srv) { this.srv = srv; this.op = 'select'; this.eqs = []; this.likes = []; this.cols = '*'; this.single = false; this.returning = false; }
  select(cols) { if (this.op === 'select') this.cols = cols; else { this.returning = true; this.cols = cols; } return this; }
  insert(o) { this.op = 'insert'; this.body = o; return this; }
  update(o) { this.op = 'update'; this.body = o; return this; }
  upsert(o) { this.op = 'upsert'; this.body = o; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(c, v) { this.eqs.push([c, v]); return this; }
  like(c, p) { this.likes.push([c, p]); return this; }
  maybeSingle() { this.single = true; return this; }
  match(row) {
    for (const [c, v] of this.eqs) { if (c === 'updated_at' ? !this.srv.same(row.updated_at, v) : row[c] !== v) return false; }
    for (const [c, p] of this.likes) { if (!String(row[c]).startsWith(p.replace('%', ''))) return false; }
    return true;
  }
  project(row) {
    if (this.cols === '*') return JSON.parse(JSON.stringify(row));
    const out = {};
    for (const spec of this.cols.split(',').map(x => x.trim())) {
      let alias = spec, p = spec;
      if (spec.includes(':')) [alias, p] = spec.split(':');
      let v;
      if (p.includes('->')) { const [col, ...rest] = p.split('->'); v = row[col]; for (const r of rest) v = v == null ? v : v[r]; } else v = row[p];
      out[alias] = v === undefined ? v : JSON.parse(JSON.stringify(v));
    }
    return out;
  }
  order(col, o = {}) { this.ord = [col, o.ascending !== false]; return this; }
  limit(n) { this.lim = n; return this; }
  then(res, rej) { return this.run().then(res, rej); }
  async run() {
    const s = this.srv;
    if (s.failWrites && this.op !== 'select') return { data: null, error: { message: 'network down' } };
    if (s.failReads && this.op === 'select') return { data: null, error: { message: 'network down' } };
    if (this.op === 'select') {
      let hits = [...s.rows.values()].filter(r => this.match(r));
      if (this.ord) { const [c, asc] = this.ord; hits.sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (asc ? 1 : -1)); }
      if (this.lim) hits = hits.slice(0, this.lim);
      const data = hits.map(r => this.project(r));
      return { data: this.single ? (data[0] || null) : data, error: null };
    }
    if ((this.op === 'update' || this.op === 'upsert') && s.guard) {
      const kk = this.op === 'upsert' ? s.k(this.body.user_id, this.body.key) : null;
      const targets = this.op === 'upsert' ? (s.rows.has(kk) ? [s.rows.get(kk)] : []) : [...s.rows.values()].filter(r => this.match(r));
      for (const r of targets) {
        const nv = this.body.value, ov = r.value;
        if (r.key.startsWith('data:') && Array.isArray(ov) && Array.isArray(nv) && ov.length >= 5 && !String(this.body.origin_id || '').startsWith('del:')) {
          const have = new Set(nv.filter(x => x && typeof x === 'object' && x.id != null).map(x => String(x.id)));
          const lost = ov.filter(x => x && typeof x === 'object' && x.id != null && !have.has(String(x.id))).length;
          if (lost > 0) return { data: null, error: { code: 'P0001', message: 'refusing to save: would remove ' + lost + ' records' } };
        }
      }
    }
    if (this.op === 'insert') {
      const kk = s.k(this.body.user_id, this.body.key);
      if (s.rows.has(kk)) return { data: null, error: { code: '23505', message: 'duplicate' } };
      const row = { ...this.body, updated_at: s.norm(this.body.updated_at || s.now()) };
      s.rows.set(kk, row); s.broadcast('INSERT', row);
      return { data: this.returning ? [this.project(row)] : null, error: null };
    }
    if (this.op === 'upsert') {
      const kk = s.k(this.body.user_id, this.body.key);
      const row = { ...this.body, updated_at: s.norm(this.body.updated_at || s.now()) };
      const had = s.rows.has(kk); s.rows.set(kk, row); s.broadcast(had ? 'UPDATE' : 'INSERT', row);
      return { data: this.returning ? [this.project(row)] : null, error: null };
    }
    if (this.op === 'update') {
      const hit = [...s.rows.values()].filter(r => this.match(r));
      for (const r of hit) { Object.assign(r, this.body, { updated_at: s.norm(this.body.updated_at || s.now()) }); s.broadcast('UPDATE', r); }
      return { data: this.returning ? hit.map(r => this.project(r)) : null, error: null };
    }
    if (this.op === 'delete') {
      for (const [kk, r] of [...s.rows]) if (this.match(r)) { s.rows.delete(kk); s.broadcast('DELETE', r, r); }
      return { data: null, error: null };
    }
  }
}

// ── a simulated device ────────────────────────────────────────────────────────
let deviceSeq = 0;
function makeDevice(server, name, store = new Map()) {          // pass an old device's store = the same phone, app opened again
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); }, get length() { return store.size; }, key: i => [...store.keys()][i],
  };
  const sandbox = {
    localStorage, navigator: { onLine: true }, console: { log() {}, warn() {}, error() {} },
    crypto: { randomUUID: () => 'origin-' + name + '-' + (++deviceSeq) },
    setInterval: () => 0, clearInterval() {}, setTimeout, Promise, Date, JSON, Map, Set, Object, Array, Error, String, Number, Math,
    window: { addEventListener() {} },
    CompressionStream, DecompressionStream, Response, TextEncoder, TextDecoder, btoa, atob, Uint8Array, Blob,
  };
  sandbox.globalThis = sandbox;
  sandbox.__FAKE_SUPABASE__ = server.client(name);
  const ctx = vm.createContext(sandbox);
  vm.runInContext(dbCode + '\n;globalThis.DB = MOD.DB; globalThis.BK = MOD;', ctx);
  const DB = ctx.DB, BK = ctx.BK;
  const seen = [];
  DB.onRemoteUpdate((key, value) => seen.push([key, value]));
  const pauseRealtime = (p = true) => server.subs.filter(s => s.device === name).forEach(s => { s.paused = p; });
  return {
    name, DB, BK, store, seen, pauseRealtime,
    local: key => (store.has(key) ? JSON.parse(store.get(key)) : undefined),
    setOnline(on) { sandbox.navigator.onLine = on; },
    settle: async () => { for (let i = 0; i < 40; i++) await new Promise(r => setTimeout(r, 0)); },
  };
}

// ── mini test runner ──────────────────────────────────────────────────────────
let failed = 0, passed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? passed++ : failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`));
}
const ids = arr => (arr || []).map(x => x.id).sort();
const remoteOf = (server, key) => { const r = server.rows.get('u1|' + key); return r ? JSON.parse(JSON.stringify(r.value)) : undefined; };
const sale = (id, extra = {}) => ({ id, date: '2026-11-0' + (id.length % 9 + 1), total: 100, ...extra });

// ═════════════════════════ unit tests: merge functions ═════════════════════════
{
  const base = [sale('S1'), sale('S2'), sale('S3')];
  const local = [sale('S4'), ...base];                               // this device added S4
  const remote = [sale('S5'), ...base];                              // another device added S5
  check('merge3: both sides add → both kept', ids(M.merge3(base, local, remote)), ['S1', 'S2', 'S3', 'S4', 'S5']);
  check('merge3: local-added goes in front', M.merge3(base, local, remote)[0].id, 'S4');
  check('merge3: local delete honoured, cloud add kept', ids(M.merge3(base, [sale('S1'), sale('S3')], remote)), ['S1', 'S3', 'S5']);
  check('merge3: nobody else changed → local wins', ids(M.merge3(base, local, base)), ['S1', 'S2', 'S3', 'S4']);
  check('merge3: we changed nothing → cloud wins', ids(M.merge3(base, base, remote)), ['S1', 'S2', 'S3', 'S5']);
  check('merge3: cloud edited a record we deleted → record kept', ids(M.merge3(base, [sale('S1'), sale('S3')], [sale('S1'), sale('S2', { total: 999 }), sale('S3')])), ['S1', 'S2', 'S3']);
  check('merge3: field-level (edits to different fields)',
    M.merge3([{ id: 'a', x: 1, y: 1 }], [{ id: 'a', x: 2, y: 1 }], [{ id: 'a', x: 1, y: 2 }]), [{ id: 'a', x: 2, y: 2 }]);
  check('merge3: stock changed on both sides merges by delta',
    M.merge3([{ id: 'i', stock: 10 }], [{ id: 'i', stock: 7 }], [{ id: 'i', stock: 8 }]), [{ id: 'i', stock: 5 }]);
  check('merge3: plain object maps merge per key', M.merge3({ a: 1, b: 1 }, { a: 2, b: 1 }, { a: 1, b: 3 }), { a: 2, b: 3 });
  check('merge3: primitive lists are set-merged', M.merge3(['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'd']).sort(), ['a', 'b', 'c', 'd']);
  check('mergeAdditive: only adds what cloud lacks, cloud wins on conflict',
    M.mergeAdditive([sale('S1', { total: 1 }), sale('S9')], [sale('S1', { total: 2 }), sale('S2')]).map(x => x.id + ':' + x.total), ['S9:100', 'S1:2', 'S2:100']);
  const big = Array.from({ length: 30 }, (_, i) => sale('B' + i));
  check('shrinkRisk: empty copy over 30 records is flagged', !!M.shrinkRisk(big, []), true);
  check('shrinkRisk: normal delete of 2 is fine', M.shrinkRisk(big, big.slice(2)), null);
  check('shrinkRisk: small lists never flagged', M.shrinkRisk([sale('A'), sale('B')], []), null);
}

// ═════════════════════════ device scenarios ═════════════════════════════════════
async function twoDevices(initial) {
  const server = new FakeServer();
  if (initial) for (const [k, v] of Object.entries(initial)) server.rows.set('u1|' + k, { user_id: 'u1', key: k, value: v, updated_at: server.norm(server.now()), origin_id: 'seed' });
  const A = makeDevice(server, 'A'), B = makeDevice(server, 'B');
  await A.DB.initSync(); await B.DB.initSync();
  return { server, A, B };
}

// 1 ── the incident: a device with an OLD copy saves over a newer cloud copy ────
{
  const old = [sale('S1'), sale('S2'), sale('S3')];
  const { server, A, B } = await twoDevices({ 'data:sales': old });
  B.pauseRealtime();                                                 // B is asleep: never hears about A's sales
  await A.DB.set('data:sales', [sale('N1'), sale('N2'), sale('N3'), ...old]);   // today's new sales
  await A.settle();
  check('incident: cloud has A\'s new sales', ids(remoteOf(server, 'data:sales')), ['N1', 'N2', 'N3', 'S1', 'S2', 'S3']);
  await B.DB.set('data:sales', [sale('S9'), ...old]);                // stale B saves (e.g. a follow-up action)
  await B.settle();
  check('incident: stale save did NOT wipe the new sales', ids(remoteOf(server, 'data:sales')), ['N1', 'N2', 'N3', 'S1', 'S2', 'S3', 'S9']);
  check('incident: stale device now holds the merged list too', ids(B.local('data:sales')), ['N1', 'N2', 'N3', 'S1', 'S2', 'S3', 'S9']);
  await A.settle();
  check('incident: the other device receives the merged list', ids(A.local('data:sales')), ['N1', 'N2', 'N3', 'S1', 'S2', 'S3', 'S9']);
}

// 2 ── offline device replays queued change after others moved on ───────────────
{
  const old = [sale('S1'), sale('S2')];
  const { server, A, B } = await twoDevices({ 'data:sales': old });
  server.failWrites = true; server.failReads = true;                 // B is offline
  await B.DB.set('data:sales', [sale('OFF1'), ...old]);              // sale made offline
  await B.settle();
  check('offline: change stays pending, not lost', B.DB.getSyncStatus().pendingKeys, ['data:sales']);
  server.failWrites = false; server.failReads = false;
  await A.DB.set('data:sales', [sale('A1'), sale('A2'), ...old]);    // meanwhile A keeps working
  await A.settle();
  await B.DB.retrySyncNow(); await B.settle();
  check('offline: replay MERGES (does not overwrite A)', ids(remoteOf(server, 'data:sales')), ['A1', 'A2', 'OFF1', 'S1', 'S2']);
  check('offline: pending cleared after success', B.DB.getSyncStatus().pendingKeys, []);
}

// 3 ── reload while changes are unsent: merged on boot, not overwritten ─────────
{
  const old = [sale('S1')];
  const { server, A, B } = await twoDevices({ 'data:sales': old });
  server.failWrites = true;
  await B.DB.set('data:sales', [sale('UNSENT'), ...old]);
  await B.settle();
  server.failWrites = false;
  await A.DB.set('data:sales', [sale('A1'), ...old]); await A.settle();
  // B "reloads": a fresh page with the same localStorage
  const B2 = makeDevice(server, 'B2'); for (const [k, v] of B.store) B2.store.set(k, v);
  await B2.DB.initSync(); await B2.settle();
  check('reload: boot merges unsent change with cloud copy', ids(B2.local('data:sales')), ['A1', 'S1', 'UNSENT']);
  check('reload: and sends it up without losing A\'s', ids(remoteOf(server, 'data:sales')), ['A1', 'S1', 'UNSENT']);
}

// 4 ── old-format queue from the previous version cannot clobber newer data ─────
{
  const { server, A } = await twoDevices({ 'data:sales': [sale('N1'), sale('N2')] });
  const C = makeDevice(server, 'C');
  C.store.set('data:sales', JSON.stringify([sale('OLD1'), sale('OLD2')]));
  C.store.set('__pendingSync', JSON.stringify([{ key: 'data:sales', value: [sale('OLD1'), sale('OLD2')], isDelete: false }]));
  await C.DB.initSync(); await C.settle();
  check('legacy queue: additive only — newer cloud records survive', ids(remoteOf(server, 'data:sales')), ['N1', 'N2', 'OLD1', 'OLD2']);
  check('legacy queue: dropped after processing', C.store.has('__pendingSync'), false);
}

// 5 ── deletions are respected, not resurrected by a stale device ───────────────
{
  const old = [sale('S1'), sale('S2'), sale('S3')];
  const { server, A, B } = await twoDevices({ 'data:sales': old });
  B.pauseRealtime();
  await A.DB.set('data:sales', [sale('S1'), sale('S3')]);            // A deletes S2
  await A.settle();
  await B.DB.set('data:sales', [sale('S4'), ...old]);                // stale B adds S4
  await B.settle();
  check('delete: deleted record stays deleted', ids(remoteOf(server, 'data:sales')), ['S1', 'S3', 'S4']);
}

// 6 ── stock deltas from two devices both count ─────────────────────────────────
{
  const { server, A, B } = await twoDevices({ 'data:items': [{ id: 'i1', stock: 10 }, { id: 'i2', stock: 5 }] });
  B.pauseRealtime();
  await A.DB.set('data:items', [{ id: 'i1', stock: 8 }, { id: 'i2', stock: 5 }]);     // A sold 2
  await A.settle();
  await B.DB.set('data:items', [{ id: 'i1', stock: 7 }, { id: 'i2', stock: 5 }]);     // B (stale) sold 3
  await B.settle();
  check('stock: both devices\' sales are deducted', remoteOf(server, 'data:items'), [{ id: 'i1', stock: 5 }, { id: 'i2', stock: 5 }]);
}

// 7 ── an emptied / tiny copy cannot wipe a big list; user can resolve ──────────
{
  const big = Array.from({ length: 40 }, (_, i) => sale('B' + i));
  const { server, A } = await twoDevices({ 'data:sales': big });
  await A.DB.set('data:sales', []);                                  // e.g. app booted with seed data and saved
  await A.settle();
  check('shrink: cloud untouched', ids(remoteOf(server, 'data:sales')).length, 40);
  check('shrink: user is told', A.DB.getSyncStatus().blocked.map(b => b.key), ['data:sales']);
  await A.DB.resolveBlocked('data:sales', 'discard'); await A.settle();
  check('shrink: "use cloud copy" restores local list', ids(A.local('data:sales')).length, 40);
  check('shrink: block cleared', A.DB.getSyncStatus().blocked, []);
}
{
  const big = Array.from({ length: 40 }, (_, i) => sale('B' + i));
  const { server, A } = await twoDevices({ 'data:sales': big });
  await A.DB.set('data:sales', big.slice(0, 10)); await A.settle();   // deliberate big delete
  await A.DB.resolveBlocked('data:sales', 'push'); await A.settle();
  check('shrink: deliberate delete goes through after confirmation', ids(remoteOf(server, 'data:sales')).length, 10);
}

// 8 ── realtime update while this device has unsent changes ─────────────────────
{
  const old = [sale('S1')];
  const { server, A, B } = await twoDevices({ 'data:sales': old });
  server.failWrites = true;
  await B.DB.set('data:sales', [sale('B1'), ...old]); await B.settle();         // B can't save yet
  server.failWrites = false;
  await A.DB.set('data:sales', [sale('A1'), ...old]); await A.settle();         // A's save reaches B live
  await B.settle();
  check('realtime: B keeps its unsent sale AND gets A\'s', ids(B.local('data:sales')), ['A1', 'B1', 'S1']);
  await B.DB.retrySyncNow(); await B.settle();
  check('realtime: cloud ends with everything', ids(remoteOf(server, 'data:sales')), ['A1', 'B1', 'S1']);
}

// 9 ── cloud row deleted on the server never wipes a device ─────────────────────
{
  const { server, A } = await twoDevices({ 'data:sales': [sale('S1'), sale('S2')] });
  server.rows.delete('u1|data:sales'); server.broadcast('DELETE', { key: 'data:sales' }, { key: 'data:sales' });
  await A.settle();
  check('delete event ignored: local data kept', ids(A.local('data:sales')), ['S1', 'S2']);
}

// 10 ── "upload this device's data" is merge-only now ────────────────────────────
{
  const { server, A } = await twoDevices({ 'data:sales': [sale('N1'), sale('N2'), sale('N3')] });
  const C = makeDevice(server, 'C');
  C.store.set('data:sales', JSON.stringify([sale('OLD1')]));         // stale device
  C.store.set('data:payments', JSON.stringify([{ id: 'P1' }]));      // key the cloud has never seen
  await C.DB.pushAllLocal(); await C.settle();
  check('pushAllLocal: stale list cannot overwrite — merged', ids(remoteOf(server, 'data:sales')), ['N1', 'N2', 'N3', 'OLD1']);
  check('pushAllLocal: brand-new key is created', remoteOf(server, 'data:payments'), [{ id: 'P1' }]);
}

// 11 ── first-time key + normal single-device flow ──────────────────────────────
{
  const server = new FakeServer(); const A = makeDevice(server, 'A'); await A.DB.initSync();
  await A.DB.set('data:sales', [sale('S1')]); await A.settle();
  await A.DB.set('data:sales', [sale('S2'), sale('S1')]); await A.settle();
  await A.DB.set('data:sales', [sale('S3'), sale('S2'), sale('S1')]); await A.settle();   // rapid sequential saves
  check('single device: every save lands, in order', ids(remoteOf(server, 'data:sales')), ['S1', 'S2', 'S3']);
  check('single device: nothing left pending', A.DB.getSyncStatus().pendingKeys, []);
}

// 12 ── forceSet (restore → replace) overwrites on purpose ──────────────────────
{
  const { server, A, B } = await twoDevices({ 'data:sales': [sale('S1'), sale('S2')] });
  await A.DB.forceSet('data:sales', [sale('R1')]); await A.settle(); await B.settle();
  check('forceSet: cloud replaced', ids(remoteOf(server, 'data:sales')), ['R1']);
  check('forceSet: other device follows', ids(B.local('data:sales')), ['R1']);
}


// ═════════════════════════ backups ═════════════════════════════════════════════
{
  const { server, A } = await twoDevices({ 'data:sales': [sale('S1'), sale('S2')], 'data:parties': [{ id: 'P1', name: 'X' }] });
  const r1 = await A.BK.runBackup(); await A.settle();
  const keys1 = [...server.rows.keys()].filter(k => k.includes('backup:')).map(k => k.slice(3)).sort();
  check('backup: hourly + daily rows written', keys1.length, 2);
  check('backup: reports what it wrote', r1.ok && r1.wrote.length === 2, true);
  const hourKey = r1.wrote.find(k => k.startsWith('backup:h:'));
  const dump = await A.BK.loadBackup(hourKey);
  check('backup: payload round-trips', [ids(dump['data:sales']), dump['data:parties'][0].name], [['S1', 'S2'], 'X']);
  check('backup: counts stored without decompressing', (await A.BK.listBackups())[0].counts['data:sales'], 2);
  const r2 = await A.BK.runBackup();
  check('backup: unchanged data is not backed up again', !!r2.skipped, true);
  await A.DB.set('data:sales', [sale('S3'), sale('S1'), sale('S2')]); await A.settle();
  const r3 = await A.BK.runBackup();
  check('backup: changed data rewrites only the hourly slot', r3.wrote, [hourKey]);
  const dayKey = keys1.find(k => k.startsWith('backup:d:'));
  check('backup: the daily row keeps the FIRST (morning) state', ids((await A.BK.loadBackup(dayKey))['data:sales']), ['S1', 'S2']);
  check('backup: sync ignores backup rows (not pulled into local storage)', [...A.store.keys()].some(k => k.startsWith('backup:')), false);
}
{ // never replace a good hourly slot with a clearly smaller copy
  const big = Array.from({ length: 30 }, (_, i) => sale('B' + i));
  const { server, A } = await twoDevices({ 'data:sales': big });
  const r1 = await A.BK.runBackup(); const hourKey = r1.wrote.find(k => k.startsWith('backup:h:'));
  A.store.set('data:sales', JSON.stringify(big.slice(0, 5)));        // local copy suddenly tiny (bad state)
  const r2 = await A.BK.runBackup(); await A.settle();
  check('backup: smaller copy does not overwrite the good hourly one', [r2.keptEarlier, ids((await A.BK.loadBackup(hourKey))['data:sales']).length], [true, 30]);
}
{ // blocked sync → no backup of a questionable state
  const big = Array.from({ length: 30 }, (_, i) => sale('B' + i));
  const { server, A } = await twoDevices({ 'data:sales': big });
  await A.DB.set('data:sales', []); await A.settle();
  const r = await A.BK.runBackup();
  check('backup: skipped while a save is blocked', /blocked/.test(r.skipped || ''), true);
}
{ // old backups are pruned
  const { server, A } = await twoDevices({ 'data:sales': [sale('S1')] });
  server.rows.set('u1|backup:h:2020010100', { user_id: 'u1', key: 'backup:h:2020010100', value: {}, updated_at: server.norm(server.now()) });
  server.rows.set('u1|backup:d:2020010100'.replace('2020010100', '20200101'), { user_id: 'u1', key: 'backup:d:20200101', value: {}, updated_at: server.norm(server.now()) });
  await A.BK.runBackup({ force: true }); await A.settle();
  check('backup: expired hourly/daily backups pruned', [...server.rows.keys()].filter(k => /2020/.test(k)), []);
}
// restore "add back missing" keeps everything entered since, restores what was lost
{
  const old = [sale('S1'), sale('S2')];
  const { server, A } = await twoDevices({ 'data:sales': old });
  await A.DB.set('data:sales', [sale('N1'), sale('N2'), ...old]); await A.settle();
  const r = await A.BK.runBackup(); const hourKey = r.wrote.find(k => k.startsWith('backup:h:'));
  await A.DB.forceSet('data:sales', old); await A.settle();                          // simulate the loss
  await A.DB.set('data:sales', [sale('LATER'), ...old]); await A.settle();           // work done after the loss
  const dump = await A.BK.loadBackup(hourKey);
  const cmp = A.BK.compareWithCurrent(dump).find(c => c.key === 'data:sales');
  check('restore: compare shows what is missing', [cmp.inBackup, cmp.now, cmp.missing], [4, 3, 2]);
  await A.BK.restoreMissing(dump, ['data:sales']); await A.settle();
  check('restore: lost sales are back AND later work is kept', ids(remoteOf(server, 'data:sales')), ['LATER', 'N1', 'N2', 'S1', 'S2']);
  check('restore: live state refreshed on this device', ids(A.local('data:sales')), ['LATER', 'N1', 'N2', 'S1', 'S2']);
  await A.BK.restoreReplace(dump, ['data:sales']); await A.settle();
  check('restore: replace puts the backup copy back exactly', ids(remoteOf(server, 'data:sales')), ['N1', 'N2', 'S1', 'S2']);
}

// ═════════════════════════ stock must follow the bills (lighter stock, 30 Nov) ═══════════
{ // the app is opened with no network, entries are made, the network comes back
  const server = new FakeServer();
  const first = makeDevice(server, 'A');
  await first.DB.initSync(); await first.settle();
  await first.DB.set('data:items', [{ id: 'lighter', stock: 26 }]); await first.DB.set('data:sales', [sale('S1')]); await first.settle();
  server.failReads = server.failWrites = true;
  const again = makeDevice(server, 'A2', first.store);
  await again.DB.initSync(); await again.settle();
  await again.DB.set('data:sales', [sale('S2'), sale('S1')]); await again.DB.set('data:items', [{ id: 'lighter', stock: 16 }]); await again.settle();
  server.failReads = server.failWrites = false;
  await again.DB.retrySyncNow(); await again.settle();
  check('offline start: the sale reaches the cloud', ids(remoteOf(server, 'data:sales')), ['S1', 'S2']);
  check('offline start: and the stock goes down with it', remoteOf(server, 'data:items'), [{ id: 'lighter', stock: 16 }]);
}
{ // the same, but another device sold some in the meantime: both sales come off
  const server = new FakeServer();
  const first = makeDevice(server, 'A'), other = makeDevice(server, 'B');
  await first.DB.initSync(); await first.settle();
  await first.DB.set('data:items', [{ id: 'lighter', stock: 26 }]); await first.settle();
  await other.DB.initSync(); await other.settle();
  first.pauseRealtime();
  await other.DB.set('data:items', [{ id: 'lighter', stock: 24 }]); await other.settle();
  server.failReads = server.failWrites = true;
  const again = makeDevice(server, 'A2', first.store);
  await again.DB.initSync(); await again.settle();
  await again.DB.set('data:items', [{ id: 'lighter', stock: 16 }]); await again.settle();
  server.failReads = server.failWrites = false;
  await again.DB.retrySyncNow(); await again.settle();
  check('offline start + other device: 26 - 10 - 2 = 14', remoteOf(server, 'data:items'), [{ id: 'lighter', stock: 14 }]);
}
{ // app closed right after saving (no network), opened again later
  const server = new FakeServer();
  const first = makeDevice(server, 'A');
  await first.DB.initSync(); await first.settle();
  await first.DB.set('data:items', [{ id: 'lighter', stock: 26 }]); await first.settle();
  server.failReads = server.failWrites = true;
  first.DB.set('data:items', [{ id: 'lighter', stock: 16 }]);          // closed at once: nothing else runs
  const snapshot = new Map(first.store);
  server.failReads = server.failWrites = false;
  const again = makeDevice(server, 'A2', snapshot);
  await again.DB.initSync(); await again.settle();
  check('closed straight after saving: stock still goes down', remoteOf(server, 'data:items'), [{ id: 'lighter', stock: 16 }]);
}
{ // two saves, only the first reaches the cloud before the app is closed: nothing is taken off twice
  const server = new FakeServer();
  const first = makeDevice(server, 'A');
  await first.DB.initSync(); await first.settle();
  await first.DB.set('data:items', [{ id: 'lighter', stock: 26 }]); await first.settle();
  server.failWrites = true;
  await first.DB.set('data:items', [{ id: 'lighter', stock: 21 }]); await first.settle();
  server.failWrites = false; await first.DB.retrySyncNow(); await first.settle();
  server.failWrites = true;
  await first.DB.set('data:items', [{ id: 'lighter', stock: 16 }]); await first.settle();
  server.failWrites = false;
  const again = makeDevice(server, 'A2', new Map(first.store));
  await again.DB.initSync(); await again.settle();
  check('retry then reopen: 16, not taken off twice', remoteOf(server, 'data:items'), [{ id: 'lighter', stock: 16 }]);
}

// ═════════════════════════ self-healing (missed realtime) ══════════════════════
{ // a device that never hears live updates still catches up on its own
  const { server, A, B } = await twoDevices({ 'data:sales': [sale('S1')] });
  B.pauseRealtime();
  await A.DB.set('data:sales', [sale('A1'), sale('S1')]); await A.settle();
  check('self-heal: silent device is stale before the check', ids(B.local('data:sales')), ['S1']);
  await B.DB.reconcileNow(); await B.settle();
  check('self-heal: periodic check pulls what it missed', ids(B.local('data:sales')), ['A1', 'S1']);
  check('self-heal: and the screen is told', B.seen.some(([k, v]) => k === 'data:sales' && ids(v).includes('A1')), true);
  await B.DB.set('data:sales', [sale('B1'), sale('A1'), sale('S1')]); await B.settle();
  check('self-heal: its next save builds on the fresh copy', ids(remoteOf(server, 'data:sales')), ['A1', 'B1', 'S1']);
}
{ // an oversized realtime event that arrives without its contents
  const { server, A, B } = await twoDevices({ 'data:sales': [sale('S1')] });
  await A.DB.set('data:sales', [sale('A1'), sale('S1')]); await A.settle();
  for (const sub of server.subs) if (sub.device === 'B') sub.handler({ eventType: 'UPDATE', new: { key: 'data:sales', origin_id: 'x' }, old: {} });
  await B.settle();
  check('oversized event: contents fetched instead of guessed', ids(B.local('data:sales')), ['A1', 'S1']);
}
{ // unchanged merges do not remount screens
  const { server, A, B } = await twoDevices({ 'data:sales': [sale('S1')] });
  const before = B.seen.length;
  await B.DB.reconcileNow(); await B.settle();
  check('no-op check does not notify the UI', B.seen.length, before);
}

// ═════════════════════════ database-side guard (old app copies) ═══════════════
{
  const old = Array.from({ length: 8 }, (_, i) => sale('G' + i));
  const { server, A, B } = await twoDevices({ 'data:sales': old });
  server.guard = true;
  // an OLD browser: plain upsert, no del: tag, with an out-of-date copy lacking newer records
  const stale = makeDevice(server, 'OLDAPP');
  const client = server.client('OLDAPP');
  await A.DB.set('data:sales', [sale('NEW1'), ...old]); await A.settle();
  const res = await client.from('kv_store').upsert({ user_id: 'u1', key: 'data:sales', value: old, updated_at: new Date().toISOString(), origin_id: 'old-app' });
  check('guard: old-app stale overwrite is refused by the database', !!res.error, true);
  check('guard: cloud data untouched', ids(remoteOf(server, 'data:sales')).length, 9);
  // a deliberate delete from the NEW app is tagged and allowed
  await A.DB.set('data:sales', [sale('NEW1'), ...old.slice(1)]); await A.settle();    // deletes G0
  check('guard: new-app deliberate delete goes through', ids(remoteOf(server, 'data:sales')).includes('G0'), false);
  // normal additions and edits are untouched by the guard
  await B.DB.set('data:sales', [sale('NEW2'), sale('NEW1'), ...old.slice(1)]); await B.settle();
  check('guard: ordinary saves unaffected (merge + add)', ids(remoteOf(server, 'data:sales')).includes('NEW2'), true);
  check('guard: no pending leftovers anywhere', [A.DB.getSyncStatus().pendingKeys, B.DB.getSyncStatus().pendingKeys], [[], []]);
}

console.log(`\n${failed ? failed + ' FAILED' : 'ALL PASS'} (${passed} passed)`);
process.exit(failed ? 1 : 0);
