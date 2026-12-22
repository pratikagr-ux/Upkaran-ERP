// The agent's day-to-day loop, written so it can be tested without WhatsApp, the AI or the cloud.
import { booksMessage } from './booksReport.js';
import { buildCandidates, pickNext, inr, fmtDate } from './plan.js';
import { canSendOutreach, canReply, nextGapMs, checkDraft, dailyLimit, canPostStatus } from './policy.js';
import { pushConvo } from './agentState.js';
import { normPhone, jidOf, partyPhones } from './phone.js';
import { sanitizeSettings, audienceParties, DEFAULT_AUDIENCE, buyerGroups, stickerFor } from '../../src/agentRules.mjs';
import { ist } from './time.js';
import { createCalendar, addDays } from './calendar.js';
import { THANKS_VARIANT, THANKS_ASK, fill } from './variants.js';
import { createSalesBook } from './sales.js';
import { createStanding, STANCE_LABEL } from './standing.js';
import { createSalesDesk, recordEnquiry } from './salesDesk.js';
import { sanitizeSales, understandSales, matchProducts, matchCategory, fillT, displayName, isNotNow, variantLabel, variantLines } from '../../src/salesKit.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { normText } from '../../src/agentRules.mjs';
import { parseOrderText, describeParsed, orderReady, matchParty } from '../../src/orderText.mjs';
import { parseCommand, amountIn } from './selfCommands.js';
import { billsPdf } from './billsPdf.js';
import { readImageText, amountFromText, pickAmount } from './ocr.js';
import { refsFromText, accountFromText } from '../../src/paymentProofs.mjs';
import { addSticker } from './stickers.js';

export function createAgent({ cfg, loadRows, loadErp, transport, brain, store, erpWriter = null, now = () => Date.now(), rnd = Math.random, log = () => {}, readImage = readImageText }) {
  const { st, save, event } = store;
  st.promises ||= {}; st.promiseAt ||= {};
  if (!st.statementSince) { st.statementSince = ist(now()).ymd; save(); }   // monthly statements start from the next 1st
  let book = null, salesCfg = sanitizeSales(null);
  let erp = null, cands = { payment: [], sales: [] }, refreshedAt = 0, nextSendAt = 0, failures = 0, lastTickAt = 0, dirty = false;
  const startedAt = now();
  const cal = createCalendar({ cfg, st, save, event, brain, now, getErp: () => erp, getBook: () => book });
  const HARD = ['agent is off', 'paused by owner', 'paused from the app', 'outside business hours', 'daily limit reached', 'hourly limit reached'];
  // everything that changes the day's list or sends a message runs one at a time
  let chain = Promise.resolve(), tickRunning = false;
  const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const revalidateIfNew = async () => { if (dirty) { dirty = false; cal.rebuild(); await refreshTests(); } };

  // ── Test customers (party.test = true): what the agent would send them right now, sent only when you press "Send now".
  // No hours, days, gaps or caps apply to them, they never take a place in the daily list, and they never use up its limits.
  const testParties = () => (erp?.state.parties || []).filter(p => p.test);
  async function testRows() {
    if (!erp || !testParties().length) return [];
    const c = buildCandidates(erp, cfg, now(), { promises: st.promises }), out = [];
    for (const p of testParties()) {
      const phone = normPhone(p.phone), sent = st.log.filter(e => e.partyId === p.id && e.dir === 'out' && e.test);
      const row = { partyId: p.id, name: p.name, phoneEnd: phone ? phone.slice(-4) : null, lastSentAt: sent.length ? new Date(sent.at(-1).ts).toISOString() : null };
      if (!phone) { out.push({ ...row, reason: 'no valid WhatsApp number' }); continue; }
      if (st.optouts.includes(phone)) { out.push({ ...row, reason: 'opted out ("Reset test customer" undoes it)' }); continue; }
      const cand = c.payment.find(x => x.partyId === p.id) || c.sales.find(x => x.partyId === p.id);
      if (!cand) { out.push({ ...row, reason: c.excluded[p.id] || 'nothing due: no overdue bill, and not due for a sales check-in' }); continue; }
      let msg; try { msg = await brain.composeOutreach(cand); } catch (e) { out.push({ ...row, kind: cand.kind, reason: 'could not write the message: ' + (e.message || e) }); continue; }
      const chk = checkDraft(msg.text, cand.kind === 'payment' ? cand : { ...cand, balance: 0, bills: [] });
      out.push({ ...row, kind: cand.kind, text: msg.text, source: msg.source, reason: chk.ok ? null : 'blocked by a safety rule: ' + chk.reason,
        info: cand.kind === 'payment' ? { balance: cand.balance, overdueAmount: cand.overdueAmount, maxOverdueDays: cand.maxOverdueDays, promiseDue: cand.promiseDue || null } : { daysSince: cand.daysSince, lastItem: cand.lastItem || '' },
        _cand: chk.ok ? cand : null });
    }
    return out;
  }
  async function refreshTests() { const rows = await testRows(); st.tests = rows.map(({ _cand, ...r }) => r); return rows; }
  async function testSend(partyId) {
    await refresh(true); dirty = false; cal.rebuild();
    const row = (await refreshTests()).find(r => r.partyId === partyId);
    if (!row) return false;
    if (!row._cand) { event({ ts: now(), type: 'plan', status: 'test', name: row.name, partyId, note: 'Test: nothing sent — ' + row.reason }); return true; }
    const gate = canSendOutreach({ cand: row._cand, now: now(), cfg, st });
    if (!gate.ok) { event({ ts: now(), type: 'plan', status: 'test', name: row.name, partyId, note: 'Test: nothing sent — ' + gate.reason }); return true; }
    await deliver({ phone: row._cand.phone, text: row.text, kind: row._cand.kind, cand: row._cand, test: true });
    await refreshTests(); return true;
  }
  function testReset(partyId) {
    const p = testParties().find(x => x.id === partyId); if (!p) return false;
    const phone = normPhone(p.phone);
    st.optouts = st.optouts.filter(x => x !== phone); delete st.promises[partyId];
    if (phone) { delete st.unanswered[phone]; delete st.lastOut[phone]; st.convos[phone] = []; }
    for (const e of st.escalations) if (e.partyId === partyId) e.done = true;
    event({ ts: now(), type: 'plan', status: 'test', name: p.name, partyId, note: 'Test customer reset: opt-out, promises and conversation cleared' });
    save(); return true;
  }

  // switching shadow → live must not inherit "contacted 2 days ago" from pretend sends
  if (st.modeSeen && st.modeSeen !== cfg.mode) { st.lastOut = {}; st.unanswered = {}; st.firstOutreachYmd = null; event({ ts: now(), type: 'mode-change', from: st.modeSeen, to: cfg.mode });
    cal.resetApprovals(); delete st.plan;   // an approval given in shadow mode must not carry over to real sending
  }
  st.modeSeen = cfg.mode;

  // Limits / rules / instructions saved in the app (clamped to hard ceilings) override the .env defaults.
  function applySettings(raw, announce = true) {
    const s = sanitizeSettings(raw);
    Object.assign(cfg, s.limits); cfg.alertPhone = s.alertPhone || ''; cfg.orderAlerts = s.orderAlerts; cfg.statusAudiences = s.statusAudiences; cfg.stickers = s.stickers; salesCfg = s.sales; if (erp) { book = createSalesBook({ erp, cfg, sales: salesCfg, todayYmd: ist(now()).ymd, enquiries: st.enquiries || [] }); brain.setSalesBook?.(book); } brain.setRules?.(s.rules); brain.setInstructions?.(s.instructions); brain.setPayInfo?.(s.payInfo);
    transport?.watchOrderGroups?.(s.orderAlerts && s.orderAlerts.on !== false && s.orderAlerts.fromGroup !== false ? s.orderAlerts.groups : []);
    st.settings = raw; if (announce) { dirty = true; event({ ts: now(), type: 'settings', note: 'settings updated from the app' }); save(); }   // limits may change the calendar: re-plan at the next check
  }
  if (st.settings) applySettings(st.settings, false);
  if (!cfg.stickers) cfg.stickers = sanitizeSettings({}).stickers;

  async function refresh(force = false, maxAgeMs = cfg.refreshMinutes * 60000) {
    if (!force && erp && now() - refreshedAt < maxAgeMs) return;
    erp = await loadErp(await loadRows());
    brain.setErp?.(erp);
    book = createSalesBook({ erp, cfg, sales: salesCfg, todayYmd: ist(now()).ymd, enquiries: st.enquiries || [] }); brain.setSalesBook?.(book);
    cands = buildCandidates(erp, cfg, now(), { promises: st.promises });
    refreshedAt = now(); dirty = true;
    scanPayments(); scanSales(); scanOrders(); checkPromises();
    log(`refreshed: ${cands.payment.length} payment and ${cands.sales.length} sales candidates`);
  }

  // The sign-off: existing customers get none ("— Pratik, Upkaran" is dropped, also from wording saved earlier in Settings);
  // new numbers and introductions are signed "-Pratik Agrawal, Upkaran- Raipur".
  const SIGNATURE = /\s*[—–-]\s*Pratik(?:\s+Agrawal)?\s*,\s*Upkaran(?:\s*-\s*Raipur)?\s*$/i;
  const signed = (text, cand, kind) => {
    const m = typeof text === 'string' && kind !== 'owner' ? SIGNATURE.exec(text) : null;
    if (!m) return text;
    const body = text.slice(0, m.index).trimEnd();
    return !cand || !cand.partyId || cand.tpl === 'intro' ? body + '\n-Pratik Agrawal, Upkaran- Raipur' : body;
  };
  async function deliver({ phone, text, kind, cand, test = false, key = null, origin = null, media = null, extra = null, already = null }) {
    const ts = now();
    text = signed(text, cand, kind);
    let status = 'would-send';
    if (already) status = already;                                   // sent as part of an album
    else if (cfg.mode === 'live') {
      try {
        if (media && media.type === 'image') await transport.sendImage(phone, media.buf, text);
        else if (media && media.type === 'document') await transport.sendDocument(phone, media.buf, media.fileName, text);
        else await transport.send(phone, text);
        status = 'sent'; failures = 0;
      }
      catch (e) {
        status = 'failed'; failures++;
        event({ ts, type: 'send-failed', phone, error: String(e.message || e) });
        if (failures >= 3) { st.paused = true; event({ ts, type: 'auto-paused', reason: '3 sends failed in a row' }); }
      }
    }
    const shown = media ? `[${media.label}]${text ? ' ' + text : ''}` : text;
    st.log.push({ ts, phone, kind, dir: 'out', mode: cfg.mode, status, partyId: cand?.partyId, name: cand?.name, text: shown, ...(test ? { test: true } : {}), ...(key ? { key } : {}), ...(origin ? { origin } : {}), ...(media ? { media: media.type } : {}), ...(extra || {}) });
    event({ ts, type: 'message', dir: 'out', kind, mode: cfg.mode, status, phone, name: cand?.name, text: shown, ...(test ? { test: true } : {}), ...(origin ? { origin } : {}) });
    if (status !== 'failed') {
      if ((kind === 'payment' || kind === 'sales') && !test) {
        st.firstOutreachYmd ||= ist(ts).ymd;
        st.outreachSeq = (st.outreachSeq || 0) + 1;
        (st.lastOut[phone] ||= {})[kind] = ts;
        if (kind === 'payment') st.unanswered[phone] = (st.unanswered[phone] || 0) + 1;
      }
      if (kind !== 'owner') pushConvo(st, phone, 'us', shown, ts);
    }
    if (status !== 'failed' && !media && !already && cand && cand.partyId && MIRROR_KINDS.has(kind)) await mirrorSend({ phone, text, kind, cand, test });
    save();
    return status !== 'failed';
  }
  // A customer with several WhatsApp numbers (party.phone + party.phone2): the same message goes to each of the others
  // (logged as kind "alt", so it does not count as a second reminder or use the daily limit).
  const MIRROR_KINDS = new Set(['payment', 'sales', 'thanks', 'dispatch', 'received']);
  async function mirrorSend({ phone, text, kind, cand, test }) {
    const party = erp && erp.state.parties.find(p => p.id === cand.partyId);
    if (!party) return;
    for (const ph of partyPhones(party).filter(x => x !== phone)) {
      if (st.optouts.includes(ph)) continue;
      const ts = now();
      let status = 'would-send';
      if (cfg.mode === 'live') { try { await transport.send(ph, text); status = 'sent'; } catch (e) { status = 'failed'; event({ ts, type: 'send-failed', phone: ph, error: String(e.message || e) }); } }
      st.log.push({ ts, phone: ph, kind: 'alt', altKind: kind, dir: 'out', mode: cfg.mode, status, partyId: cand.partyId, name: cand.name, text, ...(test ? { test: true } : {}) });
      event({ ts, type: 'message', dir: 'out', kind: 'alt', mode: cfg.mode, status, phone: ph, name: cand.name, text, ...(test ? { test: true } : {}) });
      if (status !== 'failed') pushConvo(st, ph, 'us', text, ts);
    }
  }

  // ── tap-to-answer polls (WhatsApp shows them on every phone; real buttons need the paid Business API).
  //    A tap is handled exactly as if the customer had typed the words on the right.
  const POLLS = {
    pay: { name: 'Jawab dene ke liye neeche tap kijiye 👇', opts: [['✅ Aaj payment kar dunga', 'aaj payment kar dunga'], ['🗓️ Agle hafte kar dunga', 'agle hafte payment kar dunga'], ['📲 QR code bhejiye', 'QR code bhejiye'], ['🏦 Account number bhejiye', 'account number bhejiye'], ['🧾 Bill bhejiye', 'bill bhejiye'], ['💸 Payment kar diya', 'payment kar diya']] },
    cards: { name: 'Aage kya karein? 👇', opts: [['🛒 Order dena hai', 'order dena hai'], ['➕ Isi tarah ke aur models', 'more'], ['📂 Dusri cheezein dikhaiye', 'categories']] },
    received: { name: 'Maal mil gaya? 👇', opts: [['✅ Haan, sab sahi mila', 'mil gaya sab sahi'], ['⏳ Abhi nahi mila', 'maal abhi nahi mila'], ['⚠️ Kuch toota / kam aaya', 'maal damage aaya']] },
  };
  async function sendPoll(phone, type, { cand = null, test = false, drop = [] } = {}) {
    if (!cfg.polls || !transport.sendPoll) return null;
    const P = POLLS[type], opts = P.opts.filter(o => !drop.includes(o[1]));
    let id = null, status = 'would-send';
    if (cfg.mode === 'live') {
      try { id = await transport.sendPoll(phone, P.name, opts.map(o => o[0])); status = 'sent'; }
      catch (e) { status = 'failed'; event({ ts: now(), type: 'send-failed', phone, error: 'poll: ' + String(e.message || e) }); }
    }
    if (id) { const ps = (st.polls ||= {}); ps[id] = { phone, type, at: now(), map: Object.fromEntries(opts) }; for (const k of Object.keys(ps)) if (now() - ps[k].at > 60 * 86400000) delete ps[k]; }
    st.log.push({ ts: now(), phone, kind: 'poll', dir: 'out', mode: cfg.mode, status, partyId: cand?.partyId, name: cand?.name, text: `[Poll] ${P.name} ${opts.map(o => o[0]).join(' · ')}`, ...(test ? { test: true } : {}) });
    save(); return id;
  }

  // ── WhatsApp Business chat labels, kept up to date (chats the agent has talked in, and new numbers).
  //    A few changes at a time: each one is a sync to your phone.
  const LABELS = [['due', 'Payment due', 2], ['old', '90+ days', 1], ['promised', 'Promised', 4], ['lighter', 'Lighter buyer', 5], ['lead', 'New lead', 7]];
  let labelsAt = 0;
  function wantedLabels() {
    const today = ist(now()).ymd, want = {}, add = (ph, k) => { (want[ph] ||= new Set()).add(k); };
    const talked = ph => !!(st.convos?.[ph] || st.lastOut?.[ph]);
    const lighter = buyerGroups(erp.state, { lighterIds: salesCfg.lighterIds || [], todayYmd: today }).lighter;
    for (const p of erp.state.parties || []) {
      const ph = normPhone(p.phone); if (!ph || st.optouts.includes(ph) || p.type === 'supplier' || p.type === 'transporter' || !talked(ph)) continue;
      want[ph] ||= new Set();
      const open = erp.getPartyBills(p).filter(b => b.remaining > 0.5);
      if (open.some(b => b.overdue > 0) && erp.getCustomerBal(p.id) >= cfg.minBalance) add(ph, 'due');
      if (open.some(b => b.daysSince >= 90) && erp.getCustomerBal(p.id) >= cfg.minBalance) add(ph, 'old');
      if ((st.promises?.[p.id] || '') >= today) add(ph, 'promised');
      if (lighter.has(p.id)) add(ph, 'lighter');
    }
    for (const [ph, L] of Object.entries(st.leads || {})) if (now() - (L.last || L.first || 0) < 30 * 86400000 && !(erp.state.parties || []).some(p => partyPhones(p).includes(ph))) add(ph, 'lead');
    return want;
  }
  async function syncLabels(max = 25) {
    if (!cfg.waLabels || cfg.mode !== 'live' || !erp || !transport.labelChat || now() - labelsAt < 20 * 60000) return { action: 'skip' };
    labelsAt = now();
    const L = (st.waLabels ||= { ids: {}, on: {} }), want = wantedLabels();
    let done = 0;
    try {
      for (const [k, name, color] of LABELS) if (!L.ids[k]) { L.ids[k] = await transport.ensureLabel(name, color); save(); }
      for (const ph of new Set([...Object.keys(want), ...Object.keys(L.on)])) {
        const has = new Set(L.on[ph] || []), w = want[ph] || new Set();
        for (const k of [...w].filter(k => !has.has(k))) { if (done >= max) break; await transport.labelChat(ph, L.ids[k], true); has.add(k); done++; }
        for (const k of [...has].filter(k => !w.has(k))) { if (done >= max) break; await transport.labelChat(ph, L.ids[k], false); has.delete(k); done++; }
        if (has.size) L.on[ph] = [...has]; else delete L.on[ph];
        if (done >= max) break;
      }
    } catch (e) { labelsAt = now() - 15 * 60000; event({ ts: now(), type: 'send-failed', error: 'labels: ' + String(e.message || e) }); }   // e.g. not connected yet: try again in 5 minutes
    save(); return { action: 'labels', changes: done };
  }

  // ── WhatsApp Business catalogue: every ready product card is a catalogue product (photo, name, description — no
  //    rates, they differ by customer). Cards that stop being ready (out of stock, switched off) are taken out; a
  //    product of ours deleted on the phone is added again (switch the card off to keep it out). A few changes at a time.
  let catalogAt = 0;
  function wantedCatalog() {
    const selling = new Set((salesCfg.categories || []).map(c => c.cat));
    const desc = it => fillT(book.T.catalogDesc || '{desc}{modelsLine}', { desc: String(it.waDesc || '').trim(),
      modelsLine: it.group && it.variants.length ? '\n\nModels:\n' + variantLines(null, it) : '' }).trim().slice(0, 4900);
    return (book ? book.readyItems : []).filter(it => !selling.size || selling.has(it.cat)).map(it => {
      const w = { id: it.id, name: displayName(it).slice(0, 190), description: desc(it), photo: it.photos[0] };
      return { ...w, sig: createHash('sha1').update([w.name, w.description, w.photo].join('\n')).digest('hex').slice(0, 16) };
    });
  }
  // One-off photo posts into a WhatsApp group: drop a file `group-queue.json` in the state folder —
  //   [{ "group": "November Catalogue", "posts": [{ "image": "<photo url>", "caption": "..." }] }]
  // The agent sends them (a few seconds apart, one batch per check) and renames the file to `group-queue.done.json`.
  async function sendGroupQueue() {
    if (cfg.mode !== 'live' || !transport.sendToGroup) return;
    const dir = String(cfg.stateDir).replace(/\/?$/, '/'), file = dir + 'group-queue.json'; if (!existsSync(file)) return;
    let jobs; try { jobs = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { event({ ts: now(), type: 'send-failed', error: 'group queue: ' + e.message }); renameSync(file, dir + 'group-queue.bad.json'); return; }
    const results = [];
    for (const j of jobs) for (const [i, p] of (j.posts || []).entries()) {
      if (p.sent) continue;
      try { const image = p.image ? await photoBuf(p.image) : null; if (p.image && !image) throw new Error('photo not readable');
        await transport.sendToGroup(j.group, p.caption || '', image); p.sent = now(); event({ ts: now(), type: 'group-post', group: j.group, note: String(p.caption || '').split('\n')[0].slice(0, 80) });
        await new Promise(r => setTimeout(r, 4000 + Math.floor(rnd() * 4000)));
      } catch (e) { p.error = String(e.message || e).slice(0, 160); event({ ts: now(), type: 'send-failed', error: 'group post: ' + p.error }); results.push(p.error); break; }
    }
    writeFileSync(file, JSON.stringify(jobs, null, 1));
    if (jobs.every(j => (j.posts || []).every(p => p.sent))) renameSync(file, dir + 'group-queue.done.json');
  }
  async function syncCatalog(max = 6) {
    if (!cfg.catalog || cfg.mode !== 'live' || !book || !transport.catalogSave || now() - catalogAt < 15 * 60000) return { action: 'skip' };
    catalogAt = now();
    const C = (st.catalog ||= { items: {} }), want = wantedCatalog(), wantIds = new Set(want.map(w => w.id));
    let done = 0;
    try {
      const live = await transport.catalogList(), liveIds = new Set(live.map(p => p.id));
      for (const [id, m] of Object.entries(C.items)) if (!liveIds.has(m.pid)) delete C.items[id];
      for (const p of live) if (wantIds.has(p.retailerId) && !C.items[p.retailerId]) C.items[p.retailerId] = { pid: p.id, sig: '' };
      for (const p of live) { const m = C.items[p.retailerId]; if (m && m.pid === p.id) m.review = p.review || m.review || ''; }
      const gone = Object.entries(C.items).filter(([id]) => !wantIds.has(id));
      if (gone.length) { await transport.catalogDelete(gone.map(([, m]) => m.pid)); for (const [id] of gone) delete C.items[id]; done += gone.length; save(); }
      for (const w of want) {
        if (done >= max) break;
        const m = C.items[w.id]; if (m && m.sig === w.sig) continue;
        const image = await photoBuf(w.photo); if (!image) continue;
        const r = await transport.catalogSave({ productId: m ? m.pid : null, name: w.name, description: w.description, retailerId: w.id, image });
        C.items[w.id] = { pid: r.id, sig: w.sig, review: r.review || (m && m.review) || '', at: now() }; done++; save();
      }
      C.at = now(); C.err = null;
    } catch (e) { catalogAt = now() - 10 * 60000; C.err = String(e.message || e).slice(0, 200); event({ ts: now(), type: 'send-failed', error: 'catalogue: ' + C.err }); }   // try again in 5 minutes
    C.pending = want.filter(w => !C.items[w.id] || C.items[w.id].sig !== w.sig).length;
    save(); return { action: 'catalog', changes: done, pending: C.pending };
  }
  const catalogView = () => { const C = st.catalog || { items: {} }, link = cfg.ownerPhone ? 'https://wa.me/c/' + cfg.ownerPhone : '';
    return { on: !!cfg.catalog, count: Object.keys(C.items).length, pending: C.pending ?? null, at: C.at ? new Date(C.at).toISOString() : null, err: C.err || null, link,
      notApproved: Object.entries(C.items).filter(([, m]) => /REJECT/i.test(m.review || '')).map(([id]) => id) }; };

  // Alerts go to the number saved in Settings (your own WhatsApp), else to the agent's own number ("message yourself").
  const alertTo = () => cfg.alertPhone || cfg.ownerPhone;
  async function notifyOwner(text) {
    if (!alertTo()) { event({ ts: now(), type: 'owner-note-unsent', text }); return; }
    await deliver({ phone: alertTo(), text, kind: 'owner' });
  }

  // ── Payments recorded in the ERP: a thank-you with the new balance, and promises kept / broken.
  const recentPay = (pid, days) => { const from = addDays(ist(now()).ymd, -days); return (erp?.state.payments || []).filter(x => x.partyId === pid && x.date >= from && x.amount > 0); };
  // Quiet entries: while st.quietEntries is on (you are writing up earlier days), what you record gets no automatic message —
  // no thank-you, offer, dispatch or "maal mil gaya?". Balances and reminders still use the entries.
  const quietEntry = x => { const q = st.quietEntries; if (!q) return false; const made = Date.parse(x.createdAt || '') || now(); return made >= q.from && made < q.until; };
  function scanPayments() {
    const today = ist(now()).ymd, from = addDays(today, -3), first = !st.paySeen;
    st.paySeen ||= {}; st.payTold ||= {}; st.thanksQueue ||= [];
    for (const x of erp.state.payments || []) {
      if (!x.id || st.paySeen[x.id] || !x.date || x.date < addDays(today, -10)) continue;
      st.paySeen[x.id] = x.date;
      if (first || quietEntry(x) || !cfg.thankYou || x.date < from || !(x.amount > 0) || !x.partyId) continue;   // first run: everything already there counts as seen
      const q = st.thanksQueue.find(t => t.partyId === x.partyId);
      if (q) q.ids.push(x.id); else st.thanksQueue.push({ partyId: x.partyId, ids: [x.id], at: now() });
    }
    for (const [id, d] of Object.entries(st.paySeen)) if (d < addDays(today, -15)) delete st.paySeen[id];
    save();
    for (const [id, ts] of Object.entries(st.payTold)) if (now() - ts > 30 * 86400000) delete st.payTold[id];
  }
  // A promise whose date has passed (one day's grace): kept if any payment came after it was made.
  function checkPromises() {
    const today = ist(now()).ymd;
    for (const [pid, due] of Object.entries(st.promises)) {
      if (due >= addDays(today, -1)) continue;
      const made = st.promiseAt[pid] ? ist(st.promiseAt[pid]).ymd : addDays(due, -7);
      const kept = (erp.state.payments || []).some(x => x.partyId === pid && x.date >= made && x.amount > 0);
      const p = erp.state.parties.find(x => x.id === pid);
      (st.promiseLog ||= []).push({ partyId: pid, name: p?.name, made, due, kept, at: now() });
      if (st.promiseLog.length > 500) st.promiseLog.splice(0, st.promiseLog.length - 500);
      delete st.promises[pid]; delete st.promiseAt[pid];
      event({ ts: now(), type: 'promise-' + (kept ? 'kept' : 'broken'), partyId: pid, name: p?.name, note: `Promised ${fmtDate(due)} — ${kept ? 'paid' : 'no payment came'}` });
      save();
    }
  }
  const thanksText = (party, ids) => {
    const paid = erp.state.payments.filter(x => ids.includes(x.id)).reduce((a, x) => a + x.amount, 0), bal = Math.max(0, erp.getCustomerBal(party.id));
    return fill(THANKS_VARIANT, { paid: inr(paid), after: bal >= 1 ? `Ab baaki: *${inr(bal)}*` : 'Ab aapka koi baaki nahi hai 👍', ask: bal >= 1 ? THANKS_ASK : '' });
  };
  // They paid at least `thankOfferPct` % of what was due → a second message a few minutes after the thank-you: their regular
  // items and the way to explore more. Less than that: no sales talk.
  function queueOffer(party, paid) {
    if (!cfg.thankOfferPct || !book) return;
    const due = paid + Math.max(0, erp.getCustomerBal(party.id));
    if (!(due > 0) || paid / due * 100 < cfg.thankOfferPct) return;
    st.offerQueue = (st.offerQueue || []).filter(x => x.partyId !== party.id); st.offerQueue.push({ partyId: party.id, at: now() + 4 * 60000 }); save();
  }
  async function sendOffers() {
    if (!erp || !book || !st.offerQueue?.length || st.paused || st.appPaused || cfg.mode === 'off') return;
    for (const q of [...st.offerQueue]) {
      const drop = () => { st.offerQueue = st.offerQueue.filter(x => x !== q); save(); };
      const party = erp.state.parties.find(p => p.id === q.partyId), phone = party && normPhone(party.phone);
      if (!party || !phone || st.optouts.includes(phone) || st.wrongNumbers?.[party.id]?.phone === phone || party.type === 'supplier' || party.type === 'transporter' || now() - q.at > 2 * 86400000) { drop(); continue; }
      if (now() < q.at) continue;
      if (!canReply({ phone, now: now(), cfg, st, test: !!party.test }).ok) continue;
      const text = book.offerText(book.profile(party), ist(now()).ymd);
      if (await deliver({ phone, text, kind: 'sales', cand: { partyId: party.id, name: party.name }, test: !!party.test, extra: { tpl: 'thanksOffer' } })) drop();
      return;                                                  // one message per tick
    }
  }
  // Sent 20 minutes after the payment shows up (a typo fixed in the ERP meanwhile is not thanked), within reply hours.
  async function sendThanks() {
    if (!erp || !st.thanksQueue?.length || st.paused || st.appPaused || cfg.mode === 'off') return;
    const today = ist(now()).ymd;
    for (const q of [...st.thanksQueue]) {
      const drop = () => { st.thanksQueue = st.thanksQueue.filter(x => x !== q); save(); };
      const party = erp.state.parties.find(p => p.id === q.partyId), phone = party && normPhone(party.phone);
      q.ids = q.ids.filter(id => !st.payTold[id] && erp.state.payments.some(x => x.id === id));
      if (!party || !phone || !q.ids.length || st.optouts.includes(phone) || st.wrongNumbers?.[party.id]?.phone === phone || party.type === 'supplier' || party.type === 'transporter' || now() - q.at > 3 * 86400000) { drop(); continue; }
      if (now() - q.at < 20 * 60000) continue;
      if (!canReply({ phone, now: now(), cfg, st, test: !!party.test }).ok) continue;
      if (st.log.some(e => e.kind === 'thanks' && e.partyId === party.id && ist(e.ts).ymd === today)) { for (const id of q.ids) st.payTold[id] = now(); drop(); continue; }
      const paidNow = erp.state.payments.filter(x => q.ids.includes(x.id)).reduce((a, x) => a + x.amount, 0);
      const ok = await deliver({ phone, text: thanksText(party, q.ids), kind: 'thanks', cand: { partyId: party.id, name: party.name }, test: !!party.test });
      if (ok) { for (const id of q.ids) st.payTold[id] = now(); drop(); queueOffer(party, paidNow); }
      return;                                                  // one message per tick
    }
  }
  // ── Sales entered in the ERP: a dispatch message to the customer (15 minutes later, so a quick correction is not sent),
  //    then after `receivedCheckDays` days "maal mil gaya?" — unless the sale was marked delivered in the ERP.
  function scanSales() {
    const today = ist(now()).ymd, first = !st.saleSeen;
    st.saleSeen ||= {}; st.dispatchQueue ||= []; st.receivedQueue ||= [];
    for (const x of erp.state.sales || []) {
      if (!x.id || st.saleSeen[x.id] || !x.date || x.date < addDays(today, -10)) continue;
      st.saleSeen[x.id] = x.date;
      if (first || x.type === 'return' || x.date < addDays(today, -1) || !x.partyId || !(x.items || []).length) continue;   // first run: what is already there counts as sent
      if (!quietEntry(x)) st.dispatchQueue.push({ saleId: x.id, partyId: x.partyId, at: now() });
      (st.photoWatch ||= []).push({ saleId: x.id, partyId: x.partyId, at: now() });   // the bill + bilty photos you send them
    }
    for (const [id, d] of Object.entries(st.saleSeen)) if (d < addDays(today, -15)) delete st.saleSeen[id];
    save();
  }
  const saleLines = sale => (sale.items || []).filter(l => !/^freight$/i.test(String(l.itemName || '').trim()) && !l.bundledJaali && +l.qty > 0)
    .map(l => `• ${String(l.customerName || l.itemName || '').trim()} × ${l.qty}`).join('\n');
  const T2 = () => ({ ...sanitizeSales(null).templates, ...(salesCfg.templates || {}) });
  const dispatchText = sale => fillT(T2().dispatch, { items: saleLines(sale), total: inr(sale.total || 0),
    transportLine: sale.transport ? `Transport: ${sale.transport}${sale.bilty ? ' · LR: ' + sale.bilty : ''}\n` : sale.bilty ? `LR: ${sale.bilty}\n` : '' }).trim();
  const receivedText = sale => fillT(T2().received, { items: saleLines(sale), date: fmtDate(sale.date), total: inr(sale.total || 0), lr: sale.bilty || '' }).trim();
  async function sendDispatch() {
    if (!erp || st.paused || st.appPaused || cfg.mode === 'off') return;
    const bad = party => { const phone = party && normPhone(party.phone); return !party || !phone || st.optouts.includes(phone) || st.wrongNumbers?.[party.id]?.phone === phone || party.type === 'supplier' || party.type === 'transporter'; };
    for (const q of [...(st.dispatchQueue || [])]) {
      const drop = () => { st.dispatchQueue = st.dispatchQueue.filter(x => x !== q); save(); };
      const sale = (erp.state.sales || []).find(x => x.id === q.saleId), party = sale && erp.state.parties.find(p => p.id === sale.partyId);
      if (!cfg.dispatchMsg || !sale || bad(party) || now() - q.at > 2 * 86400000) { drop(); continue; }
      if (now() - q.at < 15 * 60000) continue;
      const phone = normPhone(party.phone);
      if (!canReply({ phone, now: now(), cfg, st, test: !!party.test }).ok) continue;
      const ok = await deliver({ phone, text: dispatchText(sale), kind: 'dispatch', cand: { partyId: party.id, name: party.name }, test: !!party.test, extra: { saleId: sale.id } });
      if (ok) { drop(); if (cfg.receivedCheckDays > 0) { st.receivedQueue.push({ saleId: sale.id, partyId: party.id, due: now() + cfg.receivedCheckDays * 86400000 }); save(); } }
      return;                                                  // one message per tick
    }
    for (const q of [...(st.receivedQueue || [])]) {
      const drop = () => { st.receivedQueue = st.receivedQueue.filter(x => x !== q); save(); };
      if (now() < q.due) continue;
      const sale = (erp.state.sales || []).find(x => x.id === q.saleId), party = sale && erp.state.parties.find(p => p.id === sale.partyId);
      if (!cfg.receivedCheckDays || !sale || sale.delivered || bad(party) || st.receivedOk?.[sale.id] || now() - q.due > 3 * 86400000) { drop(); continue; }
      const phone = normPhone(party.phone);
      if (!canReply({ phone, now: now(), cfg, st, test: !!party.test }).ok) continue;
      if (await deliver({ phone, text: receivedText(sale), kind: 'received', cand: { partyId: party.id, name: party.name }, test: !!party.test, extra: { saleId: sale.id } })) { drop(); await sendPoll(phone, 'received', { cand: { partyId: party.id, name: party.name }, test: !!party.test }); }
      return;
    }
  }
  // ── Sales Orders (made in the app, or typed in WhatsApp "message yourself"): each new one goes to your dispatch
  //    group(s) and number(s) as the ERP's "Dispatch order" message — at any hour (it is for your team).
  function scanOrders() {
    const first = !st.orderSeen; st.orderSeen ||= {}; st.orderQueue ||= [];
    for (const o of erp.state.orders || []) {
      if (!o.id || st.orderSeen[o.id]) continue;
      st.orderSeen[o.id] = now();
      if (first || !o.createdAt || now() - Date.parse(o.createdAt) > 86400000) continue;     // first run: what is already there counts as sent
      st.orderQueue.push({ orderId: o.id, at: now(), done: [...(st.orderFrom?.[o.id]?.done || [])] });
    }
    for (const [id, t] of Object.entries(st.orderSeen)) if (now() - t > 120 * 86400000) delete st.orderSeen[id];
    for (const [id, f] of Object.entries(st.orderFrom || {})) if (now() - f.at > 3 * 86400000) delete st.orderFrom[id];
    save();
  }
  const mergeBundled = items => { const out = []; for (const l of items || []) { if (l.bundledJaali && out.length) { const p = out[out.length - 1]; p.rate = (p.rate || 0) + (l.rate || 0); p.amount = (p.amount ?? p.qty * p.rate) + (l.amount ?? l.qty * l.rate); } else out.push({ ...l }); } return out; };
  function orderMessage(o) {
    const party = erp.state.parties.find(p => p.id === o.partyId), lines = mergeBundled(o.items);
    const totalQty = lines.reduce((a, l) => a + (+l.qty || 0), 0), totalAmount = lines.reduce((a, l) => a + (l.amount ?? (l.qty * l.rate)), 0);
    return erp.applyTemplate('dispatch', { date: fmtDate(o.date), partyName: o.partyName || party?.name || '', city: party?.city || '',
      items: lines.map(l => '• ' + (l.dispatchName || l.itemName) + ' x ' + l.qty + ' pcs @ ' + inr(l.rate) + ' = ' + inr(l.amount ?? (l.qty * l.rate))).join('\n'),
      totalQty, totalAmount: inr(totalAmount), transport: o.transport ? '*Transport:* ' + o.transport + (o.bilty ? ' | LR: ' + o.bilty : '') : '' });
  }
  async function sendOrderAlerts() {
    if (!erp || !st.orderQueue?.length || cfg.mode === 'off') return;
    const oa = cfg.orderAlerts || {}, targets = [...(oa.groups || []).map(g => ({ group: g })), ...(oa.phones || []).map(p => ({ phone: p }))];
    for (const q of [...st.orderQueue]) {
      let waiting = false;
      const o = (erp.state.orders || []).find(x => x.id === q.orderId);
      if (!o || oa.on === false || !targets.length || now() - q.at > 86400000) { st.orderQueue = st.orderQueue.filter(x => x !== q); save(); continue; }
      const text = orderMessage(o);
      for (const t of targets) {
        const key = t.group ? 'g:' + t.group : t.phone; if (q.done.includes(key)) continue;
        let status = 'would-send', err = null;
        if (cfg.mode === 'live') { try { t.group ? await transport.sendToGroup(t.group, text) : await transport.send(t.phone, text); status = 'sent'; } catch (e) { status = 'failed'; err = String(e.message || e); } }
        if (err && /not connected/i.test(err)) { waiting = true; break; }               // WhatsApp is still connecting: keep the order and try again at the next tick
        q.done.push(key);
        st.log.push({ ts: now(), phone: t.phone || t.group, kind: 'orderAlert', dir: 'out', mode: cfg.mode, status, name: t.group || '+' + t.phone, text: text.slice(0, 500), orderId: o.id });
        event({ ts: now(), type: 'message', dir: 'out', kind: 'orderAlert', mode: cfg.mode, status, name: t.group || '+' + t.phone, text: text.slice(0, 300), ...(err ? { note: err } : {}) });
        if (err) await notifyOwner(`⚠️ Could not send the order for ${o.partyName} to ${t.group || '+' + t.phone}: ${err}`);
        save();
      }
      if (waiting) { save(); continue; }
      st.orderQueue = st.orderQueue.filter(x => x !== q); save();
    }
  }
  const ordersChanged = () => serial(async () => { await refresh(true); await sendOrderAlerts(); });

  // ── The bill + bilty photos you send after a sale: if fewer than 2 reached the customer, you are reminded at the end
  //    of the day (for up to 3 days). Photos sent from 2 hours before the sale was entered count.
  async function checkPhotos() {
    if (!erp || !st.photoWatch?.length || (cfg.orderAlerts && cfg.orderAlerts.photoCheck === false)) return;
    const t = ist(now()); if (t.hour < Math.max(10, (cfg.hoursEnd || 18) - 1) || st.photoCheckYmd === t.ymd) return;
    st.photoCheckYmd = t.ymd;
    const missing = [], byParty = {};
    for (const w of st.photoWatch) (byParty[w.partyId] ||= []).push(w);
    for (const [pid, list] of Object.entries(byParty)) {
      const party = erp.state.parties.find(p => p.id === pid), phone = party && normPhone(party.phone);
      list.sort((a, b) => a.at - b.at);
      const sent = phone ? ((st.ownPhotos || {})[phone] || []).filter(x => x.ts >= list[0].at - 2 * 3600e3).length : 0;
      list.forEach((w, i) => { const sale = (erp.state.sales || []).find(x => x.id === w.saleId); w.have = Math.max(0, Math.min(2, sent - 2 * i)); w.gone = !sale || !phone; w.sale = sale; w.party = party; });
    }
    st.photoWatch = st.photoWatch.filter(w => !w.gone && w.have < 2 && now() - w.at < 3.5 * 86400000);
    for (const w of st.photoWatch) missing.push(`• ${w.party.name} — sale of ${fmtDate(w.sale.date)}, ${inr(w.sale.total || 0)}: ${w.have} of 2 photos sent`);
    for (const w of st.photoWatch) { delete w.sale; delete w.party; }
    save();
    if (missing.length) await notifyOwner(`📷 Bill + bilty photos not sent yet:\n${missing.join('\n')}\n\n(Counted from your WhatsApp to each customer. Send them, or switch this reminder off in Settings → New sales orders.)`);
  }

  // ── WhatsApp "message yourself": order … / ok / cancel / status / pause / resume / help
  const HELP = ['Agent commands — type them here, in "message yourself" (anything else here is left alone):',
    '🧾 *order* — first line the party, then one item per line:\n  order Mahaveer Balod\n  TNT plating 4\n  commander brass 2 peti @1025\n  → I read it back; *ok* saves it (and sends it to the dispatch group), *cancel* drops it',
    '💰 *mm 5000* / *upkaran 5000* / *cash 5000* — record a payment (right after a screenshot alert: that customer; else add the name: *mm 5000 Mahaveer kal*) → read back, then *ok*',
    '📅 *follow up Mahaveer 10 dec* — payment WhatsApp on that day (kal / monday / 5 din baad work too); *sales follow up …* for a sales check-in; add *: note* at the end',
    '📸 *send gas stove photos to Mahaveer* / *Mahaveer ko cooker ki photo bhejo* — product cards with their rates, sent now',
    '📝 *note Mahaveer: diwali ke baad dega* — saved in the party\'s follow-up history',
    '📒 *balance Mahaveer* — balance, unpaid bills, last payment, notes',
    '⏸ *hold Mahaveer 7 din* (or *till 15 dec*) · *stop Mahaveer* · *unhold Mahaveer* — their reminders and check-ins',
    '⚙️ *status* · *pause* / *resume* (all customer messages) · *help*'].join('\n\n');
  // ── an order typed as words (self chat "order …", or posted in the dispatch group): party line, item lines, optional transport line
  const transportNames = () => { const S = erp.state; return [...new Set([...(S.orders || []).map(o => o.transport), ...Object.values(S.partyTransport || {}), ...(S.parties || []).filter(p => p.type === 'transporter').map(p => p.name)].map(x => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean))]; };
  function orderParse(t) {
    const S = erp.state, freq = {};
    for (const x of S.sales || []) for (const l of x.items || []) if (l.itemId) freq[l.itemId] = (freq[l.itemId] || 0) + (+l.qty || 1);
    return parseOrderText(t, { parties: S.parties.filter(p => p.type !== 'supplier' && p.type !== 'transporter'), items: (S.items || []).filter(it => it.active !== false), freq, transports: transportNames(),
      prevItemIds: p => new Set((erp.getPrevItems(p.name) || []).map(x => x.item && x.item.id)),
      rateFor: (p, it) => p ? erp.getBestRate(p.name, it.internal || '', it.customer || '', it.sale, it.id) : +it.sale || 0 });
  }
  async function handleSelfChat({ phone, text }) {
    const t = String(text || '').trim(), lo = t.toLowerCase();
    const say = msg => deliver({ phone, text: msg, kind: 'owner' });
    if (!t) return { action: 'self' };
    if (/^(help|commands|madad|\?)$/.test(lo)) { await say(HELP); return { action: 'self-help' }; }
    if (/^status$/.test(lo)) { await say(statusText()); return { action: 'self-status' }; }
    if (/^(books|hisab|hisaab)$/.test(lo)) { await refresh(true); await sendBooks(say, ist(now()).ymd); return { action: 'self-books' }; }
    if (/^(pause|stop agent|rok do)$/.test(lo)) { st.paused = true; save(); await say('⏸ Agent paused. Send "resume" to start again.'); return { action: 'self-pause' }; }
    if (/^(resume|start agent|chalu)$/.test(lo)) { st.paused = false; failures = 0; save(); await say('▶️ Agent resumed.'); return { action: 'self-resume' }; }
    const P = st.pendingOrder && now() - st.pendingOrder.ts < 60 * 60000 ? st.pendingOrder : null;
    const Q = st.pendingPay && now() - st.pendingPay.ts < (st.pendingPay.ttl || 60 * 60000) ? st.pendingPay : null;
    const latest = P && Q ? (Q.ts > P.ts ? 'pay' : 'order') : Q ? 'pay' : P ? 'order' : null;   // "ok" answers the last read-back
    if (latest && /^(ok|okay|haan|han|yes|save|confirm|done|theek|thik)\b/.test(lo)) return latest === 'pay' ? savePay(Q, say) : saveOrder(P, say);
    if (latest && /^(cancel|no|nahi|nhi|chhodo|drop)\b/.test(lo)) { if (latest === 'pay') st.pendingPay = null; else st.pendingOrder = null; save(); await say('❌ Dropped. Nothing was saved.'); return { action: 'self-cancel' }; }
    if (Q && latest === 'pay' && !/\d{3,}/.test(t)) {          // a payment is waiting for your ok: "this is received from <party>", "save that number under that party"
      const wantsSave = /\b(save|add|store)\b[^\n]*\bnumber\b|\bnumber\b[^\n]*\b(save|add|store)\b/i.test(t);
      const from = t.split('\n').map(x => x.match(/(?:^|\b)(?:from|se)\s+(.+)$/i)).find(Boolean);
      if (from) {
        const partyText = from[1].replace(/\s+(?:in|into)\s+(?:cash|mm|upkaran|ashi)\b.*$/i, '').replace(/[.!]+$/, '').trim();
        await refresh(true);
        const f = findParty(partyText); if (!f.party) { await say(f.msg); return { action: 'self-unclear' }; }
        const keep = { fromPhone: Q.fromPhone, proofId: Q.proofId, proofParty: Q.proofParty, savePhone: !!(Q.savePhone || wantsSave) };
        const res = await askPay({ cmd: 'pay', account: Q.account, amount: Q.amount, ymd: Q.ymd, linkTxnId: null }, f.party, say, { lead: `Changed — this payment is from *${f.party.name}*.`, ttl: Q.ttl });
        if (st.pendingPay) { Object.assign(st.pendingPay, keep); save(); }
        if (keep.savePhone && keep.fromPhone) await say(`When you reply *ok*, +${keep.fromPhone} is also saved under ${f.party.name}.`);
        else if (keep.savePhone) await say('I do not have a number for this payment to save.');
        return res;
      }
      if (wantsSave) {
        if (!Q.fromPhone) { await say('I do not have a number for this payment to save.'); return { action: 'self-unclear' }; }
        st.pendingPay.savePhone = true; save();
        const who = (erp.state.parties || []).find(x => x.id === Q.partyId);
        await say(`👍 When you reply *ok*, +${Q.fromPhone} is also saved under ${who ? who.name : 'that party'}.`); return { action: 'self-pay-save-number' };
      }
    }
    if (/^(order|sales order|so)\b/i.test(t)) {
      await refresh(true);
      const r = orderParse(t);
      if (!orderReady(r)) { st.pendingOrder = null; save(); await say(`🧾 Not clear yet:\n${describeParsed(r, inr)}\n\nSend the order again with the ❓ lines fixed (the party's name + city, the item's name, a quantity).`); return { action: 'self-order-unclear' }; }
      st.pendingOrder = { ts: now(), partyId: r.party.id, transport: r.transport, bilty: r.bilty, lines: r.lines.map(l => ({ itemId: l.item.id, qty: l.qty, rate: l.rate })) }; save();
      const oa = cfg.orderAlerts || {}, to = [...(oa.groups || []), ...(oa.phones || []).map(x => '+' + x)];
      await say(`🧾 Sales order — please check:\n${describeParsed(r, inr)}\n\nReply *ok* to save it${to.length && oa.on !== false ? ' and send it to ' + to.join(', ') : ''}, or *cancel*.`);
      return { action: 'self-order-check' };
    }
    const pick = st.pendingPick && now() - st.pendingPick.ts < 30 * 60000 && /^[1-4]$/.test(lo) ? st.pendingPick : null;   // "2" = the 2nd party of "which party?"
    if (pick) { await refresh(true); const party = erp.state.parties.find(p => p.id === pick.ids[+lo - 1]); if (party) return runCommand(pick.c, say, party); }
    const c = parseCommand(t, { todayYmd: ist(now()).ymd });
    if (c) return runCommand(c, say);
    return { action: 'self' };                                   // your own notes: left alone
  }
  // the ERP order for a read-back (party id, lines, transport); null when the party or an item is gone
  function buildOrder(P) {
    const S = erp.state, party = S.parties.find(p => p.id === P.partyId);
    const items = P.lines.map(l => { const it = (S.items || []).find(x => x.id === l.itemId); if (!it) return null;
      return { itemId: it.id, itemName: it.internal || it.name || '', customerName: erp.getItemCustomerName(it.id, it.customer || it.internal || ''), dispatchName: it.dispatchName || it.internal || '',
        qty: l.qty, rate: l.rate, amount: l.qty * l.rate, ...(['Infrared', 'Induction Cooker'].includes(it.cat) ? { warranty: 'no warranty' } : {}),
        availability: (it.stock || 0) < l.qty ? 'outOfStock' : 'available', linkedPoId: null }; });
    if (!party || items.some(x => !x)) return null;
    const sameT = (a, b) => String(a).toLowerCase().replace(/\s+/g, ' ').trim() === String(b).toLowerCase().replace(/\s+/g, ' ').trim();
    const typed = P.transport ? (transportNames().find(x => sameT(x, P.transport)) || P.transport) : '';          // spelled as the ERP already has it
    const transportName = typed || (S.partyTransport || {})[party.id] || (erp.getTopTransportersForCity(party.city) || [])[0] || '';
    const total = items.reduce((a, l) => a + l.amount, 0);
    const order = { id: 'ORD' + now().toString(36).toUpperCase(), date: ist(now()).ymd, partyId: party.id, partyName: party.name, transport: transportName, bilty: P.bilty || '',
      freightMode: 'topay', freightAmt: 0, freightAddToInv: false, creditDays: party.credit || 30, items, total, status: 'pending', createdAt: new Date(now()).toISOString(), via: 'whatsapp' };
    return { order, party, total, transportName };
  }
  async function saveOrder(P, say) {
    if (!erpWriter) { await say('The agent cannot write to the ERP here (no cloud connection). Please enter it in the app.'); return { action: 'self-order-failed' }; }
    await refresh(true);
    const B = buildOrder(P);
    if (!B) { st.pendingOrder = null; save(); await say('The party or an item is no longer in the ERP — nothing saved.'); return { action: 'self-order-failed' }; }
    const { order, party, total, transportName } = B;
    try { await erpWriter.addOrder(order); }
    catch (e) { await say('⚠️ Could not save the order: ' + (e.message || e) + '\nNothing was saved — reply *ok* to try again.'); return { action: 'self-order-failed' }; }
    st.pendingOrder = null; save();
    event({ ts: now(), type: 'order', name: party.name, note: `Sales Order ${order.id} saved from WhatsApp — ${inr(total)}` });
    await say(`✅ Saved: Sales Order for *${party.name}* — ${inr(total)}${transportName ? ' · ' + transportName : ''}. It is in the ERP under Orders (pending).`);
    await refresh(true); await sendOrderAlerts();
    return { action: 'self-order-saved', orderId: order.id };
  }

  // ── an order you post in the dispatch group: saved as a pending Sales Order straight away (no read-back). Only what you post
  //    yourself counts; a post that is not clearly an order is ignored; one that is an order but not fully readable is not saved and
  //    you are told what was unclear. The group already has it, so it is not posted back there (the other numbers still get it).
  async function handleGroupOrder({ group, text, late = false }) {
    const oa = cfg.orderAlerts || {};
    const t = String(text || '').trim(), lines = t.split(/\n|;/).map(x => x.trim()).filter(Boolean);
    if (oa.on === false || oa.fromGroup === false || lines.length < 2 || /DISPATCH ORDER/i.test(t)) return { action: 'group-chatter' };
    await refresh(true);
    const r = orderParse(t);
    if (!((r.party && (r.lines.length || r.unmatched.length)) || (r.partyAlts.length && r.lines.length))) return { action: 'group-chatter' };      // talk in the group, not an order
    if (!erpWriter) { await notifyOwner(`🧾 You posted an order in ${group}, but the agent cannot write to the ERP here — please enter it in the app.`); return { action: 'group-order-failed' }; }
    if (!orderReady(r)) { await notifyOwner(`🧾 You posted an order in ${group}, but I could not read all of it — nothing was saved:\n${describeParsed(r, inr)}\n\nPost it again with the ❓ lines fixed, or send it here as "order …".`); return { action: 'group-order-unclear' }; }
    const P = { partyId: r.party.id, transport: r.transport, bilty: r.bilty, lines: r.lines.map(l => ({ itemId: l.item.id, qty: l.qty, rate: l.rate })) };
    const B = buildOrder(P);
    if (!B) { await notifyOwner(`🧾 You posted an order in ${group}, but the party or an item is no longer in the ERP — nothing was saved.`); return { action: 'group-order-failed' }; }
    const { order, party, total, transportName } = B;
    const sig = o => (o.items || []).map(l => l.itemId + 'x' + l.qty).sort().join(',');
    const dup = (erp.state.orders || []).find(o => o.partyId === party.id && o.status !== 'cancelled' && (!o.createdAt || now() - Date.parse(o.createdAt) < 48 * 3600000) && sig(o) === sig(order));
    if (dup) { await notifyOwner(`🧾 The order you posted in ${group} for *${party.name}* is already in the ERP (${dup.id}) — not saved twice.`); return { action: 'group-order-duplicate', orderId: dup.id }; }
    (st.orderFrom ||= {})[order.id] = { done: ['g:' + group], at: now() };
    try { await erpWriter.addOrder(order); }
    catch (e) { delete st.orderFrom[order.id]; save(); await notifyOwner('⚠️ Could not save the order you posted in ' + group + ': ' + (e.message || e) + '\nNothing was saved — please enter it in the app.'); return { action: 'group-order-failed' }; }
    save();
    event({ ts: now(), type: 'order', name: party.name, note: `Sales Order ${order.id} saved from ${group} — ${inr(total)}` });
    await notifyOwner(`✅ Saved from ${group}${late ? ' (read late — the agent was offline when you posted it)' : ''}: Sales Order for *${party.name}* — ${inr(total)}${transportName ? ' · ' + transportName : ''}.\n${describeParsed(r, inr).split('\n').filter(x => x.startsWith('•')).join('\n')}\nIt is in the ERP under Orders (pending).`);
    await refresh(true); await sendOrderAlerts();
    return { action: 'group-order-saved', orderId: order.id };
  }

  // ── the other "message yourself" commands (see selfCommands.js): follow-up, photos, payment, note, balance, hold
  const ACC_NAME = { upkaran: 'Upkaran A/c', mm: 'MM (Mahamaya)', cash: 'Cash', ashi: 'Ashi ICICI' };
  const dayName = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' }) + ' ' + fmtDate(ymd);
  const newId = p => p + now().toString(36).toUpperCase();
  const customers = () => erp.state.parties.filter(p => p.type !== 'supplier' && p.type !== 'transporter');
  function findParty(text) {
    const r = matchParty(text, customers());
    if (r.party) return { party: r.party };
    const alts = r.alts.slice(0, 4), label = p => p.name + (p.city && !String(p.name).toLowerCase().includes(String(p.city).toLowerCase()) ? ', ' + p.city : '');
    return { alts, msg: !text ? '❓ Which party? Add the party name.' : alts.length
      ? `❓ Which party is "${text}"?\n${alts.map((p, i) => `*${i + 1}* — ${label(p)}`).join('\n')}\nReply with the number, or send it again with the full name.`
      : `❓ No party called "${text}" in the ERP. Send it again with the name as in the ERP.` };
  }
  async function writeErp(key, change, say) {
    if (!erpWriter) { await say('The agent cannot write to the ERP here (no cloud connection). Please do it in the app.'); return false; }
    try { return await erpWriter.update(key, change); }
    catch (e) { await say('⚠️ Could not save: ' + (e.message || e) + '\nNothing was saved.'); return false; }
  }
  // What a customer wrote back, kept in the party's follow-up history in the ERP (done = information only; a promise stays open
  // on its date). Never alerts; a failed save is only logged.
  async function noteReply(party, { text, ts, label, type = 'payment', tags = ['reply'], followUpDate = null, extra = '' }) {
    if (!cfg.noteReplies || !erpWriter || !party || party.test) return false;
    const resp = (`"${String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160)}"` + (extra ? ' — ' + extra.slice(0, 140) : '')).slice(0, 320), day = ist(ts || now()).ymd;
    const fu = { id: newId('FU'), partyId: party.id, partyName: party.name, date: day, response: resp, tags, followUpDate, label, type, status: followUpDate ? 'open' : 'done', via: 'whatsapp-reply' };
    try {
      const saved = await erpWriter.update('data:followups', list => { const l = Array.isArray(list) ? list : []; return l.some(x => x.via === 'whatsapp-reply' && x.partyId === party.id && x.date === day && x.response === resp) ? null : [fu, ...l]; });
      if (saved) event({ ts: now(), type: 'note', partyId: party.id, name: party.name, note: `Reply noted in the ERP: ${label}` });
      return !!saved;
    } catch (e) { event({ ts: now(), type: 'error', note: 'could not note a reply in the ERP: ' + (e.message || e) }); return false; }
  }
  const REPLY_LABEL = { promise_to_pay: 'Customer replied: promise', paid_claim: 'Customer says paid', dispute: 'Customer replied: dispute', question: 'Customer replied: question', stop: 'Asked to stop messages', wrong_number: 'Wrong number', other: 'Customer replied' };

  async function runCommand(c, say, forced = null) {
    await refresh(true);
    const today = ist(now()).ymd;
    if (c.cmd === 'pay' && !c.partyText) {                           // "mm 5000" right after a screenshot alert: that customer
      const L = st.lastShot && now() - st.lastShot.ts < 2 * 86400000 ? st.lastShot : null;
      const party = L && erp.state.parties.find(p => p.id === L.partyId);
      if (!party) { await say('❓ Whose payment? Add the party: e.g. *mm 5000 Mahaveer Balod*'); return { action: 'self-unclear' }; }
      return askPay({ ...c, ymd: c.ymd || L.ymd }, party, say);
    }
    if (c.cmd === 'photos' && (c.unclear || !c.whatText || !c.partyText)) { await say('❓ Write it like: *send gas stove photos to Mahaveer Balod* or *Mahaveer ko cooker ki photo bhejo*'); return { action: 'self-unclear' }; }
    const f = forced ? { party: forced } : findParty(c.partyText);
    if (!f.party) { st.pendingPick = f.alts && f.alts.length ? { ts: now(), c, ids: f.alts.map(p => p.id) } : null; save(); await say(f.msg); return { action: 'self-unclear' }; }
    st.pendingPick = null;
    const party = f.party;
    if (c.cmd === 'pay') return askPay(c, party, say);
    if (c.cmd === 'followup') {
      if (!c.ymd) { await say(`❓ On which date? e.g. *follow up ${party.name} 10 dec* (or kal / monday / 5 din baad)`); return { action: 'self-unclear' }; }
      if (c.ymd < today) { await say(`❓ ${fmtDate(c.ymd)} has gone — pick today or a later date.`); return { action: 'self-unclear' }; }
      if (!normPhone(party.phone)) { await say(`⚠️ ${party.name} has no phone number in the ERP — the follow-up WhatsApp could not go. Add the number first.`); return { action: 'self-unclear' }; }
      const fu = { id: newId('FU'), partyId: party.id, partyName: party.name, date: today, response: c.note || (c.type === 'sales' ? 'Sales follow-up scheduled' : 'Payment follow-up scheduled'),
        tags: [c.type === 'sales' ? 'sales-followup' : 'promise'], followUpDate: c.ymd, label: c.type === 'sales' ? 'Sales follow-up' : 'Payment follow-up', type: c.type, status: 'open', wa: true, waText: null, via: 'whatsapp' };
      if (!await writeErp('data:followups', list => [fu, ...(Array.isArray(list) ? list : [])], say)) return { action: 'self-failed' };
      event({ ts: now(), type: 'decision', name: party.name, intent: 'followup', note: `Follow-up set from WhatsApp for ${fmtDate(c.ymd)}` });
      await refresh(true); dirty = true;
      await say(`✅ ${c.type === 'sales' ? 'Sales' : 'Payment'} follow-up set: *${party.name}* on *${dayName(c.ymd)}*${c.note ? '\nNote: ' + c.note : ''}\nThe WhatsApp is in that day's list for your OK.`);
      return { action: 'self-followup', id: fu.id };
    }
    if (c.cmd === 'note') {
      if (!c.note) { await say(`❓ Write the note after a colon: *note ${party.name}: diwali ke baad dega*`); return { action: 'self-unclear' }; }
      const fu = { id: newId('FU'), partyId: party.id, partyName: party.name, date: today, response: c.note, tags: ['note'], followUpDate: null, label: 'Note', type: 'payment', status: 'open', via: 'whatsapp' };
      if (!await writeErp('data:followups', list => [fu, ...(Array.isArray(list) ? list : [])], say)) return { action: 'self-failed' };
      await say(`📝 Noted for *${party.name}*: "${c.note}"\n(In the ERP under the party's follow-up history.)`);
      return { action: 'self-note', id: fu.id };
    }
    if (c.cmd === 'balance') { await say(balanceText(party)); return { action: 'self-balance' }; }
    if (c.cmd === 'hold' || c.cmd === 'stopParty' || c.cmd === 'unhold') {
      const keys = ['payment:' + party.id, 'sales:' + party.id]; st.holds ||= {};
      if (c.cmd === 'unhold') { for (const k of keys) delete st.holds[k]; dirty = true; save(); await say(`▶️ ${party.name}: reminders and check-ins are back on their normal days.`); return { action: 'self-unhold' }; }
      if (c.cmd === 'stopParty') { for (const k of keys) st.holds[k] = { stop: true, at: now(), why: 'Stopped by you on WhatsApp' }; dirty = true; save(); await say(`⏹ ${party.name}: no payment reminders or sales check-ins until you send *unhold ${party.name}*.`); return { action: 'self-stop' }; }
      const until = c.ymd && c.ymd > today ? c.ymd : addDays(today, 7);
      for (const k of keys) st.holds[k] = { until, at: now(), why: 'Held by you on WhatsApp' };
      dirty = true; save();
      await say(`⏸ ${party.name}: nothing goes to them until *${dayName(until)}*${c.ymd ? '' : ' (7 days — add a date to change it)'}.`);
      return { action: 'self-hold' };
    }
    if (c.cmd === 'photos') {
      const phone = normPhone(party.phone);
      if (!phone) { await say(`⚠️ ${party.name} has no phone number in the ERP.`); return { action: 'self-unclear' }; }
      if (!book) { await say('Product cards are not loaded yet — try again in a minute.'); return { action: 'self-failed' }; }
      const cat = matchCategory(c.whatText, salesCfg.categories);
      let items = cat ? book.cardsIn(cat.cat) : [];
      if (!items.length) { const m = matchProducts(c.whatText, book.cards, salesCfg.categories); items = m.filter(x => x.score >= m[0].score - 1).slice(0, 6).map(x => x.item); }
      if (!items.length) { await say(`❓ No product card matches "${c.whatText}". Cards that are ready: WhatsApp Agent → Product cards.`); return { action: 'self-unclear' }; }
      const cand = { kind: 'sales', partyId: party.id, name: party.name, phone };
      const r = await sendCards({ phone, party, cand, test: !!party.test, items, max: 10 });
      const conv = ((st.salesConv ||= {})[phone] ||= { cat: null, shown: [] });
      conv.cat = cat ? cat.cat : (items[0].cat || conv.cat); conv.shown = [...new Set([...(conv.shown || []), ...r.sent.map(it => it.id)])].slice(-60); conv.ts = now(); save();
      event({ ts: now(), type: 'decision', name: party.name, intent: 'photos', note: `Sent ${r.n} photo(s) on your command: ${c.whatText}` });
      await say(r.n ? `📸 Sent ${r.n} photo${r.n === 1 ? '' : 's'} to *${party.name}*: ${r.sent.slice(0, r.n).map(displayName).join(', ')}${items.length > r.sent.length ? `\n(${items.length - r.sent.length} more not sent — today's limit for one chat)` : ''}${cfg.mode !== 'live' ? '\n(Agent is not live: nothing actually went.)' : ''}` : `⚠️ The photos could not be sent to ${party.name}.`);
      return { action: 'self-photos', n: r.n };
    }
    return { action: 'self' };
  }
  function balanceText(party) {
    const bal = erp.getCustomerBal(party.id), bills = erp.getPartyBills(party).filter(b => b.remaining > 0.5).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const pays = (erp.state.payments || []).filter(x => x.partyId === party.id && x.amount > 0).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const lastSale = (erp.state.sales || []).filter(x => x.partyId === party.id).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
    const fus = (erp.state.followups || []).filter(x => x.partyId === party.id).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const nextFu = fus.find(x => x.status === 'open' && x.followUpDate && x.followUpDate >= ist(now()).ymd), lastNote = fus.find(x => x.response);
    const h = (st.holds || {})['payment:' + party.id];
    const L = [`📒 *${party.name}*${party.city && !String(party.name).includes(party.city) ? ', ' + party.city : ''}`, `Balance: *${inr(Math.max(0, bal))}*${bal < -0.5 ? ` (advance ${inr(-bal)})` : ''}`];
    if (bills.length) L.push(`Unpaid bills (${bills.length}):\n` + bills.slice(0, 6).map(b => `• ${fmtDate(b.date)} — ${inr(b.remaining)} (${b.daysSince} din)`).join('\n') + (bills.length > 6 ? `\n• … ${bills.length - 6} more` : ''));
    if (pays[0]) L.push(`Last payment: ${inr(pays[0].amount)} on ${fmtDate(pays[0].date)}`);
    if (lastSale) L.push(`Last sale: ${inr(lastSale.total || 0)} on ${fmtDate(lastSale.date)}`);
    if (nextFu) L.push(`Follow-up: ${fmtDate(nextFu.followUpDate)}`);
    if (lastNote) L.push(`Last note (${fmtDate(lastNote.date)}): ${String(lastNote.response).slice(0, 120)}`);
    if (h) L.push(h.stop ? 'Reminders: stopped by you' : `Reminders held till ${fmtDate(h.until)}`);
    if (!normPhone(party.phone)) L.push('⚠️ No phone number in the ERP');
    return L.join('\n');
  }
  // a payment: read back first (money in the books can't be deleted by the agent), then *ok*
  async function askPay(c, party, say, opts = {}) {
    const today = ist(now()).ymd, ymd = c.ymd || today;
    if (ymd > today) { await say(`❓ ${fmtDate(ymd)} is in the future — a received payment needs today's or an earlier date.`); return { action: 'self-unclear' }; }
    const near = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= 3 * 86400000;
    const credit = c.linkTxnId ? (erp.state.txns || []).find(t => t.id === c.linkTxnId && !t.partyId) : (erp.state.txns || []).find(t => t.type === 'receipt' && !t.partyId && t.account === c.account && Math.abs(t.amount - c.amount) < 0.5 && near(t.date, ymd));
    const dup = (erp.state.payments || []).find(x => x.partyId === party.id && Math.abs(x.amount - c.amount) < 0.5 && near(x.date, ymd));
    const bal = erp.getCustomerBal(party.id), short = String(party.name).split(',')[0].trim().toLowerCase();
    st.pendingPay = { ts: now(), partyId: party.id, account: c.account, amount: c.amount, ymd, linkTxnId: credit ? credit.id : null, ...(opts.ttl ? { ttl: opts.ttl } : {}) }; save();
    const after = `Balance now ${inr(Math.max(0, bal))} → after ${bal - c.amount < -0.5 ? 'advance ' + inr(c.amount - bal) : inr(bal - c.amount)}`;
    const body = opts.lead
      ? `💰 ${opts.lead}\n*${inr(c.amount)}* recvd from *${party.name}* in *${ACC_NAME[c.account]}* (${dayName(credit ? credit.date : ymd)}) — record it?\n${after}`
      : `💰 Record payment — please check:\nParty: *${party.name}*\n*${inr(c.amount)}* into *${ACC_NAME[c.account]}* on ${dayName(credit ? credit.date : ymd)}\n${after}`;
    await say(body +
      (credit ? `\n\nThis matches a bank credit already in the books (${fmtDate(credit.date)}${credit.importDesc ? ' — ' + String(credit.importDesc).slice(0, 50) : ''}): it will be *linked* to ${party.name}, not added twice.` : '') +
      (dup ? `\n\n⚠️ ${inr(dup.amount)} from them on ${fmtDate(dup.date)} is already recorded (${ACC_NAME[dup.account] || dup.account}). Is this a second payment?` : '') +
      `\n\nReply *ok* to save it, or *cancel*.${opts.lead ? `\nSomething wrong? Send it again corrected, e.g. *${c.amount} recvd from ${short} in cash*` : ''}`);
    return { action: 'self-pay-check' };
  }
  // A customer says they paid (words or a screenshot) and it is not in the books: the agent reads the amount it can find
  // (a number in their message, or a bank credit in the ERP that matches their name) and asks you in "message yourself"
  // whether to record it — you answer ok, or send it again corrected. Never saved without your ok.
  const ownerSay = msg => deliver({ phone: cfg.ownerPhone || alertTo(), text: msg, kind: 'owner' });
  function usualAccount(pid) {
    const pays = (erp.state.payments || []).filter(x => ACC_NAME[x.account]), count = list => { const m = {}; for (const x of list) m[x.account] = (m[x.account] || 0) + 1; return Object.entries(m).sort((a, b) => b[1] - a[1])[0]?.[0] || null; };
    const mine = pays.filter(x => x.partyId === pid).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return (mine[0] && mine[0].account) || count(pays) || 'upkaran';
  }
  function creditFor(party) {
    const from = addDays(ist(now()).ymd, -7), words = String(party.name).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4);
    const hits = (erp.state.txns || []).filter(t => t.type === 'receipt' && !t.partyId && t.importDesc && t.date >= from && t.amount > 0 && words.some(w => String(t.importDesc).toLowerCase().includes(w)));
    return hits.length === 1 ? hits[0] : null;
  }
  async function proposePayment(party, { text = '', ts, why, into = null }) {
    if (!erpWriter || !(cfg.ownerPhone || alertTo())) return false;
    const asked = (st.payAsked ||= {})[party.id];
    if (asked && now() - asked < 6 * 3600000) return false;
    let amount = null, account = null, linkTxnId = null;
    const a = amountIn(String(text || '')); if (a && a.amount >= 100) amount = a.amount;
    const cr = creditFor(party);
    if (cr && (!amount || Math.abs(cr.amount - amount) < 0.5)) { amount = cr.amount; account = cr.account; linkTxnId = cr.id; }
    if (!amount) return false;                       // no amount to go by: you get the usual alert (with the bank hints) and can type "mm 5000"
    st.payAsked[party.id] = now(); save();
    await refresh(true);
    await askPay({ cmd: 'pay', account: account || into || usualAccount(party.id), amount, ymd: ist(ts || now()).ymd, linkTxnId }, party, ownerSay, { lead: why, ttl: 12 * 3600000 });
    event({ ts: now(), type: 'decision', name: party.name, intent: 'payment-proposed', note: `${inr(amount)} — asked you to record it` });
    return true;
  }
  async function savePay(Q, say) {
    await refresh(true);
    // approved or typed in the app after I asked: saying ok here must not book it a second time
    if (!Q.linkTxnId && (erp.state.txns || []).some(t => t.partyId === Q.partyId && Math.abs(t.amount - Q.amount) < 0.5 && Date.parse(t.createdAt || 0) > Q.ts)) {
      st.pendingPay = null; save(); await say('✅ That payment is already recorded in the ERP — nothing saved again.'); return { action: 'self-pay-already' };
    }
    const party = erp.state.parties.find(p => p.id === Q.partyId);
    if (!party) { st.pendingPay = null; save(); await say('That party is no longer in the ERP — nothing saved.'); return { action: 'self-pay-failed' }; }
    const stamp = new Date(now()).toISOString(), note = 'Recorded from WhatsApp';
    let txnId = null, date = Q.ymd, account = Q.account, amount = Q.amount;
    if (Q.linkTxnId) {
      let gone = false;
      const ok = await writeErp('data:txns', list => { const i = list.findIndex(t => t.id === Q.linkTxnId); if (i < 0 || list[i].partyId) { gone = true; return null; }
        const t = list[i]; date = t.date; account = t.account; amount = t.amount; txnId = t.id;
        const next = list.slice(); next[i] = { ...t, type: 'party_payment', partyId: party.id, partyName: party.name, payee: party.name, notes: t.notes || note }; return next; }, say);
      if (!ok) { if (gone) { st.pendingPay = null; save(); await say('That bank credit was linked or changed meanwhile (in the app?) — nothing saved. Check it in Accounts.'); } return { action: 'self-pay-failed' }; }
    } else {
      txnId = newId('TXN');
      const t = { id: txnId, date, type: 'party_payment', account, amount, payee: party.name, partyId: party.id, partyName: party.name, notes: note, createdAt: stamp, via: 'whatsapp' };
      if (!await writeErp('data:txns', list => [t, ...(Array.isArray(list) ? list : [])], say)) return { action: 'self-pay-failed' };
    }
    const pmt = { id: newId('PMT'), txnId, date, partyId: party.id, partyName: party.name, amount, account, notes: note };
    if (!await writeErp('data:payments', list => [pmt, ...(Array.isArray(list) ? list : [])], say)) {
      st.pendingPay = null; save();
      await say(`⚠️ The Accounts entry was saved but the customer payment record was not — open Accounts in the app and fix ${party.name}'s ${inr(amount)}.`);
      return { action: 'self-pay-failed' };
    }
    let savedNo = '';
    if (Q.proofId && Q.proofParty && Q.proofParty !== party.id) {                       // the screenshot belongs to the party you named
      try { await erpWriter.update('data:paymentProofs', list => (Array.isArray(list) ? list : []).map(x => x.id === Q.proofId ? { ...x, partyId: party.id, partyName: party.name } : x)); } catch { /* the payment itself is saved */ }
    }
    if (Q.savePhone && Q.fromPhone && !partyPhones(party).includes(Q.fromPhone)) {      // their other number, kept as a second number
      const ten = Q.fromPhone.slice(-10);
      try { if (await erpWriter.update('data:parties', list => (Array.isArray(list) ? list : []).map(x => x.id === party.id ? (x.phone ? { ...x, phone2: [x.phone2, ten].filter(Boolean).join(', ') } : { ...x, phone: ten }) : x))) savedNo = ten; } catch { /* told below */ }
      if (!savedNo) await say(`⚠️ The payment is saved, but I could not save the number +${Q.fromPhone} under ${party.name} — please add it in the app.`);
    }
    st.pendingPay = null; save();
    event({ ts: now(), type: 'decision', name: party.name, intent: 'payment-recorded', note: `${inr(amount)} into ${ACC_NAME[account]} recorded from WhatsApp` });
    await refresh(true);
    const bal = Math.max(0, erp.getCustomerBal(party.id));
    await say(`✅ Recorded: *${inr(amount)}* from *${party.name}* into ${ACC_NAME[account]} (${fmtDate(date)}). Balance now *${inr(bal)}*.${savedNo ? `\n📞 +91${savedNo} is now saved as another number of ${party.name}.` : ''}${date >= addDays(ist(now()).ymd, -3) ? '\nThey get the thank-you with the new balance in about 20 minutes.' : ''}`);
    return { action: 'self-pay-saved', txnId };
  }

  // "mil gaya", "sab sahi hai" after a dispatch / "maal mil gaya?" message (4 days): noted, nothing to answer or tell you
  const RECEIVED_OK = /\b(mil gaya|mil gya|mil gaye|mil gye|mil gyi|mil gayi|aa gaya|aa gya|aa gaye|aa gye|pahuch gaya|pahunch gaya|pahuch gya|received|recieved|sab sahi|sab theek|sab thik|sahi hai|sahi salamat|theek hai|thik hai)\b|मिल गया|आ गया|सब सही|ठीक है/i;
  const RECEIVED_BAD = /\b(nahi|nhi|nai|kam|tuta|toota|toot|tut|phuta|broken|damage|damaged|kharab|missing|galat|but|lekin|par)\b|नहीं|कम|टूट|खराब|गलत|\?/i;
  function receivedReply(phone, party, text) {
    const e = [...st.log].reverse().find(x => x.phone === phone && x.dir === 'out' && (x.kind === 'dispatch' || x.kind === 'received') && x.saleId);
    if (!e || now() - e.ts > 4 * 86400000 || !RECEIVED_OK.test(text) || RECEIVED_BAD.test(text)) return false;
    (st.receivedOk ||= {})[e.saleId] = now();
    st.receivedQueue = (st.receivedQueue || []).filter(q => q.saleId !== e.saleId);
    event({ ts: now(), type: 'decision', name: party.name, intent: 'received', note: `Got the goods ("${String(text).slice(0, 60)}")` });
    return true;
  }
  // "Paid" / a screenshot: a payment recorded in the last 5 days that we haven't told them about → confirm it.
  function confirmRecentPayment(party) {
    const fresh = recentPay(party.id, 5).filter(x => !st.payTold[x.id]);
    if (!fresh.length) return null;
    const paid = fresh.reduce((a, x) => a + x.amount, 0), bal = Math.max(0, erp.getCustomerBal(party.id));
    for (const x of fresh) st.payTold[x.id] = now();
    if (st.thanksQueue) st.thanksQueue = st.thanksQueue.filter(q => q.partyId !== party.id);
    queueOffer(party, paid);
    return `Ji bhaiya 🙏 *${inr(paid)}* ka payment mil gaya hai (${[...new Set(fresh.map(x => fmtDate(x.date)))].join(', ')}). Dhanyawad!\n${bal >= 1 ? `Ab baaki: *${inr(bal)}*${THANKS_ASK}` : 'Ab aapka koi baaki nahi hai 👍'}`;
  }
  // Otherwise: bank credits of the last 7 days not linked to any customer, for you to match (names in the narration first).
  function bankHint(party) {
    const from = addDays(ist(now()).ymd, -7), words = String(party.name).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4);
    const free = (erp.state.txns || []).filter(t => t.type === 'receipt' && !t.partyId && t.importDesc && t.date >= from && t.amount > 0)
      .map(t => ({ t, hit: words.some(w => String(t.importDesc).toLowerCase().includes(w)) })).sort((a, b) => b.hit - a.hit || b.t.date.localeCompare(a.t.date)).slice(0, 5);
    if (!free.length) return 'No payment from them is recorded in the last 5 days, and no unlinked bank credit in the last 7 days (import the bank statement to check).';
    return 'No payment from them recorded in the last 5 days. Bank credits not linked to a customer (last 7 days):\n' + free.map(({ t, hit }) => `• ${inr(t.amount)} on ${fmtDate(t.date)} — ${String(t.importDesc).slice(0, 60)}${hit ? ' ← name matches' : ''}`).join('\n');
  }

  // Customers to phone today: no reply to several reminders, or a broken payment promise — with what they owe.
  function callList(standing) {
    if (!erp) return [];
    const out = [], cut = addDays(ist(now()).ymd, -60);
    for (const p of erp.state.parties) {
      if (p.test || p.type === 'supplier' || p.type === 'transporter') continue;
      const phone = normPhone(p.phone), bal = erp.getCustomerBal(p.id);
      if (bal < cfg.minBalance) continue;
      const why = [], n = phone ? st.unanswered?.[phone] || 0 : 0;
      if (n >= cfg.maxUnansweredPayment) why.push(`No reply to ${n} reminders`);
      const broken = (st.promiseLog || []).filter(x => x.partyId === p.id && !x.kept && x.due >= cut);
      if (broken.length) why.push(`Broke ${broken.length > 1 ? broken.length + ' payment promises' : 'a payment promise'} (${fmtDate(broken.at(-1).due)})`);
      if (!why.length) continue;
      const open = erp.getPartyBills(p).filter(b => b.remaining > 0.5 && b.date >= '2000');
      out.push({ partyId: p.id, name: p.name, city: p.city || '', balance: Math.round(bal), oldestDays: open.length ? Math.max(...open.map(b => b.daysSince)) : null, reasons: why });
    }
    for (const r of (standing && standing.rows) || []) {            // big buyers who are very late, and others the rules say to phone
      if (!r.call || out.some(o => o.partyId === r.partyId)) continue;
      const p = erp.state.parties.find(x => x.id === r.partyId);
      out.push({ partyId: r.partyId, name: r.name, city: (p && p.city) || '', balance: r.bal, oldestDays: r.paceAge || null, reasons: [r.value === 'key' ? `Big buyer (${inr(r.y1)} a year) — a call works better than reminders` : r.reason] });
    }
    return out.sort((a, b) => b.balance - a.balance).slice(0, 60);
  }

  // Phase 1 preview: how each customer with a balance would be handled by the recovery/sales rules (nothing is applied yet).
  function standingView() {
    if (!erp) return { rows: [], counts: {} };
    const stand = createStanding({ erp, cfg, st, todayYmd: ist(now()).ymd, thresholds: cfg.standing || {} }), rows = [];
    for (const p of erp.state.parties) {
      if (p.test || p.type === 'supplier' || p.type === 'transporter') continue;
      if (erp.getCustomerBal(p.id) < cfg.minBalance) continue;
      rows.push(stand.of(p));
    }
    const counts = {}; for (const r of rows) counts[r.stance] = (counts[r.stance] || 0) + 1;
    // Recovery desk: what the reminders brought in over the last 30 days, and who needs a different approach
    const since = now() - 30 * 86400000, ymd = ist(since).ymd, chased = {};
    for (const e of st.log) if (e.dir === 'out' && e.kind === 'payment' && !e.test && e.status !== 'failed' && e.partyId) (chased[e.partyId] ||= []).push(e.ts);
    let got = 0; const payers = new Set();
    for (const x of erp.state.payments) if (x.partyId && x.date >= ymd && x.amount > 0 && (chased[x.partyId] || []).some(ts => ts < Date.parse(x.date + 'T23:59:59+05:30') && ts > Date.parse(x.date + 'T00:00:00+05:30') - 14 * 86400000)) { got += x.amount; payers.add(x.partyId); }
    const pl = (st.promiseLog || []).filter(x => x.at >= since), by = f => rows.filter(f).sort((a, b) => b.bal - a.bal);
    const desk = { recovered: Math.round(got), recoveredFrom: payers.size, promisesKept: pl.filter(x => x.kept).length, promisesBroken: pl.filter(x => !x.kept).length,
      stuck: by(r => r.stance === 'recovery' && (r.unanswered >= 3 || (r.paceAge >= 90 && !r.replied))).slice(0, 25), small: by(r => r.stance === 'light-sales').slice(0, 25),
      keyLate: by(r => r.value === 'key' && r.paceAge >= 45 && r.stance !== 'none').slice(0, 25), owed: Math.round(rows.reduce((a, r) => a + r.bal, 0)) };
    return { rows: rows.sort((a, b) => b.bal - a.bal), counts, labels: STANCE_LABEL, applied: !!cfg.standingOn, desk };
  }

  function salesDeskView() {
    if (!erp) return null;
    try { return createSalesDesk({ erp, st, book, cfg, todayYmd: ist(now()).ymd }).view(); } catch (e) { event({ ts: now(), type: 'error', note: 'sales desk: ' + e.message }); return null; }
  }

  // One step of outreach: at most one message, and only when every rule allows it.
  async function tick() {
    if (cfg.mode === 'off') return { action: 'off' };
    if (tickRunning) return { action: 'busy' };
    tickRunning = true;
    try { return await serial(async () => { await refresh(); await sendThanks(); await sendOffers(); await sendDispatch(); await sendOrderAlerts(); await checkPhotos(); await syncLabels(); await syncCatalog(); await sendGroupQueue(); return cfg.dayPlan ? tickPlan() : tickDirect(); }); } finally { tickRunning = false; }
  }

  // The normal way: send today's approved part of the calendar, re-checked against the latest data just before each message.
  async function tickPlan() {
    lastTickAt = now();
    await refresh(); await revalidateIfNew(); if (!cal.view) cal.rebuild();
    await maybeSummary(); await maybeWeeklyReport(); await maybeBooksReport();
    if (now() < nextSendAt) return { action: 'waiting' };
    const today = ist(now()).ymd;
    for (let guard = 0; guard < 12; guard++) {
      const day = cal.todayView();
      if (!day) return { action: 'idle', reason: 'no calendar yet' };
      if (!day.approvedAt) return { action: 'idle', reason: 'waiting for your approval of today' };
      const it = cal.nextItem();
      if (!it) return { action: 'idle', reason: 'nothing approved left today' };
      const cand = { ...it.cand, scheduled: !!it.scheduledId };
      const gate = canSendOutreach({ cand, now: now(), cfg, st });
      if (!gate.ok) {
        if (HARD.includes(gate.reason)) return { action: 'idle', reason: gate.reason };
        cal.block(today, it.key, gate.reason, it.name); cal.rebuild(); continue;
      }
      if (now() - refreshedAt > cfg.sendRefreshMinutes * 60000) {          // last look at the latest numbers before this message goes out
        await refresh(true); await revalidateIfNew();
        if (cal.nextItem()?.key !== it.key) continue;
      }
      const cur = cal.nextItem();
      let text = cur.text;
      if (!cur.edited && brain.hasAI && cur.kind === 'payment') { try { text = (await brain.composeOutreach(cur.cand)).text; } catch {} }
      const chk = cur.edited ? (text && text.length <= 1000 ? { ok: true } : { ok: false, reason: 'empty or too long' }) : checkDraft(text, cur.kind === 'payment' ? cur.cand : { ...cur.cand, balance: 0, bills: [] });
      if (!chk.ok) { event({ ts: now(), type: 'draft-rejected', name: cur.name, reason: chk.reason }); cal.block(today, cur.key, 'held by a safety rule: ' + chk.reason, cur.name); cal.rebuild(); continue; }
      let media = null;
      if (cur.cand.media) {                                                  // a product photo with the message as its caption
        const buf = await photoBuf(cur.cand.media);
        if (!buf) { cal.block(today, cur.key, 'the product photo could not be downloaded', cur.name); cal.rebuild(); continue; }
        media = { type: 'image', buf, label: 'Photo: ' + (displayName(book?.byId.get(cur.cand.itemId) || {}) || 'product') };
      }
      let already = null;
      if (media && cur.cand.more?.length && cfg.albums && transport.sendAlbum && cfg.mode === 'live') {   // a recommendation of 2–3 products: one album, the message under it
        const extra = [];
        for (const m of cur.cand.more) { const it = book?.byId.get(m.itemId), buf = it && await photoBuf(m.media); if (buf) extra.push({ it, buf, caption: book.cardText(it, m.rate) }); }
        if (extra.length) {
          already = 'sent';
          try { await transport.sendAlbum(cur.phone, [{ buf: media.buf, caption: text }, ...extra.map(x => ({ buf: x.buf, caption: x.caption }))]); failures = 0; }
          catch (e) { already = 'failed'; event({ ts: now(), type: 'send-failed', phone: cur.phone, error: 'album: ' + String(e.message || e) }); }
          for (const x of extra) await deliver({ phone: cur.phone, text: x.caption, kind: 'card', cand: { partyId: cur.partyId, name: cur.name }, already, media: { type: 'image', buf: x.buf, label: 'Photo: ' + displayName(x.it) }, extra: { cat: x.it.cat, itemId: x.it.id, album: true } });
          if (already === 'sent') markShown(cur.partyId, extra.map(x => x.it.id));
        }
      }
      const sent = await deliver({ phone: cur.phone, text, kind: cur.kind, cand: { partyId: cur.partyId, name: cur.name }, key: cur.key, origin: cur.origin, media, already,
        extra: cur.kind === 'sales' ? { tpl: cur.edited ? 'edited' : cur.cand.tpl || 'lapsed', ...(cur.cand.cat ? { cat: cur.cand.cat } : {}), ...(cur.cand.itemId ? { itemId: cur.cand.itemId } : {}) } : null });
      if (sent && cur.cand.itemId) markShown(cur.partyId, [cur.cand.itemId]);
      if (sent && cur.scheduledId) { (st.schedSent ||= {})[cur.scheduledId] = now(); }
      if (!sent) { st.sendFails = st.sendFails || {}; const n = (st.sendFails[cur.key] = (st.sendFails[cur.key] || 0) + 1); if (n >= 2) cal.block(today, cur.key, 'sending failed twice — check the number', cur.name); }
      save(); cal.rebuild();
      nextSendAt = now() + nextGapMs(cfg, rnd);
      return sent ? { action: 'sent', to: cur.name, kind: cur.kind, source: cur.edited ? 'your words' : 'template' } : { action: 'failed', to: cur.name };
    }
    return { action: 'idle', reason: 'nobody eligible' };
  }

  async function tickDirect() {
    lastTickAt = now();
    await refresh();
    await maybeSummary();
    await maybeBooksReport();
    if (now() < nextSendAt) return { action: 'waiting' };
    const { cand, stop, skipped } = pickNext(cands, c => canSendOutreach({ cand: c, now: now(), cfg, st }), { seq: st.outreachSeq || 0, salesEvery: cfg.salesEvery });
    if (!cand) return { action: 'idle', reason: stop || 'nobody eligible', skipped };
    const msg = await brain.composeOutreach(cand);
    const ok = checkDraft(msg.text, cand.kind === 'payment' ? cand : { ...cand, balance: 0, bills: [] });
    if (!ok.ok) { event({ ts: now(), type: 'draft-rejected', name: cand.name, reason: ok.reason }); nextSendAt = now() + 60000; return { action: 'rejected', reason: ok.reason }; }
    await deliver({ phone: cand.phone, text: msg.text, kind: cand.kind, cand });
    nextSendAt = now() + nextGapMs(cfg, rnd);
    return { action: 'sent', to: cand.name, kind: cand.kind, source: msg.source };
  }

  // ── product photos
  const photoCache = new Map();
  async function photoBuf(url) {
    if (photoCache.has(url)) return photoCache.get(url);
    try {
      const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 8000000) throw new Error('over 8 MB');
      photoCache.set(url, buf); if (photoCache.size > 60) photoCache.delete(photoCache.keys().next().value);
      return buf;
    } catch (e) { event({ ts: now(), type: 'photo-failed', url: String(url).slice(0, 120), error: String(e.message || e) }); return null; }
  }
  function markShown(partyId, ids) { if (!partyId) return; const m = ((st.salesShown ||= {})[partyId] ||= {}); for (const id of ids) m[id] = ist(now()).ymd; }

  // ── sales conversations: category → photos, "more", a product → closest match, "2" → categories, order → you
  const salesCtx = phone => ({ categories: salesCfg.categories, items: book ? book.readyItems : [], lastCat: (st.salesConv?.[phone] || {}).cat || null });
  const H = 3600000, convOf = phone => ((st.salesConv ||= {})[phone] ||= { cat: null, shown: [] });
  // the product being talked about: a Status they replied to, a photo they quoted, a single product we just sent (24 hours)
  const ctxItem = phone => { const c = st.salesConv?.[phone]; return book && c && c.item && now() - (c.itemTs || 0) < 24 * H ? book.byId.get(c.item) || null : null; };
  const setCtxItem = (phone, it) => { const c = convOf(phone); c.item = it.id; c.itemTs = now(); c.cat = it.cat; };
  // its variants with the rates a customer may quote ("1700 wala"): the list rate (as in the Status) and their own last rate
  const variantRates = (party, it) => { if (!it || !it.group) return []; const pr = party && book ? book.profile(party) : null;
    return it.variants.flatMap(v => [+v.sale > 0 ? { item: v, rate: +v.sale } : null, pr && pr.lastRate[v.id] ? { item: v, rate: pr.lastRate[v.id] } : null].filter(Boolean)); };
  // what our last sales message / photo was about (14 days): "Kitni peti bhej dein?" to a lighter customer → Lighter
  const lastTopic = phone => {
    for (let i = st.log.length - 1; i >= 0; i--) { const e = st.log[i];
      if (e.phone !== phone || e.dir !== 'out') continue; if (now() - e.ts > 14 * 86400000) break;
      if (e.kind !== 'sales' && e.kind !== 'card') continue;
      const it = e.itemId && book ? book.byId.get(e.itemId) : null;
      return { ts: e.ts, tpl: e.tpl || null, item: it, cat: e.cat || (it && it.cat) || (e.tpl === 'lighter' ? 'Lighter' : e.tpl === 'lakdi' ? 'Lakdi Chulha' : null) };
    }
    return null;
  };
  // the product a Status was about: the post's item, else the product named in its caption
  const cardOfItem = id => book && id ? book.cards.find(c => c.id === id || (c.memberIds || []).includes(id)) || null : null;
  function productIn(caption) {
    if (!book || !caption) return null;
    const m = matchProducts(caption, book.cards, salesCfg.categories);
    return m.length && m[0].score >= 5 && (m.length === 1 || m[0].score > m[1].score) ? m[0].item : null;   // a clear winner only
  }
  const statusItem = sr => { const rec = st.statusMsgs?.[sr.id]; return cardOfItem(rec && rec.itemId) || productIn(sr.caption || (rec && rec.caption)); };
  async function sendCards({ phone, party, cand, test, items, lead, cat, max = 0 }) {
    const today = ist(now()).ymd, prof = party && book ? book.profile(party) : null;
    const cardsToday = st.log.filter(e => e.phone === phone && e.kind === 'card' && ist(e.ts).ymd === today).length;
    const room = Math.max(0, 5 * cfg.maxCards - cardsToday), list = items.slice(0, Math.min(max || cfg.maxCards, room));
    let n = 0;
    if (cfg.albums && transport.sendAlbum && cfg.mode === 'live' && list.length >= 2) {   // 2+ photos: one album instead of separate messages
      const parts = [];
      for (const it of list) { const buf = await photoBuf(it.photos[0]); if (buf) parts.push({ it, buf, caption: book.cardText(it, lead ? null : book.rateFor(prof, it)) }); }
      if (parts.length >= 2) {
        let status = 'sent';
        try { await transport.sendAlbum(phone, parts.map(p => ({ buf: p.buf, caption: p.caption }))); failures = 0; }
        catch (e) { status = 'failed'; event({ ts: now(), type: 'send-failed', phone, error: 'album: ' + String(e.message || e) }); }
        for (const p of parts) if (await deliver({ phone, text: p.caption, kind: 'card', cand, test, already: status, media: { type: 'image', buf: p.buf, label: 'Photo: ' + displayName(p.it) }, extra: { cat: p.it.cat, itemId: p.it.id, album: true } })) n++;
        markShown(party?.id, list.map(it => it.id));
        if (n) { const c = convOf(phone); c.menuAt = now(); }
        return { n, sent: list, full: room < items.length };
      }
    }
    for (const it of list) {
      const buf = await photoBuf(it.photos[0]); if (!buf) continue;
      const rate = lead ? null : book.rateFor(prof, it);
      if (await deliver({ phone, text: book.cardText(it, rate), kind: 'card', cand, test, media: { type: 'image', buf, label: 'Photo: ' + displayName(it) }, extra: { cat: it.cat, itemId: it.id } })) n++;
    }
    markShown(party?.id, list.map(it => it.id));
    if (n) { const c = convOf(phone); c.menuAt = now(); if (list.length === 1) setCtxItem(phone, list[0]); }
    return { n, sent: list, full: room < items.length };
  }
  async function salesReply(u, { phone, party, cand, test, lead, text }) {
    const T = book.T, conv = ((st.salesConv ||= {})[phone] ||= { cat: null, shown: [] }), today = ist(now()).ymd, v = book.commonVars(today);
    conv.ts = now();
    const say = async (t, kind = 'reply') => { const can = canReply({ phone, now: now(), cfg, st, test }); if (can.ok) await deliver({ phone, text: t, kind, cand, test }); else event({ ts: now(), type: 'reply-blocked', name: party?.name || phone, reason: can.reason }); };
    const who = party ? `${party.name} (+${phone})` : `New number +${phone}`;
    if (u.kind === 'notNow') { await say(fillT(T.notNow, v)); return { intent: 'not_now' }; }
    if (u.kind === 'categories' || (u.kind === 'more' && !(u.cat || conv.cat))) { await say(fillT(T.categoryList, v)); conv.menuAt = now(); return { intent: 'categories' }; }
    if (u.kind === 'order') {
      const again = conv.orderAt && now() - conv.orderAt < 24 * H;      // "1700 wala" after "2": one "order noted" a day, you get each detail
      conv.orderAt = now();
      if (!again && !lead) await say(fillT(T.orderAck, v));
      const what = u.variant ? displayName(u.variant) : u.items.length ? u.items.map(displayName).join(' / ') : u.cat || '';
      const note = `🛒 ${again ? 'More about the order' : 'Order'} from ${who}:\n"${text}"${u.about ? `\n${u.about}` : ''}${what ? `\nLooks like: ${what}` : '\nProduct not clear — please ask them'}${u.qty ? ` · qty ${u.qty}` : ''}${lead ? '\n(New number — the agent did not reply.)' : ''}`;
      if (!test && party) await noteReply(party, { text, ts: now(), label: 'Order: ' + (what || 'product not clear'), type: 'sales', tags: ['order-ask'] });
      if (!test) recordEnquiry(st, { ts: now(), ymd: today, phone, partyId: party?.id, name: party?.name, kind: 'order', itemIds: u.variant ? [u.variant.id] : (u.items || []).map(i => i.id), cat: u.cat || null, text });
      st.escalations.push({ ts: now(), partyId: party?.id, name: party?.name || '+' + phone, phone, text, kind: 'order', note: `🛒 Order: ${what || 'product not clear'}${u.qty ? ' × ' + u.qty : ''}`, done: false });
      event({ ts: now(), type: 'escalation', partyId: party?.id, name: party?.name, phone, text, note: 'Order', intent: 'order' });
      await notifyOwner(note); return { intent: 'order', escalated: true };
    }
    let cat = u.cat || conv.cat, items;
    if (!test && party && (u.kind === 'product' || u.kind === 'category')) await noteReply(party, { text, ts: now(), label: 'Enquiry: ' + (u.kind === 'product' ? (u.items || []).slice(0, 2).map(displayName).join(' / ') : cat || ''), type: 'sales', tags: ['enquiry'] });
    if (!test && (u.kind === 'product' || u.kind === 'category')) { recordEnquiry(st, { ts: now(), ymd: today, phone, partyId: party?.id, name: party?.name, kind: u.kind, itemIds: u.kind === 'product' ? (u.items || []).map(i => i.id) : [], cat: u.kind === 'product' ? ((u.items || [])[0] || {}).cat || null : cat, text }); }
    if (u.kind === 'product') items = u.items;
    else {
      if (cat !== conv.cat) conv.shown = [];
      items = book.cardsIn(cat).filter(it => !conv.shown.includes(it.id));
      if (!items.length) {
        if (u.kind === 'more' || conv.shown.length) { await say(fillT(T.noMore, { ...v, category: cat })); return { intent: 'no_more' }; }
        await notifyOwner(`📸 ${who} asked for ${cat} — no product card is ready in that category (WhatsApp Agent → Product cards).\n"${text}"`);
        return { intent: 'no_cards', escalated: true };
      }
    }
    conv.cat = cat;
    const r = await sendCards({ phone, party, cand, test, items, lead, cat });
    conv.shown = [...new Set([...conv.shown, ...r.sent.map(it => it.id)])].slice(-60);
    if (!r.n) { await notifyOwner(`📸 ${who} asked: "${text}" — the photos could not be sent.`); return { intent: 'cards_failed', escalated: true }; }
    const left = u.kind === 'product' ? 0 : book.cardsIn(cat).filter(it => !conv.shown.includes(it.id)).length;
    const first = r.sent[0];
    await say(fillT(T.afterCards, { ...v, category: cat, n: r.n, moreLine: left ? 'Aur dekhne ke liye *more* likhiye.\n' : '', example: displayName(first).split(' ').slice(0, 3).join(' '), sparesLine: cat === 'Gas Stove' ? T.sparesLine : '' }));
    if (lead) { const L = st.leads?.[phone]; if (L && !L.rangeSent) { L.rangeSent = now(); await say(fillT(T.leadRange, v)); } }
    else if (canReply({ phone, now: now(), cfg, st, test }).ok) await sendPoll(phone, 'cards', { cand, test, drop: left ? [] : ['more'] });
    return { intent: u.kind === 'product' ? 'product' : 'category', cards: r.n };
  }
  // a product we know but that has no photo yet
  const knownButNoCard = text => { if (!book) return null; const m = matchProducts(text, (erp.state.items || []).filter(it => it.active !== false), salesCfg.categories); return m.length ? m[0].item : null; };

  // ── new numbers (not in your parties, not saved in your phone): greet, wait, photos without rates, tell you
  async function handleLead({ phone, text, ts, shownIn, about = '' }) {
    if (transport?.isSavedContact?.(phone)) return { action: 'saved-contact' };
    const L = ((st.leads ||= {})[phone] ||= { phone, first: ts, texts: [], greeted: 0, alerts: 0 });
    L.texts.push({ ts, text: String(shownIn).slice(0, 300) }); L.texts = L.texts.slice(-10); L.last = ts; L.done = false;
    const safe = (transport?.savedCount?.() || 0) > 0;      // without your address book we can't tell friends from customers: only tell you
    const today = ist(now()).ymd;
    if (L.alertDay !== today) { L.alertDay = today; L.alerts = 0; }
    const alert = async msg => { if (L.alerts < 5) { L.alerts++; await notifyOwner(msg); } };
    if (!cfg.leadReplies || !book || !safe) { await alert(`🆕 +${phone} (not in your parties) wrote:\n"${shownIn}"${about ? '\n' + about : ''}\nThe agent did not reply.`); save(); return { action: 'lead-told-owner' }; }
    const u = text ? understandSales(text, { ...salesCtx(phone), lastCat: (st.salesConv?.[phone] || {}).cat || null }) : null;
    const can = canReply({ phone, now: now(), cfg, st });
    if (!L.greeted || ts - L.greeted > 60 * 86400000) {
      L.greeted = ts;
      if (can.ok) await deliver({ phone, text: book.T.leadGreet, kind: 'reply', cand: { name: 'New +' + phone } });
      await alert(`🆕 New number +${phone} wrote:\n"${shownIn}"\nThe agent said namaste and asked who they are. Reply yourself any time.`);
      if (!u || !['category', 'product'].includes(u.kind)) { save(); return { action: 'lead-greeted' }; }
    }
    if (u && u.kind !== 'notNow') { const r = await salesReply(u, { phone, party: null, cand: { name: 'New +' + phone }, test: false, lead: true, text }); save(); return { action: 'lead-' + r.intent }; }
    await alert(`🆕 +${phone} (new number) wrote:\n"${shownIn}"`);
    save(); return { action: 'lead-told-owner' };
  }

  // replies the agent did not understand: listed in the app so you can teach it new words
  function noteUnknown(party, phone, text) {
    if (!text) return;
    (st.learn ||= []).push({ ts: now(), phone, partyId: party?.id || null, name: party?.name || '+' + phone, text: String(text).slice(0, 200) });
    if (st.learn.length > 60) st.learn.splice(0, st.learn.length - 60);
  }

  // ── what sales messages led to: a sale within 14 days, by message type and by category
  const TPL_LABEL = { lapsed: 'No purchase in 30+ days', lighter: 'Lighter customers', lakdi: 'Lakdi chulha customers', cycle: 'Their usual order time', intro: 'Introduction (never bought)', winback: 'Win-back', recommend: 'Recommendation (photo)', newArrival: 'New arrival (photo)', edited: 'Your own words', photos: 'Photos they asked for' };
  function salesReport(days = 28) {
    if (!erp) return null;
    const S = erp.state, nowTs = now(), sales = (S.sales || []).filter(s => s.type !== 'return' && s.partyId);
    const msgs = [], seen = new Set();
    for (const e of st.log) {
      if (e.dir !== 'out' || e.mode !== cfg.mode || e.test || e.status === 'failed' || !e.partyId || nowTs - e.ts > days * 86400000) continue;
      if (e.kind === 'sales') msgs.push({ ts: e.ts, partyId: e.partyId, tpl: e.tpl || 'lapsed', cat: e.cat || null });
      else if (e.kind === 'card') { const k = e.partyId + '|' + ist(e.ts).ymd + '|' + e.cat; if (!seen.has(k)) { seen.add(k); msgs.push({ ts: e.ts, partyId: e.partyId, tpl: 'photos', cat: e.cat || null }); } }
    }
    const row = () => ({ sent: 0, ordered: 0, value: 0, waiting: 0 }), byTpl = {}, byCat = {}, tot = row();
    for (const m of msgs) {
      const d0 = ist(m.ts).ymd, d1 = addDays(d0, 14), hit = sales.filter(s => s.partyId === m.partyId && s.date >= d0 && s.date <= d1);
      const done = d1 < ist(nowTs).ymd || hit.length;
      for (const r of [tot, byTpl[m.tpl] ||= row(), ...(m.cat ? [byCat[m.cat] ||= row()] : [])]) { r.sent++; if (hit.length) { r.ordered++; r.value += hit.reduce((a, s) => a + (+s.total || 0), 0); } else if (!done) r.waiting++; }
    }
    const list = o => Object.entries(o).map(([k, r]) => ({ key: k, label: TPL_LABEL[k] || k, ...r, value: Math.round(r.value) })).sort((a, b) => b.sent - a.sent);
    return { days, total: { ...tot, value: Math.round(tot.value) }, byTpl: list(byTpl), byCat: list(byCat) };
  }
  async function maybeWeeklyReport() {
    const t = ist(now());
    if (new Date(t.ymd + 'T00:00:00Z').getUTCDay() !== 1 || t.hour < 10 || st.lastReportYmd === t.ymd || !alertTo()) return;
    st.lastReportYmd = t.ymd; save();
    const r = salesReport(14); if (!r || !r.total.sent) return;
    await notifyOwner(`📈 Sales follow-ups — last 2 weeks\n${r.total.sent} messages → ${r.total.ordered} ordered within 14 days (${inr(r.total.value)})${r.total.waiting ? `, ${r.total.waiting} still within 14 days` : ''}\n` +
      r.byTpl.slice(0, 6).map(x => `• ${x.label}: ${x.ordered}/${x.sent}`).join('\n') + (r.byCat.length ? '\nBy category: ' + r.byCat.slice(0, 5).map(x => `${x.key} ${x.ordered}/${x.sent}`).join(', ') : ''));
  }

  const ownerCommand = async text => {
    const t = text.trim().toLowerCase();
    if (/^(pause|stop agent|rok do)\b/.test(t)) { st.paused = true; save(); await notifyOwner('⏸ Agent paused. Send "resume" to start again.'); return true; }
    if (/^(resume|start agent|chalu)\b/.test(t)) { st.paused = false; failures = 0; save(); await notifyOwner('▶️ Agent resumed.'); return true; }
    if (/^status\b/.test(t)) { await notifyOwner(statusText()); return true; }
    if (/^(books|hisab|hisaab)$/.test(t)) { await refresh(true); await sendBooks(notifyOwner, ist(now()).ymd); return true; }
    return false;
  };
  function statusText() {
    const today = ist(now()).ymd, mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today);
    return `Agent ${st.paused ? 'PAUSED' : cfg.mode.toUpperCase()}\nToday: ${mine.filter(e => e.dir === 'out' && e.kind === 'payment').length} payment, ${mine.filter(e => e.dir === 'out' && e.kind === 'sales').length} sales, ${mine.filter(e => e.kind === 'reply').length} replies\nWaiting for you: ${st.escalations.filter(e => !e.done).length}`;
  }

  // A message YOU typed to a customer (on the phone, or through the ERP's WhatsApp button): remembered as the last
  // conversation, so the agent waits a few days before its next reminder, and it counts as answering their open question.
  async function handleOwnMessage({ phone, text, ts, media = null, id = null }) {
    if (!phone || phone === cfg.ownerPhone || phone === cfg.alertPhone) return { action: 'self' };
    if (media === 'photo' || media === 'document') {           // the bill / bilty photos you send after a sale
      const L = ((st.ownPhotos ||= {})[phone] ||= []);
      if (!L.some(x => (id && x.id === id) || (!id && Math.abs(x.ts - ts) < 1500))) L.push({ ts, id });
      for (const [ph, l] of Object.entries(st.ownPhotos)) { st.ownPhotos[ph] = l.filter(x => now() - x.ts < 6 * 86400000); if (!st.ownPhotos[ph].length) delete st.ownPhotos[ph]; }
    }
    (st.ownerChat ||= {})[phone] = ts;                         // you are talking to them: the agent keeps out of this chat for the rest of the day
    await refresh();
    const party = erp.state.parties.find(p => partyPhones(p).includes(phone));
    if (!media && text) await ownerPhotoCommand(phone, String(text), party);
    if (!party) { save(); return { action: 'unknown-number' }; }
    st.log.push({ ts, phone, kind: 'manual', dir: 'out', manual: true, mode: cfg.mode, status: 'sent', partyId: party.id, name: party.name, text: String(text || '').slice(0, 500) });
    pushConvo(st, phone, 'you', text, ts);
    for (const e of st.escalations) if (e.phone === phone && !e.done && e.ts <= ts) e.done = true;
    event({ ts, type: 'message', dir: 'out', kind: 'manual', phone, name: party.name, text: String(text || '').slice(0, 300), note: 'sent by you' });
    dirty = true; save();
    return { action: 'manual-out' };
  }

  // You, typing in a customer's chat: "Showing all models of gas stove 👇", "Commander brass ka photo", "#cooker" — the agent
  // sends those product cards (cheapest first, with that customer's rates) right after your message.
  // Needs a photo word (photo / pic / model / design / range / catalogue / 👇 / 📸 / #) AND a product or category; a question is left alone.
  const PHOTO_WORDS = /(^|\s)#|📸|👇|\b(photos?|pics?|pictures?|images?|models?|designs?|range|catalog(?:ue)?|varieties|variety)\b|फोटो|मॉडल/i;
  async function ownerPhotoCommand(phone, text, party) {
    if (!book || !PHOTO_WORDS.test(text) || /\?\s*$/.test(text.trim())) return null;
    const body = text.replace(/#/g, ' ');
    const prods = matchProducts(body, book.cards, salesCfg.categories), cat = matchCategory(body, salesCfg.categories);
    let items = [];
    if (prods.length && prods[0].score >= 5) { const top = prods[0].score; items = prods.filter(x => x.score >= top - 0.01).slice(0, 4).map(x => x.item); }
    else if (cat) items = book.cardsIn(cat.cat);
    if (!items.length) { if (/(^|\s)#|📸/.test(text)) await notifyOwner(`📸 No product card matches "${text.slice(0, 80)}" (WhatsApp Agent → Product cards).`); return null; }
    const cand = party ? { kind: 'sales', partyId: party.id, name: party.name, phone } : { kind: 'sales', name: '+' + phone, phone };
    const r = await sendCards({ phone, party, cand, test: !!(party && party.test), items, lead: !party, max: 10 });
    const conv = ((st.salesConv ||= {})[phone] ||= { cat: null, shown: [] });
    conv.cat = cat ? cat.cat : items[0].cat || conv.cat; conv.shown = [...new Set([...(conv.shown || []), ...r.sent.map(it => it.id)])].slice(-60); conv.ts = now();
    event({ ts: now(), type: 'decision', name: party ? party.name : '+' + phone, intent: 'photos', note: `You asked in their chat ("${text.slice(0, 60)}") — ${r.n} photo(s) sent` });
    if (!r.n) await notifyOwner(`📸 Could not send the photos to ${party ? party.name : '+' + phone}${r.full ? ' (today\'s photo limit for this chat is used up)' : ''}.`);
    save(); return r;
  }

  // Customers whose name looks like this one's (shares a word of 4+ letters): where a wrong number most likely came from.
  const similarParties = party => {
    const words = new Set(String(party.name).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4));
    return erp.state.parties.filter(p => p.id !== party.id && p.type !== 'supplier' && p.type !== 'transporter' && String(p.name).toLowerCase().split(/[^a-z0-9]+/).some(w => words.has(w))).slice(0, 5);
  };

  // QR code, account details, the PDF of unpaid bills — each sent only within the reply limits.
  let qrCache = null;
  async function sendExtra(x, { phone, party, cand, test }) {
    const pi = brain.payInfo || {}, gate = canReply({ phone, now: now(), cfg, st, test });
    if (!gate.ok) { event({ ts: now(), type: 'reply-blocked', name: party.name, reason: gate.reason }); return null; }
    if (x.type === 'qr') {
      if (!pi.qrUrl) return 'asked for the QR code, but no QR code is saved (WhatsApp Agent → Settings → Payment details)';
      try {
        if (!qrCache || qrCache.url !== pi.qrUrl) {
          const r = await fetch(pi.qrUrl); if (!r.ok) throw new Error('HTTP ' + r.status);
          qrCache = { url: pi.qrUrl, buf: Buffer.from(await r.arrayBuffer()) };
        }
      } catch (e) { return 'asked for the QR code, but it could not be downloaded: ' + (e.message || e); }
      await deliver({ phone, text: x.text || '', kind: 'reply', cand, test, media: { type: 'image', buf: qrCache.buf, label: 'QR code' } });
      return null;
    }
    if (x.type === 'account') {
      if (!pi.account) return 'asked for the account number, but no account details are saved (WhatsApp Agent → Settings → Payment details)';
      await deliver({ phone, text: (x.text ? x.text + '\n' : '') + pi.account, kind: 'reply', cand, test });
      return null;
    }
    if (x.type === 'bills') {
      const bal = Math.max(0, erp.getCustomerBal(party.id));
      const bills = erp.getPartyBills(party).filter(b => b.remaining > 0.5);
      if (bal < 1 || !bills.length) { await deliver({ phone, text: 'Ji bhaiya 🙏 Abhi aapka koi bill baaki nahi dikh raha.', kind: 'reply', cand, test }); return null; }
      const { buf, count } = billsPdf({ party, bills, balance: bal, todayYmd: ist(now()).ymd });
      const safe = String(party.name).replace(/[^\w\s-]/g, '').trim().slice(0, 40) || 'bills';
      await deliver({ phone, text: x.text || '', kind: 'reply', cand, test, media: { type: 'document', buf, fileName: `Upkaran pending bills - ${safe}.pdf`, label: `PDF: ${count} unpaid bill${count === 1 ? '' : 's'}` } });
      return null;
    }
    return null;
  }

  // "ok", "ji", "thik hai", 👍, 🙏 — nothing to answer and nothing to tell you
  const ACK = new Set(['ok', 'okk', 'okkk', 'okay', 'okey', 'k', 'kk', 'ji', 'jee', 'g', 'haan', 'han', 'ha', 'haa', 'hmm', 'hm', 'thik', 'theek', 'thick', 'hai', 'he', 'thanks', 'thank', 'you', 'thanku', 'thankyou', 'thx', 'tq', 'ty',
    'dhanyawad', 'dhanyavad', 'dhanyawaad', 'shukriya', 'accha', 'achha', 'acha', 'achchha', 'bhaiya', 'bhai', 'sir', 'namaste', 'namaskar', 'jai', 'shree', 'shri', 'ram', 'radhe', 'sure', 'done', 'ठीक', 'है', 'जी', 'हाँ', 'हां', 'धन्यवाद', 'ओके', 'नमस्ते', 'राम']);
  const isAck = t => { const n = normText(t); if (!n) return true; const w = n.split(' '); return w.length <= 5 && w.every(x => ACK.has(x)) && !(w.length === 1 && ['hai', 'he', 'you', 'है', 'done'].includes(w[0])); };

  // Every photo / PDF a party sends is noted in the ERP (data:paymentProofs): who, when, and the amount and reference number
  // read from a photo. The bank statement import uses these to put names on incoming lines. The picture itself is not kept.
  async function keepProof(party, { media, getMedia, ts, id }) {
    let text = '';
    if (media === 'photo' && getMedia && cfg.readScreenshots !== 0) { try { text = await readImage(await getMedia()); } catch { /* noted without a reading */ } }
    const r = amountFromText(text), proof = { id: 'PRF-' + (id || ts) + '-' + party.id, partyId: party.id, partyName: party.name, date: ist(ts).ymd, media,
      amount: r ? r.amount : null, alts: r ? r.alts : [], refs: refsFromText(text), account: accountFromText(text), at: new Date(now()).toISOString() };
    if (erpWriter) { try { await erpWriter.update('data:paymentProofs', list => { const L = Array.isArray(list) ? list : []; return L.some(x => x.id === proof.id) ? null : [proof, ...L]; }); }
      catch (e) { event({ ts: now(), type: 'send-failed', error: 'screenshot not noted: ' + String(e.message || e) }); } }
    return r && { ...r, account: proof.account };
  }

  async function handleInbound({ phone, text = '', ts = now(), fromMe = false, media = null, statusReply = null, quoted = null, selfChat = false, id = null, poll = null, cart = null, getMedia = null, late = false, orderGroup = null }) {
    let tapped = null, cartCards = null;
    if (id) {                                                       // the same message can reach us twice (live, then again after a reconnect)
      const seen = (st.seenIn ||= {});
      if (seen[id]) return { action: 'duplicate' };
      seen[id] = ts;
      const ids = Object.keys(seen); if (ids.length > 800) for (const k of ids.sort((a, b) => seen[a] - seen[b]).slice(0, ids.length - 600)) delete seen[k];
    }
    if (cart) {                                                     // a cart from your WhatsApp catalogue: an order, in words
      const byPid = new Map(Object.entries(st.catalog?.items || {}).map(([cid, m]) => [m.pid, cid]));
      const lines = (cart.items || []).map(x => { const c = book && byPid.has(x.productId) ? book.byId.get(byPid.get(x.productId)) : null; return { c, name: c ? displayName(c) : x.name || 'item', qty: x.qty || 1 }; });
      cartCards = lines.map(l => l.c).filter(Boolean);
      const what = lines.length ? lines.map(l => `${l.name} × ${l.qty}`).join(', ') : `${cart.count || ''} item(s) — open the chat to see them`;
      text = `🛍 Catalogue order: ${what}${text ? `\n"${text}"` : ''}`;
    }
    if (poll) {                                                     // a tap on one of our polls = the words behind that option
      const P = st.polls?.[poll.id], said = P && P.map[poll.option];
      if (!said || P.phone !== phone) { event({ ts: now(), type: 'decision', name: '+' + phone, intent: 'poll-unknown', note: `Tapped "${poll.option}" on a poll the agent does not know` }); return { action: 'poll-unknown' }; }
      text = said; tapped = poll.option;
    }
    if (orderGroup) return handleGroupOrder({ group: orderGroup, text, late });
    if (selfChat) return handleSelfChat({ phone, text });
    if (fromMe) return handleOwnMessage({ phone, text, ts, media, id });
    if (cfg.ownerPhone && phone === cfg.ownerPhone) { await ownerCommand(text); return { action: 'owner-command' }; }
    if (cfg.alertPhone && phone === cfg.alertPhone && await ownerCommand(text)) return { action: 'owner-command' };   // your number can also be a (test) customer
    await refresh();
    const party = erp.state.parties.find(p => partyPhones(p).includes(phone));
    const shownIn = tapped ? `[tapped] ${tapped}` : (statusReply ? `[reply to your Status${statusReply.caption ? ': ' + String(statusReply.caption).replace(/\s+/g, ' ').slice(0, 60) : ''}] ` : '') + (media ? `[${media}]${text ? ' ' + text : ''}` : text);
    st.log.push({ ts, phone, kind: 'inbound', dir: 'in', mode: cfg.mode, text: shownIn, partyId: party?.id, ...(media ? { media } : {}), ...(statusReply ? { statusReply: true } : {}) });
    event({ ts, type: 'message', dir: 'in', phone, name: party?.name, text: shownIn });
    const shot = party && !party.test && (media === 'photo' || media === 'document') ? await keepProof(party, { media, getMedia, ts, id }) : null;
    const quiet = action => { if (party) { pushConvo(st, phone, 'them', shownIn, ts); for (const ph of partyPhones(party)) st.unanswered[ph] = 0; dirty = true; } save(); return { action }; };
    if (!media && isAck(text)) return quiet('ack');                // "ok", 👍: nothing to answer or tell you
    // the same message twice within a minute (a double send): one answer
    const key = (media || '') + '|' + normText(text) + '|' + (statusReply ? statusReply.id : ''), li = (st.lastIn ||= {})[phone];
    st.lastIn[phone] = { key, ts };
    if (li && li.key === key && ts - li.ts < 60000) return quiet('duplicate');
    if (Object.keys(st.lastIn).length > 400) for (const [k, v] of Object.entries(st.lastIn)) if (ts - v.ts > 86400000) delete st.lastIn[k];
    // you replied in this chat today: it is your conversation — the agent neither answers nor alerts
    const oc = st.ownerChat?.[phone];
    if (oc && ist(oc).ymd === ist(ts).ymd) { event({ ts: now(), type: 'decision', name: party?.name || '+' + phone, intent: 'owner-chat', note: 'You are talking to them today — the agent stayed quiet' }); return quiet('owner-chat'); }
    // a reply to your Status / to a photo: that product is what they are talking about (24 hours)
    let about = '';
    if (book && (statusReply || quoted)) {
      const it = statusReply ? statusItem(statusReply) : productIn(quoted.text);
      if (it) { setCtxItem(phone, it); about = `${statusReply ? 'Replied to your Status' : 'Replied to the photo'} of *${displayName(it)}*`; }
      else if (statusReply) about = 'Replied to your Status' + (statusReply.caption ? `: "${String(statusReply.caption).replace(/\s+/g, ' ').slice(0, 80)}"` : '');
    }
    if (!party && cart) {                                     // a catalogue order from a number not in your parties: always told to you
      st.escalations.push({ ts, partyId: null, name: '+' + phone, phone, text, kind: 'order', note: '🛍 Catalogue order (not in your parties)', done: false });
      event({ ts: now(), type: 'escalation', name: '+' + phone, phone, text, note: 'Catalogue order', intent: 'order' });
      await notifyOwner(`🛒 Order from +${phone} (not in your parties):\n${text}\nPlease reply to them yourself.`); save(); return { action: 'lead-catalogue-order' };
    }
    if (!party && media === 'photo' && getMedia && cfg.readScreenshots !== 0 && !cart) {   // a payment screenshot from a number that is not in your parties (they paid from a relative's / shop phone)
      let buf = null, r = null; try { buf = await getMedia(); r = amountFromText(await readImage(buf)); } catch { /* alert without a reading */ }
      if (r) {
        const nums = [r.amount, ...(r.alts || [])];
        const hits = erp.state.parties.filter(p => !p.test && nums.some(n => Math.abs(erp.getCustomerBal(p.id) - n) < 1));
        const L = ((st.leads ||= {})[phone] ||= { phone, first: ts, texts: [], greeted: 0, alerts: 0 });
        L.texts.push({ ts, text: String(shownIn).slice(0, 300) }); L.texts = L.texts.slice(-10); L.last = ts; L.done = false;
        if (hits.length === 1) {
          const m = hits[0]; await keepProof(m, { media, getMedia: async () => buf, ts, id });
          await notifyOwner(`📎 +${phone} (not in your parties) sent a payment screenshot reading ${inr(r.amount)}.\nThat is exactly what *${m.name}* owes, so it is probably theirs.`);
          const ok = await proposePayment(m, { text: String(r.amount), ts, why: `A screenshot from +${phone} (not saved under ${m.name}) reads ${inr(r.amount)}, which is their exact balance.` });
          if (ok && st.pendingPay && st.pendingPay.partyId === m.id) { st.pendingPay.fromPhone = phone; st.pendingPay.proofId = 'PRF-' + (id || ts) + '-' + m.id; st.pendingPay.proofParty = m.id; save(); }
          event({ ts: now(), type: 'decision', name: m.name, intent: 'lead-payment-match', note: `Screenshot from +${phone} reads ${inr(r.amount)} = ${m.name}'s balance` });
          save(); return { action: 'lead-payment-match', proposed: !!ok };
        }
        about = (about ? about + '\n' : '') + `Screenshot reads ${inr(r.amount)}` + (hits.length ? ` — the same as the balance of: ${hits.slice(0, 5).map(h => h.name).join(', ')}` : ' — no customer owes exactly that');
      }
    }
    if (!party && late) { await notifyOwner(`📨 +${phone} (not in your parties) wrote while the agent was off:\n${text || '[' + media + ']'}\nPlease reply yourself.`); save(); return { action: 'late-lead' }; }
    if (!party) { const r = await handleLead({ phone, text, ts, shownIn, about }); save(); return r; }   // not in your parties: tell you (or the new-number flow)
    if (!media && receivedReply(phone, party, text)) return quiet('received');
    for (const ph of partyPhones(party)) st.unanswered[ph] = 0;   // a reply from any of their numbers counts
    pushConvo(st, phone, 'them', shownIn, ts);
    dirty = true;                                            // a fresh conversation re-plans their next reminder
    const cand = [...cands.payment, ...cands.sales].find(c => c.partyId === party.id) ||
      { kind: 'payment', partyId: party.id, name: party.name, phone, balance: Math.max(0, erp.getCustomerBal(party.id)), overdueAmount: 0, bills: [] };
    if (cart) {                                               // order from the catalogue: "order noted" to them, the details to you
      const r = await salesReply({ kind: 'order', items: cartCards || [], qty: null, about: 'Sent from your WhatsApp catalogue', cat: (cartCards && cartCards[0] && cartCards[0].cat) || null }, { phone, party, cand, test: !!party.test, lead: false, text });
      event({ ts: now(), type: 'decision', name: party.name, intent: 'sales: catalogue order', note: String(text).slice(0, 120) });
      save(); return { action: 'handled', intent: r.intent, escalated: !!r.escalated, sales: true };
    }
    if (!late && media && !text && (media === 'photo' || media === 'document')) {   // most often a payment screenshot: already recorded → confirm it
      const conf = confirmRecentPayment(party);
      if (conf) {
        const can = canReply({ phone, now: now(), cfg, st, test: !!party.test });
        if (can.ok) await deliver({ phone, text: conf, kind: 'reply', cand, test: !!party.test });
        event({ ts: now(), type: 'decision', name: party.name, intent: 'paid_confirmed', note: `Sent a ${media}; the payment is already recorded — confirmed to them` });
        save(); return { action: 'handled', intent: 'paid_confirmed', escalated: false };
      }
    }
    if (media && (!text || late)) {                           // a photo / PDF / voice note: most often a payment screenshot — for you to check (no reply)
      st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text: shownIn, note: `Sent a ${media} — maybe a payment screenshot; please check`, done: false });
      event({ ts: now(), type: 'escalation', partyId: party.id, name: party.name, phone, text: shownIn, note: `Sent a ${media} — maybe a payment screenshot; please check`, intent: 'media' });
      if (media === 'photo' || media === 'document') st.lastShot = { partyId: party.id, ts: now(), ymd: ist(ts).ymd };
      let shotText = '';
      { const n = pickAmount(shot, cand.balance); if (n) shotText = String(n); }
      await notifyOwner(`📎 ${party.name} (+${phone}) sent a ${media}. Please check WhatsApp.${about ? '\n' + about : ''}${cand.balance ? `\nOutstanding: ${inr(cand.balance)}` : ''}${media === 'photo' || media === 'document' ? '\n\n' + bankHint(party) + (erpWriter ? `\n\nIf it is a payment, record it here in "message yourself": *upkaran <amount>* or *mm <amount>* (cash / ashi too) — e.g. *mm 5000*` : '') : ''}`);
      if (media === 'photo' || media === 'document') await proposePayment(party, { text: shotText, ts, into: shot?.account || null, why: `${party.name} sent a ${media}${shotText ? ' (amount read from the screenshot — please check it)' : ''}.` });
      save(); return { action: 'handled', intent: 'media', escalated: true };
    }
    if (late) {                                               // written while the agent was off: no automatic answer to an old message — you are told
      const when = ist(ts).ymd + ' ' + new Date(ts).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
      st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text: shownIn, note: 'Wrote while the agent was off — please reply yourself', done: false });
      event({ ts: now(), type: 'escalation', partyId: party.id, name: party.name, phone, text: shownIn, note: 'Wrote while the agent was off', intent: 'late' });
      await notifyOwner(`📨 ${party.name} (+${phone}) wrote while the agent was off (${when}):\n${text}\nPlease reply yourself.`);
      save(); return { action: 'handled', intent: 'late', escalated: true };
    }
    const d = await brain.decideReply({ cand, history: st.convos[phone] || [], inbound: text, now: now() });
    // sales talk ("gas stove", "more", a model name, "10 pc", "2" on a Status) — unless the message is about payment, a dispute, stop…
    const lo = st.lastOut[phone] || {}, conv = st.salesConv?.[phone] || {}, item = ctxItem(phone), topic = lastTopic(phone);
    const menuOpen = !statusReply && now() - (conv.menuAt || 0) < 6 * H;
    const askQty = !!topic && ['lighter', 'lakdi', 'cycle'].includes(topic.tpl) && now() - topic.ts < 3 * 86400000;
    let su = book && text ? understandSales(text, { ...salesCtx(phone), lastCat: conv.cat || (topic && topic.cat) || null, menuOpen, item, askQty, variantRates: variantRates(party, item) }) : null;
    if (su && su.kind === 'order' && !su.items.length && topic) { if (topic.item) su.items = [topic.item]; su.cat ||= topic.cat; }
    if (su) su.about = about;
    const salesTalk = ((lo.sales || 0) > (lo.payment || 0) && now() - lo.sales < 14 * 86400000) || !!item || menuOpen;
    if (!su && salesTalk && isNotNow(text)) su = { kind: 'notNow' };
    const hard = d.optout || d.wrongNumber || (d.sends || []).length || d.ruleId === 'r-paid' || d.intent === 'paid_claim' || ['escalate', 'stop'].includes(d.ruleAction);
    const strong = hard || (d.promiseDate && cand.balance >= cfg.minBalance);
    // while a payment question or complaint of theirs waits for you (24 h), no product photos: you answer
    const openIssue = st.escalations.some(e => e.phone === phone && !e.done && !['order', 'product'].includes(e.kind) && now() - e.ts < 24 * H);
    const photosAsked = su && ['product', 'category', 'more', 'categories'].includes(su.kind);
    if (su && !(su.kind === 'order' ? hard : strong) && !(openIssue && photosAsked)) {
      if (su.kind === 'notNow') {                                // "abhi to hai": no alert; the next check-in moves a full round later
        const until = addDays(ist(now()).ymd, cfg.salesGapDays || 15), k = 'sales:' + party.id, h = (st.holds ||= {})[k];
        if (!(h && (h.stop || (h.until && h.until >= until)))) st.holds[k] = { until, at: now(), why: `Said "${String(text).slice(0, 40)}"` };
      }
      const r = await salesReply(su, { phone, party, cand, test: !!party.test, lead: false, text });
      event({ ts: now(), type: 'decision', name: party.name, intent: 'sales: ' + r.intent, note: String(text).slice(0, 120) });
      save(); return { action: 'handled', intent: r.intent, escalated: !!r.escalated, sales: true };
    }
    if (!strong && text && d.intent === 'other') {
      const it = knownButNoCard(text);
      if (it && !openIssue) {                                    // a product without a photo yet: you are told, the customer gets no "we'll check" line
        await notifyOwner(`📸 ${party.name} (+${phone}) asked about *${displayName(it)}* — it has no product card yet (photo + description). Please reply yourself.\n"${text}"`);
        if (!party.test) recordEnquiry(st, { ts: now(), ymd: ist(now()).ymd, phone, partyId: party.id, name: party.name, kind: 'product', itemIds: [it.id], cat: it.cat || null, text });
        st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text, kind: 'product', note: `Asked about ${displayName(it)} — no product card yet`, done: false });
        save(); return { action: 'handled', intent: 'no_card', escalated: true };
      }
      noteUnknown(party, phone, text);
    }
    if (about) d.note = (d.note ? d.note + ' — ' : '') + about;
    event({ ts: now(), type: 'decision', name: party.name, intent: d.intent, rule: d.rule, promiseDate: d.promiseDate, escalate: d.escalate, note: d.note });
    if (d.optout && !st.optouts.includes(phone)) st.optouts.push(phone);
    if (d.wrongNumber) {
      (st.wrongNumbers ||= {})[party.id] = { phone, ts, text: String(text).slice(0, 200) };
      const sim = similarParties(party);
      d.note += `. Check the phone number of "${party.name}" in Parties.` + (sim.length ? ` Similar names: ${sim.map(p => p.name + (p.phone ? ' (' + p.phone + ')' : '')).join('; ')}.` : '') + ' Reminders to this party stop until the number is changed (or you press Resume in the calendar).';
    }
    if (d.ruleId === 'r-paid' || d.intent === 'paid_claim') {        // "paid / kar diya": check the ERP before bothering you
      const conf = confirmRecentPayment(party);
      if (conf) { d.reply = conf; d.escalate = false; d.intent = 'paid_confirmed'; d.note = 'Says paid — the payment is already recorded; confirmed to them'; }
      else { d.escalate = true; d.note = (d.note ? d.note + '\n' : '') + bankHint(party); d.proposePay = true; }
    }
    if (d.optout || d.promiseDate) dirty = true;           // takes them off today's list at the next check
    if (d.promiseDate) {
      st.promises[party.id] = d.promiseDate; st.promiseAt[party.id] = ts; st.notes.push({ ts, partyId: party.id, name: party.name, type: 'payment', response: text, followUpDate: d.promiseDate, status: 'open' });
      event({ ts: now(), type: 'promise', partyId: party.id, name: party.name, phone, response: text, followUpDate: d.promiseDate });
    }
    // every reply that says something about money goes into the party's history (not thanks / ok / QR requests)
    if (d.intent !== 'thanks' && (d.intent !== 'rule' || d.escalate || d.ruleAction === 'escalate') && d.intent !== 'order_interest' && (d.promiseDate || cand.balance >= cfg.minBalance || ['stop', 'wrong_number', 'dispute'].includes(d.intent))) {
      const label = d.promiseDate ? 'Promised ' + fmtDate(d.promiseDate) : REPLY_LABEL[d.intent] || REPLY_LABEL.other;
      await noteReply(party, { text, ts, label, followUpDate: d.promiseDate || null, tags: d.promiseDate ? ['promise'] : d.intent === 'paid_claim' ? ['paid-claim'] : ['reply'], extra: d.note && d.note !== text ? d.note : '' });
    }
    if (d.reply) {
      const can = d.optout ? { ok: true } : canReply({ phone, now: now(), cfg, st, test: !!party.test });
      if (can.ok) await deliver({ phone, text: d.reply, kind: 'reply', cand, test: !!party.test });
      else event({ ts: now(), type: 'reply-blocked', name: party.name, reason: can.reason });
    }
    const problems = [];
    for (const x of d.sends || []) { const why = await sendExtra(x, { phone, party, cand, test: !!party.test }); if (why) problems.push(why); }
    if (problems.length) { d.escalate = true; d.note = (d.note ? d.note + ' — ' : '') + problems.join('; '); }
    if (d.escalate) {
      st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text, note: d.note, done: false });
      event({ ts: now(), type: 'escalation', partyId: party.id, name: party.name, phone, text, note: d.note, intent: d.intent });
      await notifyOwner(`⚠️ ${party.name} (+${phone}) wrote:\n"${text}"${d.note && d.note !== text ? '\n\n' + d.note : ''}${cand.balance ? `\n\nOutstanding: ${inr(cand.balance)}` : ''}`);
    }
    if (d.proposePay) await proposePayment(party, { text, ts, why: `${party.name} says they paid.` });
    save();
    return { action: 'handled', intent: d.intent, escalated: d.escalate, replied: !!d.reply, sent: (d.sends || []).map(x => x.type) };
  }


  // ── books check: each morning yesterday's numbers and whatever does not tally; "books" / "hisab" asks for it any time
  async function sendBooks(say, day) {
    if (!erp?.auditBooks) return false;
    const r = booksMessage(erp, { day, today: ist(now()).ymd, seen: st.booksSeen || [] });
    st.booksSeen = r.ids; save();
    await say(r.text); return true;
  }
  async function maybeBooksReport() {
    const t = ist(now());
    if (!cfg.booksReport || t.hour < 9 || t.hour >= 21 || st.lastBooksYmd === t.ymd || !alertTo()) return;
    st.lastBooksYmd = t.ymd; save();
    await sendBooks(notifyOwner, addDays(t.ymd, -1));
  }

  async function maybeSummary() {
    const t = ist(now());
    if (t.hour < 19 || t.hour >= 22 || st.lastSummaryYmd === t.ymd || !alertTo()) return;
    st.lastSummaryYmd = t.ymd; save();
    const mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === t.ymd);
    const waiting = st.escalations.filter(e => !e.done);
    await notifyOwner(`📋 Agent summary — ${t.ymd}\nPayment reminders: ${mine.filter(e => e.kind === 'payment' && e.dir === 'out').length}\nSales follow-ups: ${mine.filter(e => e.kind === 'sales' && e.dir === 'out').length}\nCustomer replies: ${mine.filter(e => e.dir === 'in').length}\nPromises noted: ${st.notes.filter(n => ist(n.ts).ymd === t.ymd).length}\nNeed you: ${waiting.length}${waiting.slice(-5).map(w => `\n• ${w.name}: ${w.note || w.text}`).join('')}`);
  }

  // Status posts (photo + caption) that you approved in the app. One at a time, within hours, daily cap and gap.
  async function tickStatus(cloud, fetchImpl = fetch) {
    if (cfg.mode === 'off') return { action: 'off' };
    await refresh();
    const g = canPostStatus({ now: now(), cfg, st });
    if (!g.ok) return { action: 'idle', reason: g.reason };
    const post = ((await cloud.duePosts(now())) || [])[0];
    if (!post) return { action: 'none' };
    if (!(await cloud.claimPost(post, now()))) return { action: 'claimed-elsewhere' };
    const iso = () => new Date(now()).toISOString();
    // a daily-set post stays approved (it comes back tomorrow); a one-time post moves to its final status
    const done = (status, extra) => cloud.finishPost(post.id, post.repeat ? { ...extra, ...(status === 'failed' ? {} : { times: (post.times || 0) + 1, error: status === 'would-post' ? 'Shadow mode: not really posted' : null }) } : { status, ...extra });
    const fail = async error => { await done('failed', { error: error + (post.repeat ? ' (it will try again on its next day)' : '') }); event({ ts: now(), type: 'status', status: 'failed', text: post.caption, note: error, postId: post.id }); return { action: 'failed', error }; };
    const caption = String(post.caption || '').trim();
    if (!post.image_url || !/^https:\/\//.test(post.image_url)) return fail('This post has no photo');
    if (caption.length > 1000) return fail('The caption is too long');
    const audience = post.audience || DEFAULT_AUDIENCE;
    const groups = audience.set ? buyerGroups(erp.state, { lighterIds: salesCfg.lighterIds || [], todayYmd: ist(now()).ymd }) : null;
    let phones = audienceParties(erp.state.parties, audience, st.optouts, { groups, audiences: cfg.statusAudiences }).map(p => p.phone);
    if (!audience.set && audience.mode === 'all' && cfg.mode === 'live' && transport && transport.knownContacts) phones = [...new Set([...phones, ...transport.knownContacts().filter(x => !st.optouts.includes(x))])];
    if (!phones.length) return fail('Nobody in the chosen audience has a usable WhatsApp number');
    st.statusLog ||= [];
    if (cfg.mode !== 'live') {                                  // shadow: show what would have been posted, touch nothing
      await done('would-post', { viewers: phones.length, posted_at: iso() });
      st.statusLog.push({ ts: now(), mode: cfg.mode }); event({ ts: now(), type: 'status', status: 'would-post', text: caption, postId: post.id, viewers: phones.length, mode: cfg.mode }); save();
      return { action: 'would-post', viewers: phones.length };
    }
    let buf;
    try {
      const res = await fetchImpl(post.image_url); if (!res.ok) throw new Error('HTTP ' + res.status);
      const type = (res.headers && res.headers.get && res.headers.get('content-type')) || ''; if (type && !/^image\//.test(type)) throw new Error('that link is not an image');
      buf = Buffer.from(await res.arrayBuffer()); if (buf.length > 8000000) throw new Error('the image is over 8 MB');
    } catch (e) { return fail('Could not download the photo: ' + (e.message || e)); }
    // a sticker ("Huge Demand", "Best Seller"…) when the product matches one of Posts → Stickers; no sticker if it cannot be drawn
    try {
      const it = post.item_id && (erp.state.items || []).find(x => x.id === post.item_id);
      const stk = stickerFor(cfg.stickers, [...(it ? [it.customer, it.internal, it.name, it.waAlias, it.waGroup, it.cat] : []), ...caption.split('\n').slice(0, 2)]);
      if (stk) buf = await addSticker(buf, stk);
    } catch (e) { event({ ts: now(), type: 'status', status: 'note', postId: post.id, note: 'sticker not added: ' + (e.message || e) }); }
    let msgId = null;
    try { msgId = await transport.sendStatus({ image: buf, caption, jids: phones.map(jidOf) }); }
    catch (e) { return fail('WhatsApp did not accept the post: ' + (e.message || e)); }
    if (msgId) {                                               // a reply to this Status is about its product
      const m = (st.statusMsgs ||= {}); m[msgId] = { ts: now(), postId: post.id, itemId: post.item_id || null, caption: caption.slice(0, 300) };
      for (const [k, v] of Object.entries(m)) if (now() - v.ts > 3 * 86400000) delete m[k];
    }
    await done('posted', { viewers: phones.length, posted_at: iso() });
    st.statusLog.push({ ts: now(), mode: cfg.mode }); event({ ts: now(), type: 'status', status: 'posted', text: caption, postId: post.id, viewers: phones.length, mode: cfg.mode }); save();
    return { action: 'posted', viewers: phones.length };
  }

  // skip / edit / approve ... coming from the app's list
  async function applyPlanActions(list) {
    return serial(async () => {
      let n = 0;
      for (const a of list) {
        if (a.op === 'refresh') { await refresh(true); await revalidateIfNew(); n++; continue; }
        if (a.op === 'testSend') { if (await testSend(a.key)) n++; continue; }
        if (a.op === 'testReset') { if (testReset(a.key)) { await refreshTests(); n++; } continue; }
        if (a.op === 'handled') { let k = 0; for (const e of st.escalations) if (!e.done && e.phone === a.key) { e.done = true; k++; } if (k) { save(); cal.rebuild(); n++; } continue; }
        if (a.op === 'learnDone') { const k = String(a.key || ''); const before = (st.learn || []).length; st.learn = (st.learn || []).filter(x => String(x.ts) !== k && k !== 'all'); if (st.learn.length !== before) { save(); n++; } continue; }
        if (a.op === 'tone') {                                     // payment reminders' tone for one customer: standard / gentle / normal / firm
          const t = String(a.text || ''); if (!['standard', 'gentle', 'normal', 'firm'].includes(t) || !a.key) continue;
          (st.partyTone ||= {})[a.key] = { tone: t, by: 'you', at: now() }; save(); cal.rebuild(); n++; continue;
        }
        if (a.op === 'words') { if (st.partyWords && st.partyWords[a.key]) { delete st.partyWords[a.key]; save(); cal.rebuild(); n++; } continue; }   // stop carrying your lines
        if (a.op === 'leadDone') { const L = st.leads?.[a.key]; if (L) { L.done = true; save(); n++; } continue; }
        if (a.op === 'resume') {
          const key = String(a.key || ''), pid = key.split(':')[1];
          if (key.startsWith('wrong:')) { if (st.wrongNumbers) delete st.wrongNumbers[pid]; }
          else {
            if (st.holds) delete st.holds[key];
            const p = erp?.state.parties.find(x => x.id === pid), ph = p && normPhone(p.phone);
            if (ph && key.startsWith('payment:') && (st.unanswered[ph] || 0) >= cfg.maxUnansweredPayment) st.unanswered[ph] = 0;
          }
          event({ ts: now(), type: 'plan', status: 'restored', partyId: pid, note: 'Resumed by you' }); save(); cal.rebuild(); n++; continue;
        }
        try { if (cal.applyAction(a)) n++; } catch (e) { event({ ts: now(), type: 'plan', status: 'action-failed', note: String(e.message || e).slice(0, 120) }); }
      }
      return n;
    });
  }

  // For the ERP's Outstanding list: per customer, the last WhatsApp (agent or you) and the next one planned
  function partyFollow() {
    const out = {}, v = cal.view, byPhone = new Map((erp?.state.parties || []).flatMap(p => partyPhones(p).map(ph => [ph, p.id])));
    for (const e of st.log) {
      if (e.dir !== 'out' || e.test || e.status === 'failed') continue;
      const pid = e.partyId || byPhone.get(e.phone); if (!pid) continue;
      const k = e.kind === 'payment' ? 'lastPay' : e.kind === 'sales' ? 'lastSales' : e.manual ? 'lastYou' : null;
      if (!k || (e.kind !== 'manual' && e.mode !== cfg.mode)) continue;
      const o = (out[pid] ||= {}); if (!o[k] || o[k].at < e.ts) o[k] = { at: e.ts, text: String(e.text || '').slice(0, 220) };
    }
    for (const [pid, n] of Object.entries((v && v.next) || {})) Object.assign((out[pid] ||= {}), { nextPay: n.payment || null, nextSales: n.sales || null });
    for (const h of (v && v.held) || []) if (h.partyId && h.kind === 'payment') (out[h.partyId] ||= {}).held = h.reason;
    for (const [pid, why] of Object.entries((v && v.excluded) || {})) if (out[pid] && !out[pid].nextPay && !out[pid].held) out[pid].why = why;
    for (const o of Object.values(out)) for (const k of ['lastPay', 'lastSales', 'lastYou']) if (o[k]) o[k] = { at: new Date(o[k].at).toISOString(), text: o[k].text };
    for (const [pid, t] of Object.entries(st.partyTone || {})) if (t.tone && t.tone !== 'normal') (out[pid] ||= {}).tone = t.tone;
    return out;
  }
  // sales screens in the app: results, new numbers, replies to learn from, which products are slow / new
  function salesView() {
    const cut = now() - 30 * 86400000;
    return {
      salesReport: salesReport(28),
      leads: Object.values(st.leads || {}).filter(L => !L.done && L.last > cut).sort((a, b) => b.last - a.last).slice(0, 40)
        .map(L => ({ phone: L.phone, first: new Date(L.first).toISOString(), last: new Date(L.last).toISOString(), texts: L.texts.slice(-3).map(x => x.text) })),
      learn: (st.learn || []).slice(-30).reverse().map(x => ({ ts: x.ts, name: x.name, text: x.text, at: new Date(x.ts).toISOString() })),
      catalogue: book ? { ready: book.readyItems.length, slow: book.slowItems().map(it => it.id), fresh: book.newArrivals().map(it => it.id), wa: catalogView() } : null,
    };
  }

  // what the app's Agent screen shows at the top
  function snapshot() {
    const today = ist(now()).ymd, mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today && e.status !== 'failed');
    return {
      v: 1, mode: cfg.mode, plan: cal.summary(), paused: !!(st.paused || st.appPaused), pausedBy: st.appPaused ? 'app' : st.paused ? 'owner/auto' : null,
      startedAt: new Date(startedAt).toISOString(), lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      candidates: { payment: cands.payment.filter(c => c.phone).length, sales: cands.sales.filter(c => c.phone).length },
      today: { payment: mine.filter(e => e.dir === 'out' && e.kind === 'payment').length, sales: mine.filter(e => e.dir === 'out' && e.kind === 'sales').length,
        replies: mine.filter(e => e.dir === 'out' && e.kind === 'reply').length, inbound: mine.filter(e => e.dir === 'in').length },
      postsToday: (st.statusLog || []).filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today).length, postLimit: cfg.maxPostsPerDay,
      limitToday: dailyLimit(cfg, st, now()), waitingForYou: st.escalations.filter(e => !e.done).length,
    };
  }
  function applyCommand(cmd) {
    if (cmd === 'pause') st.appPaused = true;
    else if (cmd === 'resume') { st.appPaused = false; st.paused = false; failures = 0; }
    else return;
    event({ ts: now(), type: 'control', note: `${cmd} from the app` }); save();
  }

  return { refresh, tick, tickStatus, handleInbound, syncLabels, syncCatalog, ordersChanged, applyPlanActions, publicPlan: () => { const p = cal.publicView(), tests = st.tests || [], standing = standingView(), extra = { salesDesk: salesDeskView(), tests, callList: callList(standing), parties: partyFollow(), standing, ...salesView() }; return p ? { ...p, ...extra } : { v: 2, days: [], ...extra }; }, get calendar() { return cal; }, statusText, snapshot, applyCommand, applySettings, get cands() { return cands; }, st };
}
