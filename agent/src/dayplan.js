// The day's list: who the agent will message today, with the exact messages, so you can review them first.
//
//  • The list for the next sending day is built after `listReadyHour` (default 6 pm) and kept up to date.
//  • Nothing is sent until you approve the list in the app. You can skip a customer or edit a message.
//  • A skipped / dropped customer is replaced by the next one in line.
//  • Before every message the ERP data is re-read: someone who has paid in full or been given a later follow-up date
//    is taken off the list, and someone who paid part gets a message with the new balance.
//  • A message you wrote yourself is never overwritten: if the figures changed since you wrote it, it is held for you.
import { buildCandidates, pickNext, inr, fmtDate } from './plan.js';
import { canSendOutreach, checkDraft, dailyLimit, sentTodayCount } from './policy.js';
import { ist } from './time.js';

const DAY = 86400000;
const pad = n => String(n).padStart(2, '0');
export const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dowOf = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();
export const nextSendingDay = (fromYmd, cfg) => { for (let n = 1; n <= 7; n++) { const d = addDays(fromYmd, n); if (cfg.daysOn.includes(dowOf(d))) return d; } return addDays(fromYmd, 1); };
const dayStartTs = (ymd, cfg) => Date.parse(`${ymd}T${pad(cfg.hoursStart)}:00:00+05:30`);

// Which day's list should exist right now?
export function targetDay({ now, cfg, sentToday, limit, hasTodayPlan }) {
  const t = ist(now);
  const switchHour = Math.max(cfg.hoursEnd, cfg.listReadyHour ?? cfg.hoursEnd);
  const todayOk = cfg.daysOn.includes(t.dow) && t.hour < switchHour && (hasTodayPlan || sentToday < limit);
  return todayOk ? t.ymd : nextSendingDay(t.ymd, cfg);
}

const HARD = ['agent is off', 'paused by owner', 'paused from the app', 'outside business hours', 'daily limit reached', 'hourly limit reached'];
const amountSigOf = c => c.kind === 'payment' ? `${Math.round(c.balance)}|${Math.round(c.overdueAmount)}` : '';
const sigOf = c => c.kind === 'payment'
  ? amountSigOf(c) + '|' + (c.bills || []).map(b => `${b.date}:${Math.round(b.remaining)}:${b.daysSince}`).join(',')
  : `${c.lastItem}|${c.daysSince}`;
const factsOf = c => ({ balance: c.balance || 0, overdueAmount: c.overdueAmount || 0, bills: (c.bills || []).slice(0, 14).map(b => ({ remaining: b.remaining })) });
const infoOf = c => c.kind === 'payment'
  ? { balance: c.balance, overdueAmount: c.overdueAmount, maxOverdueDays: c.maxOverdueDays, promiseDue: c.promiseDue || null, lastNote: c.lastNote || null }
  : { daysSince: c.daysSince, lastItem: c.lastItem || '', lastSaleDate: c.lastSaleDate || null, lastNote: c.lastNote || null };
const candOf = it => ({ kind: it.kind, partyId: it.partyId, name: it.name, phone: it.phone });
const draftCheck = (it, text) => it.edited
  ? (String(text || '').trim() ? (String(text).length <= 1000 ? { ok: true } : { ok: false, reason: 'message too long' }) : { ok: false, reason: 'empty message' })   // your own words: only length / empty are checked
  : checkDraft(text, it.kind === 'payment' ? { ...it.facts } : { balance: 0, bills: [] });

export function createDayPlan({ cfg, st, save, event, brain, now, getErp }) {
  const asOfFor = day => (ist(now()).ymd >= day ? now() : dayStartTs(day, cfg));
  const candsFor = plan => { const erp = getErp(); return erp ? buildCandidates(erp, cfg, asOfFor(plan.day), { promises: st.promises }) : null; };
  const active = plan => plan.items.filter(i => i.status === 'queued' || i.status === 'sending').length;
  const nextItem = plan => plan.items.find(i => i.status === 'queued' && i.ok) || null;
  const log = (type, o) => event({ ts: now(), type: 'plan', ...o });

  async function makeItem(c, plan, replacement) {
    let msg; try { msg = await brain.composeOutreach(c); } catch { return null; }
    const chk = checkDraft(msg.text, c.kind === 'payment' ? c : { ...c, balance: 0, bills: [] });
    if (!chk.ok) { event({ ts: now(), type: 'draft-rejected', name: c.name, reason: chk.reason }); return null; }
    return {
      key: c.kind + ':' + c.partyId, kind: c.kind, partyId: c.partyId, name: c.name, phone: c.phone,
      text: msg.text, source: msg.source, edited: false, ok: replacement ? !!(plan.approvedAt && cfg.autoApproveNext) : false,
      status: 'queued', tag: replacement ? 'new' : null, note: null, info: infoOf(c), facts: factsOf(c), amountSig: amountSigOf(c), sig: sigOf(c), addedAt: now(),
    };
  }

  // Top the list up to the day's limit with the next customers in line.
  async function fill(plan, cands, replacement) {
    const asOf = asOfFor(plan.day), limit = dailyLimit(cfg, st, asOf);
    const sent = plan.day === ist(now()).ymd ? sentTodayCount(cfg, st, now()) : 0;
    const taken = new Set(plan.items.map(i => i.partyId));
    for (let guard = 0; guard < 40 && active(plan) + sent < limit; guard++) {
      const seq = (st.outreachSeq || 0) + plan.items.filter(i => i.status === 'queued').length;
      const { cand } = pickNext(cands, c => taken.has(c.partyId) ? { ok: false, reason: 'in the list' } : canSendOutreach({ cand: c, now: asOf, cfg, st, planning: true }), { seq, salesEvery: cfg.salesEvery });
      if (!cand) break;
      taken.add(cand.partyId);
      const it = await makeItem(cand, plan, replacement);
      if (it) { plan.items.push(it); if (replacement) log('plan', { status: 'added', name: it.name, partyId: it.partyId, note: 'Brought up as the next customer in line' }); }
    }
  }

  function drop(it, reason) {
    it.status = 'dropped'; it.reason = reason; it.droppedAt = now();
    log('plan', { status: 'dropped', name: it.name, partyId: it.partyId, note: reason });
  }

  async function buildFor(day) {
    const erp = getErp(); if (!erp) return;
    const plan = { v: 1, day, builtAt: now(), approvedAt: null, items: [] };
    const cands = buildCandidates(erp, cfg, asOfFor(day), { promises: st.promises });
    await fill(plan, cands, false);
    st.plan = plan; save();
    log('plan', { status: 'ready', note: `List for ${fmtDate(day)} is ready: ${plan.items.length} customer${plan.items.length === 1 ? '' : 's'} to review` });
    save();
  }

  async function ensurePlan() {
    if (!getErp()) return;
    const today = ist(now()).ymd;
    const day = targetDay({ now: now(), cfg, sentToday: sentTodayCount(cfg, st, now()), limit: dailyLimit(cfg, st, now()), hasTodayPlan: st.plan?.day === today });
    if (st.plan && st.plan.day === day) return;
    await buildFor(day);
  }

  // Re-check every waiting customer against the latest ERP data (payment received, new follow-up date, ...).
  async function revalidate() {
    const plan = st.plan; if (!plan) return;
    const cands = candsFor(plan); if (!cands) return;
    const by = { payment: new Map(cands.payment.map(c => [c.partyId, c])), sales: new Map(cands.sales.map(c => [c.partyId, c])) };
    const asOf = asOfFor(plan.day);
    let dirty = false;
    for (const it of plan.items) {
      if (it.status !== 'queued' && it.status !== 'review') continue;
      const c = by[it.kind].get(it.partyId);
      const gate = c ? canSendOutreach({ cand: c, now: asOf, cfg, st, planning: true }) : null;
      if (!c || !gate.ok) {
        drop(it, !c ? (it.kind === 'payment' ? (cands.excluded[it.partyId] || 'no longer due') : (cands.owing.has(it.partyId) ? 'now overdue on payment' : 'no longer due for a check-in')) : gate.reason);
        dirty = true; continue;
      }
      const sig = sigOf(c), amountSig = amountSigOf(c);
      if (sig === it.sig) continue;
      const amountChanged = it.kind === 'payment' && amountSig !== it.amountSig;
      const was = it.info && it.info.balance, note = amountChanged
        ? (c.balance < (was ?? c.balance) ? `Payment received — balance ${inr(was)} → ${inr(c.balance)}` : `Balance changed ${inr(was || 0)} → ${inr(c.balance)}`) : null;
      it.info = infoOf(c); it.facts = factsOf(c); dirty = true;
      if (it.edited) {
        if (amountChanged) { it.status = 'review'; it.note = note + ' — your edited message may be out of date'; it.pendingAmountSig = amountSig; it.pendingSig = sig; log('plan', { status: 'review', name: it.name, partyId: it.partyId, note: it.note }); }
        else it.sig = sig;
        continue;
      }
      let msg = null; try { msg = await brain.composeOutreach(c); } catch {}
      if (msg && checkDraft(msg.text, c.kind === 'payment' ? c : { ...c, balance: 0, bills: [] }).ok) {
        it.text = msg.text; it.source = msg.source; it.sig = sig; it.amountSig = amountSig;
        if (note) { it.tag = 'updated'; it.note = note; log('plan', { status: 'updated', name: it.name, partyId: it.partyId, note: note + ' — message updated' }); }
      } else { it.status = 'review'; it.note = 'Figures changed and the message could not be rebuilt — please edit it'; it.pendingSig = sig; it.pendingAmountSig = amountSig; }
    }
    await fill(plan, cands, true);
    if (dirty) save();
  }

  // Actions from the app: skip, unskip, edit, reset, keep, approve, approveItem, refresh.
  async function applyAction(a) {
    const plan = st.plan; if (!plan || (a.day && a.day !== plan.day)) return false;
    const it = plan.items.find(i => i.key === a.key);
    const cands = () => candsFor(plan);
    switch (a.op) {
      case 'approve':
        plan.approvedAt = now(); for (const i of plan.items) if (i.status === 'queued') i.ok = true;
        log('plan', { status: 'approved', note: `List for ${fmtDate(plan.day)} approved: ${plan.items.filter(i => i.status === 'queued').length} customers` }); break;
      case 'approveItem': if (it && it.status === 'queued') it.ok = true; break;
      case 'skip':
        if (!it || !['queued', 'review'].includes(it.status)) return false;
        it.status = 'skipped'; it.reason = 'Skipped by you'; log('plan', { status: 'skipped', name: it.name, partyId: it.partyId, note: 'Skipped by you' });
        { const c = cands(); if (c) await fill(plan, c, true); } break;
      case 'unskip':
        if (!it || it.status !== 'skipped') return false;
        it.status = 'queued'; it.ok = !!plan.approvedAt; it.reason = null; log('plan', { status: 'restored', name: it.name, partyId: it.partyId, note: 'Skip undone' }); break;
      case 'edit': {
        const text = String(a.text || '').trim();
        if (!it || !['queued', 'review'].includes(it.status) || !text || text.length > 1000) return false;
        it.text = text; it.edited = true; it.tag = 'edited';
        if (it.status === 'review') { it.status = 'queued'; if (it.pendingSig) { it.sig = it.pendingSig; it.amountSig = it.pendingAmountSig; } }
        it.note = null; log('plan', { status: 'edited', name: it.name, partyId: it.partyId, note: 'Message edited by you' }); break;
      }
      case 'keep':
        if (!it || it.status !== 'review') return false;
        it.status = 'queued'; if (it.pendingSig) { it.sig = it.pendingSig; it.amountSig = it.pendingAmountSig; } it.note = null; break;
      case 'reset': {
        if (!it || !['queued', 'review'].includes(it.status)) return false;
        const c = (cands() || { payment: [], sales: [] })[it.kind].find(x => x.partyId === it.partyId);
        if (!c) { drop(it, 'no longer due'); break; }
        const msg = await brain.composeOutreach(c);
        it.text = msg.text; it.source = msg.source; it.edited = false; it.tag = null; it.note = null; it.status = 'queued'; it.sig = sigOf(c); it.amountSig = amountSigOf(c); it.info = infoOf(c); it.facts = factsOf(c); break;
      }
      default: return false;
    }
    save(); return true;
  }

  // What the app shows (no phone numbers or internal facts).
  const publicPlan = () => {
    const p = st.plan; if (!p) return null;
    return {
      v: 1, day: p.day, builtAt: new Date(p.builtAt).toISOString(), approvedAt: p.approvedAt ? new Date(p.approvedAt).toISOString() : null,
      limit: dailyLimit(cfg, st, asOfFor(p.day)),
      items: p.items.map(i => ({ key: i.key, kind: i.kind, partyId: i.partyId, name: i.name, text: i.text, source: i.source, edited: !!i.edited, ok: !!i.ok, status: i.status, reason: i.reason || null, tag: i.tag || null, note: i.note || null, info: i.info, sentAt: i.sentAt ? new Date(i.sentAt).toISOString() : null, sentMode: i.sentMode || null })),
    };
  };
  const summary = () => {
    const p = st.plan; if (!p) return null;
    const n = s => p.items.filter(i => i.status === s).length;
    return { day: p.day, approved: !!p.approvedAt, queued: n('queued'), review: n('review'), sent: n('sent'), skipped: n('skipped'), dropped: n('dropped') };
  };

  return { ensurePlan, revalidate, applyAction, fill, drop, nextItem, candOf, draftCheck, publicPlan, summary, HARD, candsFor, get plan() { return st.plan; } };
}
