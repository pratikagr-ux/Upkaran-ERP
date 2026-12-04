// The agent's day-to-day loop, written so it can be tested without WhatsApp, the AI or the cloud.
import { buildCandidates, pickNext, inr, fmtDate } from './plan.js';
import { canSendOutreach, canReply, nextGapMs, checkDraft, dailyLimit, canPostStatus } from './policy.js';
import { pushConvo } from './agentState.js';
import { normPhone, jidOf } from './phone.js';
import { sanitizeSettings, audienceParties, DEFAULT_AUDIENCE } from '../../src/agentRules.mjs';
import { ist } from './time.js';
import { createCalendar, addDays } from './calendar.js';
import { THANKS_VARIANT, fill } from './variants.js';
import { billsPdf } from './billsPdf.js';

export function createAgent({ cfg, loadRows, loadErp, transport, brain, store, now = () => Date.now(), rnd = Math.random, log = () => {} }) {
  const { st, save, event } = store;
  st.promises ||= {}; st.promiseAt ||= {};
  if (!st.statementSince) { st.statementSince = ist(now()).ymd; save(); }   // monthly statements start from the next 1st
  let erp = null, cands = { payment: [], sales: [] }, refreshedAt = 0, nextSendAt = 0, failures = 0, lastTickAt = 0, dirty = false;
  const startedAt = now();
  const cal = createCalendar({ cfg, st, save, event, brain, now, getErp: () => erp });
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
    Object.assign(cfg, s.limits); cfg.alertPhone = s.alertPhone || ''; brain.setRules?.(s.rules); brain.setInstructions?.(s.instructions); brain.setPayInfo?.(s.payInfo);
    st.settings = raw; if (announce) { event({ ts: now(), type: 'settings', note: 'settings updated from the app' }); save(); }
  }
  if (st.settings) applySettings(st.settings, false);

  async function refresh(force = false, maxAgeMs = cfg.refreshMinutes * 60000) {
    if (!force && erp && now() - refreshedAt < maxAgeMs) return;
    erp = await loadErp(await loadRows());
    brain.setErp?.(erp);
    cands = buildCandidates(erp, cfg, now(), { promises: st.promises });
    refreshedAt = now(); dirty = true;
    scanPayments(); checkPromises();
    log(`refreshed: ${cands.payment.length} payment and ${cands.sales.length} sales candidates`);
  }

  async function deliver({ phone, text, kind, cand, test = false, key = null, origin = null, media = null }) {
    const ts = now();
    let status = 'would-send';
    if (cfg.mode === 'live') {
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
    st.log.push({ ts, phone, kind, dir: 'out', mode: cfg.mode, status, partyId: cand?.partyId, name: cand?.name, text: shown, ...(test ? { test: true } : {}), ...(key ? { key } : {}), ...(origin ? { origin } : {}), ...(media ? { media: media.type } : {}) });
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
    save();
    return status !== 'failed';
  }

  // Alerts go to the number saved in Settings (your own WhatsApp), else to the agent's own number ("message yourself").
  const alertTo = () => cfg.alertPhone || cfg.ownerPhone;
  async function notifyOwner(text) {
    if (!alertTo()) { event({ ts: now(), type: 'owner-note-unsent', text }); return; }
    await deliver({ phone: alertTo(), text, kind: 'owner' });
  }

  // ── Payments recorded in the ERP: a thank-you with the new balance, and promises kept / broken.
  const recentPay = (pid, days) => { const from = addDays(ist(now()).ymd, -days); return (erp?.state.payments || []).filter(x => x.partyId === pid && x.date >= from && x.amount > 0); };
  function scanPayments() {
    const today = ist(now()).ymd, from = addDays(today, -3), first = !st.paySeen;
    st.paySeen ||= {}; st.payTold ||= {}; st.thanksQueue ||= [];
    for (const x of erp.state.payments || []) {
      if (!x.id || st.paySeen[x.id] || !x.date || x.date < addDays(today, -10)) continue;
      st.paySeen[x.id] = x.date;
      if (first || !cfg.thankYou || x.date < from || !(x.amount > 0) || !x.partyId) continue;   // first run: everything already there counts as seen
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
    return fill(THANKS_VARIANT, { paid: inr(paid), after: bal >= 1 ? `Ab baaki: *${inr(bal)}*` : 'Ab aapka koi baaki nahi hai 👍' });
  };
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
      const ok = await deliver({ phone, text: thanksText(party, q.ids), kind: 'thanks', cand: { partyId: party.id, name: party.name }, test: !!party.test });
      if (ok) { for (const id of q.ids) st.payTold[id] = now(); drop(); }
      return;                                                  // one message per tick
    }
  }
  // "Paid" / a screenshot: a payment recorded in the last 5 days that we haven't told them about → confirm it.
  function confirmRecentPayment(party) {
    const fresh = recentPay(party.id, 5).filter(x => !st.payTold[x.id]);
    if (!fresh.length) return null;
    const paid = fresh.reduce((a, x) => a + x.amount, 0), bal = Math.max(0, erp.getCustomerBal(party.id));
    for (const x of fresh) st.payTold[x.id] = now();
    if (st.thanksQueue) st.thanksQueue = st.thanksQueue.filter(q => q.partyId !== party.id);
    return `Ji bhaiya 🙏 *${inr(paid)}* ka payment mil gaya hai (${[...new Set(fresh.map(x => fmtDate(x.date)))].join(', ')}). Dhanyawad!\n${bal >= 1 ? `Ab baaki: *${inr(bal)}*` : 'Ab aapka koi baaki nahi hai 👍'}\n— Pratik, Upkaran`;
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
  function callList() {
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
    return out.sort((a, b) => b.balance - a.balance).slice(0, 60);
  }

  // One step of outreach: at most one message, and only when every rule allows it.
  async function tick() {
    if (cfg.mode === 'off') return { action: 'off' };
    if (tickRunning) return { action: 'busy' };
    tickRunning = true;
    try { return await serial(async () => { await refresh(); await sendThanks(); return cfg.dayPlan ? tickPlan() : tickDirect(); }); } finally { tickRunning = false; }
  }

  // The normal way: send today's approved part of the calendar, re-checked against the latest data just before each message.
  async function tickPlan() {
    lastTickAt = now();
    await refresh(); await revalidateIfNew(); if (!cal.view) cal.rebuild();
    await maybeSummary();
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
      if (!cur.edited && brain.hasAI) { try { text = (await brain.composeOutreach(cur.cand)).text; } catch {} }
      const chk = cur.edited ? (text && text.length <= 1000 ? { ok: true } : { ok: false, reason: 'empty or too long' }) : checkDraft(text, cur.kind === 'payment' ? cur.cand : { ...cur.cand, balance: 0, bills: [] });
      if (!chk.ok) { event({ ts: now(), type: 'draft-rejected', name: cur.name, reason: chk.reason }); cal.block(today, cur.key, 'held by a safety rule: ' + chk.reason, cur.name); cal.rebuild(); continue; }
      const sent = await deliver({ phone: cur.phone, text, kind: cur.kind, cand: { partyId: cur.partyId, name: cur.name }, key: cur.key, origin: cur.origin });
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

  const ownerCommand = async text => {
    const t = text.trim().toLowerCase();
    if (/^(pause|stop agent|rok do)\b/.test(t)) { st.paused = true; save(); await notifyOwner('⏸ Agent paused. Send "resume" to start again.'); return true; }
    if (/^(resume|start agent|chalu)\b/.test(t)) { st.paused = false; failures = 0; save(); await notifyOwner('▶️ Agent resumed.'); return true; }
    if (/^status\b/.test(t)) { await notifyOwner(statusText()); return true; }
    return false;
  };
  function statusText() {
    const today = ist(now()).ymd, mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today);
    return `Agent ${st.paused ? 'PAUSED' : cfg.mode.toUpperCase()}\nToday: ${mine.filter(e => e.dir === 'out' && e.kind === 'payment').length} payment, ${mine.filter(e => e.dir === 'out' && e.kind === 'sales').length} sales, ${mine.filter(e => e.kind === 'reply').length} replies\nWaiting for you: ${st.escalations.filter(e => !e.done).length}`;
  }

  // A message YOU typed to a customer (on the phone, or through the ERP's WhatsApp button): remembered as the last
  // conversation, so the agent waits a few days before its next reminder, and it counts as answering their open question.
  async function handleOwnMessage({ phone, text, ts }) {
    if (!phone || phone === cfg.ownerPhone || phone === cfg.alertPhone) return { action: 'self' };
    await refresh();
    const party = erp.state.parties.find(p => normPhone(p.phone) === phone);
    if (!party) return { action: 'unknown-number' };
    st.log.push({ ts, phone, kind: 'manual', dir: 'out', manual: true, mode: cfg.mode, status: 'sent', partyId: party.id, name: party.name, text: String(text || '').slice(0, 500) });
    pushConvo(st, phone, 'you', text, ts);
    for (const e of st.escalations) if (e.phone === phone && !e.done && e.ts <= ts) e.done = true;
    event({ ts, type: 'message', dir: 'out', kind: 'manual', phone, name: party.name, text: String(text || '').slice(0, 300), note: 'sent by you' });
    dirty = true; save();
    return { action: 'manual-out' };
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
      if (bal < 1 || !bills.length) { await deliver({ phone, text: 'Ji bhaiya 🙏 Abhi aapka koi bill baaki nahi dikh raha.\n— Pratik, Upkaran', kind: 'reply', cand, test }); return null; }
      const { buf, count } = billsPdf({ party, bills, balance: bal, todayYmd: ist(now()).ymd });
      const safe = String(party.name).replace(/[^\w\s-]/g, '').trim().slice(0, 40) || 'bills';
      await deliver({ phone, text: x.text || '', kind: 'reply', cand, test, media: { type: 'document', buf, fileName: `Upkaran pending bills - ${safe}.pdf`, label: `PDF: ${count} unpaid bill${count === 1 ? '' : 's'}` } });
      return null;
    }
    return null;
  }

  async function handleInbound({ phone, text = '', ts = now(), fromMe = false, media = null }) {
    if (fromMe) return handleOwnMessage({ phone, text, ts });
    if (cfg.ownerPhone && phone === cfg.ownerPhone) { await ownerCommand(text); return { action: 'owner-command' }; }
    if (cfg.alertPhone && phone === cfg.alertPhone && await ownerCommand(text)) return { action: 'owner-command' };   // your number can also be a (test) customer
    await refresh();
    const party = erp.state.parties.find(p => normPhone(p.phone) === phone);
    const shownIn = media ? `[${media}]${text ? ' ' + text : ''}` : text;
    st.log.push({ ts, phone, kind: 'inbound', dir: 'in', mode: cfg.mode, text: shownIn, partyId: party?.id, ...(media ? { media } : {}) });
    event({ ts, type: 'message', dir: 'in', phone, name: party?.name, text: shownIn });
    if (!party) { save(); return { action: 'unknown-number' }; }   // never reply to numbers that are not in your parties list
    st.unanswered[phone] = 0;
    pushConvo(st, phone, 'them', shownIn, ts);
    dirty = true;                                            // a fresh conversation re-plans their next reminder
    const cand = [...cands.payment, ...cands.sales].find(c => c.partyId === party.id) ||
      { kind: 'payment', partyId: party.id, name: party.name, phone, balance: Math.max(0, erp.getCustomerBal(party.id)), overdueAmount: 0, bills: [] };
    if (media && !text && (media === 'photo' || media === 'document')) {   // most often a payment screenshot: already recorded → confirm it
      const conf = confirmRecentPayment(party);
      if (conf) {
        const can = canReply({ phone, now: now(), cfg, st, test: !!party.test });
        if (can.ok) await deliver({ phone, text: conf, kind: 'reply', cand, test: !!party.test });
        event({ ts: now(), type: 'decision', name: party.name, intent: 'paid_confirmed', note: `Sent a ${media}; the payment is already recorded — confirmed to them` });
        save(); return { action: 'handled', intent: 'paid_confirmed', escalated: false };
      }
    }
    if (media && !text) {                                     // a photo / PDF / voice note: most often a payment screenshot — for you to check
      st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text: shownIn, note: `Sent a ${media} — maybe a payment screenshot; please check`, done: false });
      event({ ts: now(), type: 'escalation', partyId: party.id, name: party.name, phone, text: shownIn, note: `Sent a ${media} — maybe a payment screenshot; please check`, intent: 'media' });
      const can = canReply({ phone, now: now(), cfg, st, test: !!party.test });
      if (media === 'photo' && can.ok) await deliver({ phone, text: 'Dhanyawad bhaiya 🙏 Hum check karke confirm karte hain.\n— Pratik, Upkaran', kind: 'reply', cand, test: !!party.test });
      await notifyOwner(`📎 ${party.name} (+${phone}) sent a ${media}. Please check WhatsApp.${cand.balance ? `\nOutstanding: ${inr(cand.balance)}` : ''}${media === 'photo' || media === 'document' ? '\n\n' + bankHint(party) : ''}`);
      save(); return { action: 'handled', intent: 'media', escalated: true };
    }
    const d = await brain.decideReply({ cand, history: st.convos[phone] || [], inbound: text, now: now() });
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
      else { d.escalate = true; d.note = (d.note ? d.note + '\n' : '') + bankHint(party); }
    }
    if (d.optout || d.promiseDate) dirty = true;           // takes them off today's list at the next check
    if (d.promiseDate) {
      st.promises[party.id] = d.promiseDate; st.promiseAt[party.id] = ts; st.notes.push({ ts, partyId: party.id, name: party.name, type: 'payment', response: text, followUpDate: d.promiseDate, status: 'open' });
      event({ ts: now(), type: 'promise', partyId: party.id, name: party.name, phone, response: text, followUpDate: d.promiseDate });
    }
    if (d.reply) {
      const can = d.optout ? { ok: true } : canReply({ phone, now: now(), cfg, st, test: !!party.test });
      if (can.ok) await deliver({ phone, text: d.reply, kind: 'reply', cand, test: !!party.test });
      else event({ ts: now(), type: 'reply-blocked', name: party.name, reason: can.reason });
    }
    const problems = [];
    for (const x of d.sends || []) { const why = await sendExtra(x, { phone, party, cand, test: !!party.test }); if (why) problems.push(why); }
    if (problems.length) { d.escalate = true; d.note = (d.note ? d.note + ' — ' : '') + problems.join('; '); if (!d.reply) { const can = canReply({ phone, now: now(), cfg, st, test: !!party.test }); if (can.ok) await deliver({ phone, text: CANNED_CHECK, kind: 'reply', cand, test: !!party.test }); } }
    if (d.escalate) {
      st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text, note: d.note, done: false });
      event({ ts: now(), type: 'escalation', partyId: party.id, name: party.name, phone, text, note: d.note, intent: d.intent });
      await notifyOwner(`⚠️ ${party.name} (+${phone}) wrote:\n"${text}"${d.note && d.note !== text ? '\n\n' + d.note : ''}${cand.balance ? `\n\nOutstanding: ${inr(cand.balance)}` : ''}`);
    }
    save();
    return { action: 'handled', intent: d.intent, escalated: d.escalate, replied: !!d.reply, sent: (d.sends || []).map(x => x.type) };
  }

  const CANNED_CHECK = 'Dhanyawad bhaiya 🙏 Hum thodi der mein bhejte hain.\n— Pratik, Upkaran';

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
    let phones = audienceParties(erp.state.parties, audience, st.optouts).map(p => p.phone);
    if (audience.mode === 'all' && cfg.mode === 'live' && transport && transport.knownContacts) phones = [...new Set([...phones, ...transport.knownContacts().filter(x => !st.optouts.includes(x))])];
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
    try { await transport.sendStatus({ image: buf, caption, jids: phones.map(jidOf) }); }
    catch (e) { return fail('WhatsApp did not accept the post: ' + (e.message || e)); }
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

  return { refresh, tick, tickStatus, handleInbound, applyPlanActions, publicPlan: () => { const p = cal.publicView(), tests = st.tests || [], calls = callList(); return p ? { ...p, tests, callList: calls } : tests.length || calls.length ? { v: 2, days: [], tests, callList: calls } : null; }, get calendar() { return cal; }, statusText, snapshot, applyCommand, applySettings, get cands() { return cands; }, st };
}
