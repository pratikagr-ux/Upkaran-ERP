// The follow-up calendar: who gets a WhatsApp on each of the next 14 days, payment and sales mixed, worked out from the
// ERP every time something changes. Your decisions (approve a day, skip, edit a message) are kept separately per day
// and laid on top, so a new payment, sale or follow-up re-plans the days without losing them.
//
// Rules, per customer:
//   Payment  first reminder the day a bill passes its credit period. Then, by the age of the oldest unpaid bill:
//            under 60 days every 15 days (`paymentGapDays`), from 60 days weekly, from 90 days every 2 days (3 a week);
//            the age is the oldest bill that is not a small leftover (`smallLeftover`).
//            Never sooner than 15 days after their last payment (`afterPaymentDays`).
//   Sales    `salesCycleDays` after the last purchase, then every `salesGapDays`; never while they are overdue on payment.
//   A follow-up date set in the ERP holds the customer back until that date (and the reminder goes ON that date).
//   A follow-up marked "send WhatsApp" is sent on exactly that date (next working day if it falls on a day off).
//   Each day takes at most the day's limit (growing from rampStart); whoever doesn't fit moves to the next day.
//   Amounts and "days" in each message are worked out for the day it will be sent.
//   Last conversation: if you or the customer messaged in the last `chatQuietDays`, the next message waits; if their
//   message is waiting for your answer (Needs you), nothing goes until you handle it (or 7 days pass).
//   Your holds from the app: "move 1–4 weeks / to a date" (st.holds[key].until) or "stop" (st.holds[key].stop).
//   A customer who said "not mine / wrong number" is left out until the phone number in party details is changed.
//   Promise: on the date the customer said they would pay, a gentle "you had said today" reminder (unless they paid).
//   Good payers (usually clear bills within credit + 10 days): first reminder a week later, gaps 1.5× longer.
//   Monthly statement: from the 1st (to the 10th) everyone with a balance gets their hisaab once; it counts as that
//   month's reminder, so the next payment reminder comes after the usual gap.
import { inr, fmtDate } from './plan.js';
import { payStage, STAGE_LABEL, unfixAge } from './variants.js';
import { createStanding, gapFor } from './standing.js';
import { ist, daysBetween } from './time.js';
import { normPhone } from './phone.js';
import { rampLimit, checkDraft } from './policy.js';

const DAY = 86400000;
export const HORIZON = 14;
export const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dowOf = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const ymdOf = ts => ist(ts).ymd;
// What an approved message said, ignoring figures: if the wording changes later (a template, a phrase, a season line) it needs your OK again
const textSigOf = t => String(t || '').toLowerCase().replace(/[\d,.₹]+/g, '#').replace(/\s+/g, ' ').trim();
const amountSigOf = c => c.kind === 'payment' ? `${Math.round(c.balance)}|${Math.round(c.overdueAmount)}` : '';

export function limitOn(cfg, st, day, firstYmd) {
  return rampLimit(cfg, Math.max(0, daysBetween(st.firstOutreachYmd || firstYmd, day)));
}

// Pure planning: ERP data + agent memory + your per-day decisions → 14 days of items (without message text).
export function project({ erp, cfg, st, nowTs, overrides = {}, horizon = HORIZON, realToday = ist(Date.now()).ymd, book = null }) {
  const t = ist(nowTs), t0 = t.ymd, S = erp.state;
  const sendingDay = d => cfg.daysOn.includes(dowOf(d));
  const todayOpen = sendingDay(t0) && t.hour < cfg.hoursEnd;
  const days = Array.from({ length: horizon }, (_, i) => addDays(t0, i));
  const isOpen = d => sendingDay(d) && (d !== t0 || todayOpen);
  const nextOpen = d => { for (let i = 0; i < 30; i++) { const x = addDays(d, i); if (isOpen(x) && x >= t0) return x; } return d; };
  const firstYmd = days.find(isOpen) || t0;
  const shift = d => daysBetween(realToday, d);           // ERP "days since" are counted from the real today

  const openFU = { payment: {}, sales: {} };
  for (const f of S.followups || []) {
    if (f.status !== 'open' || !openFU[f.type]) continue;
    const m = openFU[f.type]; if (!m[f.partyId] || (f.date || '') > (m[f.partyId].date || '')) m[f.partyId] = f;
  }
  const schedSent = st.schedSent || {};
  const lastSale = {}, lastItem = {};
  for (const s of S.sales || []) {
    if (s.type === 'return' || !s.partyId) continue;
    if (!lastSale[s.partyId] || s.date > lastSale[s.partyId]) { lastSale[s.partyId] = s.date; const it = (s.items || [])[0]; lastItem[s.partyId] = it ? (it.customerName || it.itemName) : ''; }
  }
  const lastPay = {}, credits = {};
  for (const x of S.payments || []) {
    if (!x.partyId || !x.date) continue;
    if (!lastPay[x.partyId] || x.date > lastPay[x.partyId]) lastPay[x.partyId] = x.date;
    (credits[x.partyId] ||= []).push({ date: x.date, amount: +x.amount || 0 });
  }
  for (const s of S.sales || []) if (s.type === 'return' && s.partyId && s.date) (credits[s.partyId] ||= []).push({ date: s.date, amount: Math.abs(+s.total || 0) });
  // Good payer: of the bills cleared in the last year (payments and returns applied oldest bill first, as the ERP does),
  // at least 3, and half or more cleared within credit + 10 days; and nothing open now beyond credit + 30 days.
  // A small old leftover (e.g. ₹245 from July while the real money is a 40-day bill) doesn't set the pace: under
  // `smallLeftover` rupees AND under 10% of what they owe. It still shows in the message's bill list.
  const paceBills = bills => { const bal = bills.reduce((a, b) => a + b.remaining, 0), small = b => b.remaining < (cfg.smallLeftover || 0) && b.remaining < 0.1 * bal;
    const big = bills.filter(b => !small(b)); return big.length ? big : bills; };
  const stand = cfg.standingOn ? createStanding({ erp, cfg, st, todayYmd: realToday }) : null;   // how each customer is treated: big buyer / small late payer …
  const goodPayer = (p, credit) => {
    if (!cfg.goodPayerSlow) return false;
    const all = erp.getPartyBills(p), cr = (credits[p.id] || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    if (paceBills(all.filter(b => b.remaining > 0.5)).some(b => b.date >= '2000' && b.daysSince > credit + 30)) return false;
    const yearAgo = addDays(realToday, -365), took = [];
    let need = 0, paid = 0, j = 0;
    for (const b of all.slice().sort((a, b) => a.date.localeCompare(b.date))) {
      need += b.orig ?? b.total ?? 0;
      while (paid < need - 0.5 && j < cr.length) paid += cr[j++].amount;
      if (paid < need - 0.5) break;
      const on = cr[j - 1] ? cr[j - 1].date : null;
      if (b.date >= '2000' && on && on >= yearAgo) took.push(Math.max(0, daysBetween(b.date, on)));
    }
    if (took.length < 3) return false;
    took.sort((a, b) => a - b);
    return took[Math.floor((took.length - 1) / 2)] <= credit + 10;
  };
  const brokenPromises = {};
  for (const x of st.promiseLog || []) if (!x.kept && x.due >= addDays(t0, -90)) brokenPromises[x.partyId] = (brokenPromises[x.partyId] || 0) + 1;
  // Monthly statements: months whose 1st–10th falls in these 14 days (from the month after the agent learned this)
  const since = st.statementSince || t0;
  const months = cfg.monthlyStatement ? [...new Set(days.filter(d => d.slice(8) <= '10').map(d => d.slice(0, 7)))].filter(m => m + '-01' >= since) : [];
  const statementSent = new Set(st.log.filter(e => e.dir === 'out' && e.mode === cfg.mode && !e.test && e.status !== 'failed' && String(e.key || '').startsWith('statement:')).map(e => e.key));
  const newSent = new Set(st.log.filter(e => e.dir === 'out' && e.mode === cfg.mode && !e.test && e.status !== 'failed' && String(e.key || '').startsWith('new:')).map(e => e.key));
  const plannedPay = {};                                      // partyId → last day a payment reminder is planned (statement keeps a week away)
  // the last conversation with each number: their messages and the ones you typed yourself (phone / ERP button)
  const chat = {};
  for (const e of st.log) {
    if (e.test || !(e.dir === 'in' || e.manual)) continue;
    const c = (chat[e.phone] ||= { ts: 0, who: '' }); if (e.ts > c.ts) { c.ts = e.ts; c.who = e.dir === 'in' ? 'they' : 'you'; }
  }
  const lastIn = {};                                          // phone → their last message (any)
  for (const e of st.log) if (e.dir === 'in' && !e.test && e.phone && e.ts > (lastIn[e.phone] || 0)) lastIn[e.phone] = e.ts;
  const waitingAnswer = {};                                   // phone → their unhandled message (Needs you), for up to 7 days
  for (const e of st.escalations || []) if (!e.done && nowTs - e.ts < 7 * DAY && e.phone) waitingAnswer[e.phone] = e;
  const holds = st.holds || {}, wrong = st.wrongNumbers || {};
  const held = [];                                            // shown in the app with the reason (and Resume where it applies)
  const quiet = cfg.chatQuietDays ?? 3;
  const sentCount = {};                                       // reminders already sent in this chase (for message variety)
  for (const e of st.log) if (e.dir === 'out' && (e.kind === 'payment' || e.kind === 'sales') && !e.test && e.status !== 'failed' && e.mode === cfg.mode) (sentCount[e.kind + ':' + e.partyId] ||= []).push(ymdOf(e.ts));
  const hidden = new Set(S.salesFollowupHidden || []);
  // what each customer was last sent (so wording is not repeated), and your lines that fit anyone (typed for 2+ customers)
  const paySent = {}, contacted = {};                        // partyId → payment messages sent; last day any message went
  for (const e of st.log) if (e.dir === 'out' && !e.test && e.status !== 'failed' && e.mode === cfg.mode && e.partyId && ['payment', 'sales', 'card'].includes(e.kind)) {
    if (e.kind === 'payment') (paySent[e.partyId] ||= []).push(e);
    const d = ymdOf(e.ts); if (!contacted[e.partyId] || d > contacted[e.partyId]) contacted[e.partyId] = d;
  }
  const lineUse = {};
  for (const w of Object.values(st.partyWords || {})) for (const l of new Set(w.lines || [])) lineUse[l] = (lineUse[l] || 0) + 1;
  const common = Object.keys(lineUse).filter(l => lineUse[l] >= 2);
  // since our last reminder: did they pay, miss a date they gave, or write back?
  const sinceLast = (p, phone) => {
    const e = (paySent[p.id] || []).at(-1); if (!e) return {};
    const d = ymdOf(e.ts), paid = (S.payments || []).filter(x => x.partyId === p.id && x.date > d && x.amount > 0 && x.account !== 'writeoff').reduce((a, x) => a + +x.amount, 0);
    const pr = st.promises?.[p.id];
    if (paid > 0) return { paid };
    if (pr && pr < realToday && pr >= addDays(realToday, -14)) return { missed: pr };
    if (lastIn[phone] > e.ts) return { replied: true };
    return { lastDate: d };
  };
  const parties = new Map(S.parties.map(p => [p.id, p]));
  const excluded = {};                                       // partyId → why nobody is planned for them
  const trackers = [], scheduled = [];

  // Follow-ups you marked "send WhatsApp on this date"
  for (const f of S.followups || []) {
    if (!f.wa || f.status !== 'open' || !f.followUpDate || schedSent[f.id] || !parties.has(f.partyId)) continue;
    const p = parties.get(f.partyId), phone = normPhone(p.phone);
    if (!phone || st.optouts.includes(phone) || p.test) continue;
    if (f.followUpDate < t0 && !(f.followUpDate === addDays(t0, -1))) continue;   // long past: not sent automatically any more
    const h = holds['sched:' + f.id];
    if (h && h.stop) { held.push({ key: 'sched:' + f.id, kind: f.type, partyId: p.id, name: p.name, reason: 'Scheduled WhatsApp stopped by you', resume: true }); continue; }
    const on = h && h.on ? nextOpen(later(h.on, t0)) : nextOpen(later(f.followUpDate < t0 ? t0 : f.followUpDate, h && h.until));
    scheduled.push({ f, p, phone, on, movedFrom: on !== f.followUpDate ? f.followUpDate : null });
  }
  const schedOn = {}; for (const s of scheduled) (schedOn[s.p.id + ':' + s.f.type] ||= []).push(s.on);

  for (const p of S.parties) {
    if (p.type === 'supplier' || p.type === 'transporter' || p.test) continue;
    const phone = normPhone(p.phone);
    if (!phone || st.optouts.includes(phone) || phone === cfg.ownerPhone) continue;
    const w = wrong[p.id];
    if (w && w.phone === phone) { excluded[p.id] = 'said "not mine / wrong number" — check the phone number in party details'; held.push({ key: 'wrong:' + p.id, kind: 'payment', partyId: p.id, name: p.name, reason: `Said this is not theirs on ${fmtDate(ymdOf(w.ts))} ("${String(w.text || '').slice(0, 60)}") — fix the phone number in party details`, resume: true }); continue; }
    const bal = erp.getCustomerBal(p.id), credit = p.credit || 30, last = st.lastOut[phone] || {};
    let sd = null;
    const ch = chat[phone], wa = waitingAnswer[phone];
    // common to payment and sales: your holds, an unanswered message, a recent chat
    const applyHolds = (key, kind, due, setOrigin) => {
      const h = holds[key];
      if (h && h.stop) { held.push({ key, kind, partyId: p.id, name: p.name, reason: `${kind === 'payment' ? 'Payment reminders' : 'Sales check-ins'} stopped by you`, resume: true }); return null; }
      if (wa) { held.push({ key, kind, partyId: p.id, name: p.name, reason: `Their message of ${fmtDate(ymdOf(wa.ts))} is waiting for your answer (Needs you)`, resume: false }); return null; }
      let note = null;
      if (h && h.until && h.until > due) { due = h.until; setOrigin('moved'); note = (h.why ? h.why + ' — next on ' : 'You moved it to ') + fmtDate(h.until); }
      // "Reschedule" to an exact day (earlier or later than the rules): holds until the next message of this kind goes out
      if (h && h.on && !(last[kind] && last[kind] > h.at)) { due = later(h.on, t0); setOrigin('moved'); note = 'You rescheduled it to ' + fmtDate(h.on); }
      if (ch && quiet > 0) {
        const q = addDays(ymdOf(ch.ts), quiet);
        if (q > due) { due = q; note = `Waiting ${quiet} days after the chat on ${fmtDate(ymdOf(ch.ts))} (${ch.who === 'you' ? 'you messaged them' : 'they messaged'})`; if (q > t0) held.push({ key, kind, partyId: p.id, name: p.name, reason: note, until: q, resume: false }); }
      }
      return { due, note };
    };
    const bills = bal >= cfg.minBalance ? erp.getPartyBills(p).filter(b => b.remaining > 0.5) : [];
    const bc = b => b.credit || credit;                                         // each bill's own credit days: a 3-day lighter sale on a 30-day customer is due in 3
    const overdueOn = d => bills.some(b => b.daysSince + shift(d) > bc(b));
    // ── payment
    if (bal < cfg.minBalance) excluded[p.id] = bal > 0.5 ? `balance ${inr(bal)} is below the ${inr(cfg.minBalance)} minimum` : lastSale[p.id] ? 'paid in full' : 'no bills yet';
    else if ((st.unanswered?.[phone] || 0) >= cfg.maxUnansweredPayment) { excluded[p.id] = 'no reply to several reminders — better to call'; held.push({ key: 'payment:' + p.id, kind: 'payment', partyId: p.id, name: p.name, reason: `No reply to ${st.unanswered[phone]} reminders in a row — better to call them. Resume sends reminders again.`, resume: true }); }
    else if (bills.length) {
      sd = stand ? stand.of(p) : null;
      const byStance = !!sd && ['cooperative', 'recovery', 'light-sales'].includes(sd.stance);       // their own pace; otherwise the normal stages
      const good = !byStance && goodPayer(p, credit), G = g => good ? Math.ceil(g * 1.5) : g;
      const grace = good || (byStance && sd.stance === 'cooperative') ? 7 : 0;      // a week's patience, but not on short terms: a 3-day bill is followed up in 3 days
      const k0 = Math.min(...bills.map(b => Math.max(0, bc(b) - b.daysSince + 1) + (bc(b) > 7 ? grace : 0)));
      const pb = paceBills(bills), ageOn = d => Math.max(...pb.map(b => b.daysSince)) + shift(d);   // the pace: oldest bill that isn't a small leftover
      // lighter terms (a bill due within a week): twice a week — 3 days after a Mon/Tue/Wed message, 4 after the others, so it settles on two fixed days
      const lighter = bills.some(b => bc(b) <= 7), twice = d => ([1, 2, 3].includes(new Date(d + 'T12:00:00Z').getUTCDay()) ? 3 : 4);
      const gapAt = d => { const a = ageOn(d); if (lighter) return Math.min(twice(d), a >= cfg.payFrequentFromDays ? cfg.payFrequentGapDays : 9); if (byStance) return gapFor(sd.stance, a, cfg); return G(a >= cfg.payFrequentFromDays ? cfg.payFrequentGapDays : a >= cfg.payWeeklyFromDays ? cfg.payWeeklyGapDays : cfg.paymentGapDays); };
      const youGentle = st.partyTone?.[p.id]?.tone === 'gentle' && st.partyTone[p.id].by === 'you';   // you chose Gentle: never faster than weekly
      // the next reminder after one on day d; when the bill crosses into a faster stage, the faster pace starts then
      const nextAfter = d => {
        let n = addDays(d, gapAt(d));
        if (byStance) return n;
        for (const [from, g] of [[cfg.payWeeklyFromDays, cfg.payWeeklyGapDays], [cfg.payFrequentFromDays, cfg.payFrequentGapDays]]) {
          const a = ageOn(d); if (a >= from) continue;
          const c = later(addDays(d, from - a), addDays(d, G(g))); if (c < n) n = c;
        }
        return n;
      };
      let due = later(addDays(realToday, k0), t0), origin = 'overdue';
      if (last.payment) { const g = youGentle ? later(nextAfter(ymdOf(last.payment)), addDays(ymdOf(last.payment), cfg.payWeeklyGapDays)) : nextAfter(ymdOf(last.payment)); if (g > due) { due = g; origin = 'repeat'; } }
      if (lastPay[p.id] && cfg.afterPaymentDays) { const g = addDays(lastPay[p.id], cfg.afterPaymentDays); if (g > due) { due = g; origin = 'afterPayment'; } }
      const fu = openFU.payment[p.id];
      if (fu && fu.followUpDate && fu.followUpDate > t0 && fu.followUpDate >= due) { due = fu.followUpDate; origin = 'followup'; }
      const pr = st.promises?.[p.id]; if (pr && pr >= t0 && pr >= due) { due = pr; origin = 'promise'; }
      for (const d of schedOn[p.id + ':payment'] || []) if (d >= due && daysBetween(due, d) < (lighter ? 3 : cfg.paymentGapDays)) { due = addDays(d, lighter ? 3 : cfg.paymentGapDays); origin = 'repeat'; }
      if (fu && fu.followUpDate && fu.followUpDate > t0) excluded[p.id] = 'follow-up set for ' + fmtDate(fu.followUpDate);
      if (pr && pr > t0) excluded[p.id] = 'customer promised ' + fmtDate(pr);
      const hh = applyHolds('payment:' + p.id, 'payment', due, o => { origin = o; });
      const paidSince = lastPay[p.id] || '0000';
      let payTr = null;
      if (hh) trackers.push(payTr = { key: 'payment:' + p.id, kind: 'payment', p, phone, bal, bills, credit, lighter, lighterCust: !!(book && book.profile(p).lighter), due: hh.due, origin, holdNote: hh.note, note: fu ? fu.response : null, eligible: overdueOn,
        gap: youGentle ? d => later(nextAfter(d), addDays(d, cfg.payWeeklyGapDays)) : nextAfter, ageOn, good, stance: byStance ? sd.stance : null, promised: origin === 'promise' ? pr : null, round: (sentCount['payment:' + p.id] || []).filter(d => d > paidSince).length,
        frRound: (sentCount['payment:' + p.id] || []).filter(d => d > paidSince && ageOn(realToday) - daysBetween(d, realToday) >= cfg.payFrequentFromDays).length });   // how many 90+ day reminders went already: picks the next step of the series
      else excluded[p.id] = held.at(-1).reason;
      if (payTr) payTr.round0 = payTr.round;
      // ── monthly statement (also to customers not yet overdue)
      const h = holds['payment:' + p.id];
      if (hh) for (const m of months) {
        const key = `statement:${p.id}:${m}`, end = m + '-10', hs = holds[key];
        if (statementSent.has(key) || (hs && hs.stop) || (last.payment && ymdOf(last.payment) > addDays(m + '-01', -7))) continue;
        let sd = later(m + '-01', t0);
        if (h && h.until) sd = later(sd, h.until);
        if (hs && hs.until) sd = later(sd, hs.until);
        if (ch && quiet > 0) sd = later(sd, addDays(ymdOf(ch.ts), quiet));
        if (sd > end) continue;
        trackers.push({ key, kind: 'payment', p, phone, bal, bills, credit, due: sd, origin: 'monthly', statement: m, payTr, ageOn, round: 0,
          // not within a week of a planned reminder — unless their pace is faster than that: then it takes the next reminder's place
          eligible: d => { const pp = plannedPay[p.id]; if (d > end) return false; if (!pp) return true; const wk = addDays(pp, 7); return d >= (payTr && payTr.due < wk ? payTr.due : wk); },
          gap: () => '9999-12-31' });
      }
    } else excluded[p.id] = 'nothing overdue yet';
    // ── sales: by group — lighter customers every 15 days; others 30 days after their last purchase (or at their own
    //    usual order time), then every 15; never bought → an introduction once a month. Never while anything is overdue.
    const prof = book ? book.profile(p) : null, lp = prof ? prof.last : lastSale[p.id] || null;
    let salesTr = null;
    if ((lp || (book && cfg.introGapDays > 0)) && !hidden.has(p.id)) {
      let tpl = 'lapsed', first = lp ? addDays(lp, cfg.salesCycleDays ?? 30) : t0, gapDays = cfg.salesGapDays;
      if (!lp) { tpl = 'intro'; gapDays = cfg.introGapDays; }
      else if (prof && prof.lighter) { tpl = 'lighter'; first = addDays(lp, cfg.lighterGapDays ?? 15); gapDays = cfg.lighterGapDays ?? 15; }
      else if (prof && prof.lakdi) { tpl = 'lakdi'; first = addDays(lp, cfg.lighterGapDays ?? 15); gapDays = cfg.lighterGapDays ?? 15; }
      else if (prof && cfg.cycleNudge && prof.cycle && prof.cycle <= (cfg.salesCycleDays ?? 30) && daysBetween(lp, t0) <= 90) { tpl = 'cycle'; first = addDays(lp, Math.max(7, Math.round(prof.cycle * 0.9))); }
      let due = later(first, t0), origin = tpl === 'intro' ? 'intro' : 'sales';
      if (last.sales) due = later(due, addDays(ymdOf(last.sales), gapDays));
      const salesOK = !!sd && ['push', 'light'].includes(sd.salesMode);                      // a big buyer / a small amount: sales may go on while a bill is overdue
      if (last.payment) due = later(due, addDays(ymdOf(last.payment), salesOK ? 5 : 14));                 // don't pile a sales pitch onto a payment chase
      if (lastPay[p.id]) due = later(due, addDays(lastPay[p.id], 3));                          // they just paid: the thank-you goes first
      const fu = openFU.sales[p.id];
      if (fu && fu.followUpDate && fu.followUpDate > t0 && fu.followUpDate >= due) { due = fu.followUpDate; origin = 'followup'; }
      for (const d of schedOn[p.id + ':sales'] || []) if (d >= due && daysBetween(due, d) < cfg.salesGapDays) due = addDays(d, cfg.salesGapDays);
      const hh = applyHolds('sales:' + p.id, 'sales', due, o => { origin = o; });
      // product photos in a day's spare room must still respect: your holds, a recent chat, a follow-up date, a payment talk
      let floor = t0;
      if (last.payment) floor = later(floor, addDays(ymdOf(last.payment), 14));
      if (lastPay[p.id]) floor = later(floor, addDays(lastPay[p.id], 3));
      if (fu && fu.followUpDate && fu.followUpDate > t0) floor = later(floor, fu.followUpDate);
      const hold = holds['sales:' + p.id]; if (hold) floor = later(later(floor, hold.until), hold.on);
      if (ch && quiet > 0) floor = later(floor, addDays(ymdOf(ch.ts), quiet));
      if (hh) trackers.push(salesTr = { key: 'sales:' + p.id, kind: 'sales', p, phone, due: hh.due, rawDue: first, origin, holdNote: hh.note, note: fu ? fu.response : null, floor, eligible: d => salesOK || !overdueOn(d), gap: d => addDays(d, gapDays), salesOK,
        tpl, prof, lp, shown: new Set(), round: (sentCount['sales:' + p.id] || []).filter(d => !lp || d > lp).length });
    }
    // ── new arrivals: to customers who buy that category, within its 14 days (takes the place of their next check-in)
    if (book && prof && salesTr) for (const it of book.newArrivals()) {
      const key = `new:${it.id}:${p.id}`;
      if (!prof.cats.includes(it.cat) || book.bought(prof, it) || newSent.has(key)) continue;
      let nd = t0; for (const k of ['sales', 'payment']) if (last[k]) nd = later(nd, addDays(ymdOf(last[k]), 5));
      if (ch && quiet > 0) nd = later(nd, addDays(ymdOf(ch.ts), quiet));
      if (nd > it.waNewUntil) continue;
      trackers.push({ key, kind: 'sales', p, phone, due: nd, rawDue: nd, origin: 'newArrival', newItem: it, salesTr, prof, lp, tpl: 'newArrival', round: 0,
        eligible: d => d <= it.waNewUntil && !overdueOn(d), gap: () => '9999-12-31' });
    }
  }
  const byParty = new Map(); for (const tr of trackers) if (tr.kind === 'payment') byParty.set(tr.p.id, tr);
  // the tone you chose for a customer (or that your edits showed), and the lines you added to their last reminder
  const toneOf = pid => { const t = (st.partyTone || {})[pid], w = (st.partyWords || {})[pid]; return { ...(t && t.tone && t.tone !== 'normal' ? { tone: t.tone } : {}), ...(w && w.lines && w.lines.length ? { ownLines: w.lines } : {}) }; };

  const candFor = (tr, d, photos = false) => {
    const k = shift(d);
    if (tr.kind === 'payment') {
      const bills = tr.bills.map(b => ({ date: b.date, remaining: b.remaining, daysSince: b.daysSince + k, overdue: Math.max(0, b.daysSince + k - (b.credit || tr.credit)) }));
      const od = bills.filter(b => b.overdue > 0);
      return { kind: 'payment', partyId: tr.p.id, name: tr.p.name, phone: tr.phone, balance: tr.bal, overdueAmount: od.reduce((a, b) => a + b.remaining, 0),
        maxOverdueDays: od.length ? Math.max(...od.map(b => b.overdue)) : 0, bills: bills.slice(0, 14), promiseDue: ['followup', 'promise'].includes(tr.origin) ? tr.due : null, lastNote: tr.note,
        lighter: !!(tr.lighter || tr.lighterCust), day: d, round: tr.statement ? 0 : tr.round || 0, frRound: tr.frRound || 0, stage: tr.round && !tr.statement ? payStage(tr.ageOn(d), cfg) : 'due', planned: true,
        ...(tr.stance && tr.stance !== 'recovery' ? { tone: 'gentle' } : {}), stance: tr.stance || null,
        ...(tr.statement ? { statement: tr.statement } : {}), ...(tr.origin === 'promise' && tr.promised ? { promised: tr.promised } : {}), ...(tr.good ? { goodPayer: true } : {}),
        recent: (paySent[tr.p.id] || []).slice(-3).map(e => e.text), since: tr.round === tr.round0 ? sinceLast(tr.p, tr.phone) : {}, common,
        ...toneOf(tr.p.id) };
    }
    const lp = tr.lp !== undefined ? tr.lp : lastSale[tr.p.id];
    const base = { kind: 'sales', partyId: tr.p.id, name: tr.p.name, phone: tr.phone, daysSince: lp ? daysBetween(lp, d) : null, lastSaleDate: lp, lastItem: tr.prof ? tr.prof.lastItem || '' : lastItem[tr.p.id] || '', lastNote: tr.note, round: tr.round || 0, tpl: tr.tpl || 'lapsed', day: d };
    if (!book || !tr.prof) return base;
    const card = it => { const r = book.rateFor(tr.prof, it); return { itemId: it.id, cat: it.cat, rate: r, rates: book.ratesOf(r), media: it.photos[0] }; };
    if (tr.newItem) return { ...base, tpl: 'newArrival', ...card(tr.newItem) };
    if (photos) {                                              // product photos in a day's spare room
      const seen = (st.salesShown || {})[tr.p.id] || {}, avoid = new Set([...tr.shown, ...Object.keys(seen).filter(id => daysBetween(seen[id], d) < 60)]);
      const next = () => book.recommendFor(tr.prof, avoid, tr.round || 0) || book.readyItems.find(x => !book.bought(tr.prof, x) && !avoid.has(x.id));
      const picked = [];
      while (picked.length < (cfg.albums ? Math.min(3, cfg.maxCards || 3) : 1)) { const x = next(); if (!x) break; avoid.add(x.id); tr.shown.add(x.id); picked.push(card(x)); }
      if (!picked.length) return null;
      const [main, ...more] = picked;
      return { ...base, tpl: 'recommend', photoNudge: true, ...main, ...(more.length ? { more, rates: [...main.rates, ...more.flatMap(m => m.rates)] } : {}) };
    }
    if (tr.prof.regular && !['intro', 'lighter', 'lakdi'].includes(tr.tpl)) {                 // regular buyers: a product they haven't bought
      const seen = (st.salesShown || {})[tr.p.id] || {}, avoid = new Set([...tr.shown, ...Object.keys(seen).filter(id => daysBetween(seen[id], d) < 60)]);
      const it = book.recommendFor(tr.prof, avoid, tr.round || 0);
      if (it) {
        tr.shown.add(it.id);
        const more = [], av = new Set([...avoid, it.id]);
        for (let i = 0; cfg.albums && i < Math.min(2, (cfg.maxCards || 3) - 1); i++) { const x = book.recommendFor(tr.prof, av, tr.round || 0); if (!x) break; av.add(x.id); tr.shown.add(x.id); more.push(card(x)); }
        const main = card(it);
        return { ...base, tpl: 'recommend', ...main, ...(more.length ? { more, rates: [...main.rates, ...more.flatMap(m => m.rates)] } : {}) };
      }
    }
    if (base.daysSince >= 90 && base.tpl !== 'intro') base.winback = true;             // you can switch it to the win-back wording
    return base;
  };
  const schedCand = (s, d) => {
    if (s.f.type === 'payment') { const tr = byParty.get(s.p.id); if (tr) return { ...candFor(tr, d), promiseDue: s.f.followUpDate }; return { kind: 'payment', partyId: s.p.id, name: s.p.name, phone: s.phone, balance: Math.max(0, erp.getCustomerBal(s.p.id)), overdueAmount: 0, maxOverdueDays: 0, bills: [], promiseDue: s.f.followUpDate, lastNote: s.f.response }; }
    return { kind: 'sales', partyId: s.p.id, name: s.p.name, phone: s.phone, daysSince: lastSale[s.p.id] ? daysBetween(lastSale[s.p.id], d) : 0, lastSaleDate: lastSale[s.p.id] || null, lastItem: lastItem[s.p.id] || '', lastNote: s.f.response };
  };

  // Who goes first when there are more people due than the day's limit (each list on its own; the day mixes them).
  // Payment — to get the most money in soonest:
  //   a promise / follow-up date first; then overdue amount (square root, so small balances still get their turn)
  //   × freshness (bills under 45 days are the easiest to collect; 90+ days ones already get a reminder every 2 days)
  //   × first reminder × does the customer answer (no reply to several reminders → lower; replied lately or a good payer → higher)
  //   × days waiting (nobody waits for ever).
  // Sales — most likely to order first: lighter customers, then their usual order time / new arrival / a regular buyer's
  //   suggestion, then lapsed (under 90 days before 90+), introductions last; × how much they bought in the last year
  //   × days waiting.
  const score = (tr, d) => {
    const waited = Math.max(0, daysBetween(tr.due, d));
    if (tr.kind === 'payment') {
      if (tr.origin === 'promise' || tr.origin === 'followup') return 1e9 + waited;
      const c = candFor(tr, d), age = tr.ageOn(d), un = st.unanswered?.[tr.phone] || 0, li = lastIn[tr.phone];
      return Math.sqrt(Math.max(c.overdueAmount, c.balance * 0.3, 1))
        * (age < 45 ? 1.3 : age < 60 ? 1.15 : age < 90 ? 1 : 0.7) * (tr.statement ? 0.8 : !tr.round ? 1.3 : 1)
        * (tr.lighter && !tr.statement ? 1.8 : 1) * (1 / (1 + 0.25 * un)) * (li && nowTs - li < 60 * DAY ? 1.2 : 1) * (tr.good ? 1.2 : 1) * (brokenPromises[tr.p.id] >= 2 ? 0.8 : 1)
        * (1 + 0.2 * waited);
    }
    const pr = tr.prof, since = tr.lp ? daysBetween(tr.lp, d) : null;
    const w = tr.origin === 'followup' ? 6 : tr.tpl === 'lighter' || tr.tpl === 'lakdi' ? 9 : pr && pr.hot ? 7 : tr.newItem || tr.tpl === 'cycle' || (pr && pr.regular) ? 4 : tr.tpl === 'intro' ? 1 : since != null && since >= 90 ? 2 : 3;
    return w * (1 + Math.log10(1 + ((pr && pr.value365) || 0) / 10000)) * (1 + 0.1 * waited);
  };

  // what already went out today
  const sentToday = st.log.filter(e => e.dir === 'out' && e.mode === cfg.mode && !e.test && e.status !== 'failed' && (e.kind === 'payment' || e.kind === 'sales') && ymdOf(e.ts) === t0);
  const sentKeys = new Set(sentToday.map(e => e.key || e.kind + ':' + e.partyId));
  let seq = st.outreachSeq || 0;
  const out = [], placed = {};
  for (const D of days) {
    const ov = overrides[D] || {}, skips = ov.skips || {}, blocked = ov.blocked || {};
    const day = { day: D, off: !sendingDay(D), closed: !isOpen(D), limit: sendingDay(D) ? limitOn(cfg, st, D, firstYmd) : 0, items: [], skipped: [] };
    if (D === t0) for (const e of sentToday) day.items.push({ key: e.key || e.kind + ':' + e.partyId, kind: e.kind, partyId: e.partyId, name: e.name || (parties.get(e.partyId) || {}).name, status: 'sent', sentAt: e.ts, text: e.text, origin: e.origin || null });
    let slots = isOpen(D) ? day.limit - (D === t0 ? sentToday.length : 0) : 0;
    const take = (item, tr) => {
      if (skips[item.key] || blocked[item.key]) {
        day.skipped.push({ ...item, status: skips[item.key] ? 'skipped' : 'dropped', reason: skips[item.key] ? 'Skipped by you' : blocked[item.key] });
        if (tr && skips[item.key]) tr.due = tr.gap(D);          // skipping = this round is done; next one after the usual gap
        return false;
      }
      day.items.push(item); placed[item.key] ||= D; slots--; contacted[item.partyId] = D;
      if (tr) { if (tr.kind === 'payment' && !tr.statement && tr.round && tr.ageOn(D) >= cfg.payFrequentFromDays) tr.frRound = (tr.frRound || 0) + 1; tr.due = tr.gap(D); tr.round = (tr.round || 0) + 1; }   // assume no payment / sale meanwhile: the next round after the usual gap
      if (tr && tr.kind === 'payment') plannedPay[tr.p.id] = D;
      if (tr && tr.newItem && tr.salesTr) tr.salesTr.due = later(tr.salesTr.due, tr.salesTr.gap(D));   // the new-arrival message was their check-in
      if (tr && tr.statement && tr.payTr) {                         // the statement was this round's reminder (or, not yet due: the first one waits a week)
        if (tr.payTr.eligible(D)) { tr.payTr.due = later(tr.payTr.due, tr.payTr.gap(D)); if (tr.payTr.origin !== 'promise') tr.payTr.origin = 'repeat'; }
        else tr.payTr.due = later(tr.payTr.due, addDays(D, 7));
      }
      return true;
    };
    // 1. follow-ups you scheduled for this day
    for (const s of scheduled.filter(x => x.on === D)) {
      const key = 'sched:' + s.f.id;
      if (sentKeys.has(key)) continue;
      if (slots <= 0 && isOpen(D)) { const nx = nextOpen(addDays(D, 1)); s.on = nx; s.movedFrom ||= D; continue; }   // day full → next working day
      take({ key, kind: s.f.type, partyId: s.p.id, name: s.p.name, phone: s.phone, origin: 'scheduled', scheduledId: s.f.id, customText: (s.f.waText || '').trim() || null, movedFrom: s.movedFrom, cand: schedCand(s, D) }, null);
    }
    // 2. rule-based, by priority (score below), payment and sales mixed by `salesSharePct`
    let due = trackers.filter(tr => tr.due <= D && !sentKeys.has(tr.key) && tr.eligible(D) && !day.items.some(i => i.partyId === tr.p.id));
    const stmtFor = new Set(due.filter(tr => tr.statement).map(tr => tr.p.id));
    due = due.filter(tr => tr.statement || tr.kind !== 'payment' || !stmtFor.has(tr.p.id) || tr.origin === 'promise');
    for (const tr of due) if (tr.statement && due.some(x => x !== tr && x.p.id === tr.p.id && x.origin === 'promise')) tr.skipToday = D;
    due = due.filter(tr => tr.skipToday !== D);
    const newFor = new Set(due.filter(tr => tr.newItem).map(tr => tr.p.id));
    due = due.filter(tr => tr.newItem || tr.kind !== 'sales' || !newFor.has(tr.p.id));
    const byScore = list => list.map(tr => [score(tr, D), tr]).sort((a, b) => b[0] - a[0] || a[1].p.name.localeCompare(b[1].p.name)).map(x => x[1]);
    const pays = byScore(due.filter(x => x.kind === 'payment')), sales = byScore(due.filter(x => x.kind === 'sales'));
    // the day's mix: `salesSharePct` of the messages are sales (P P S P S at 40%); a slot one side can't use goes to the other
    const share = cfg.salesSharePct != null ? cfg.salesSharePct / 100 : cfg.salesEvery > 0 ? 1 / cfg.salesEvery : 0;
    let nTaken = day.items.filter(i => i.kind === 'payment' || i.kind === 'sales').length, nSales = day.items.filter(i => i.kind === 'sales').length;
    while (slots > 0 && (pays.length || sales.length)) {
      const salesTurn = share > 0 && nSales + 1 <= share * (nTaken + 1) + 1e-9;
      const list = (salesTurn && sales.length) || !pays.length ? sales : pays;
      const tr = list.shift();
      if (day.items.some(i => i.partyId === tr.p.id)) continue;
      const item = { key: tr.key, kind: tr.kind, partyId: tr.p.id, name: tr.p.name, phone: tr.phone, origin: tr.origin, due: tr.due, movedFrom: tr.due < D ? tr.due : null, holdNote: tr.holdNote || null, cand: candFor(tr, D) };
      tr.holdNote = null;
      if (take(item, tr)) { seq++; nTaken++; if (tr.kind === 'sales') nSales++; if (tr.origin !== 'sales' && tr.origin !== 'intro' && !tr.statement && !tr.newItem) tr.origin = tr.kind === 'payment' ? 'repeat' : 'sales'; }
    }
    // 3. spare room in the day: product photos to good and regular customers, never within `photoGapDays` of any message
    if (book && cfg.photoFill > 0 && slots > 0) {
      let left = Math.min(slots, cfg.photoFill);
      const wanted = trackers.filter(tr => tr.kind === 'sales' && !tr.newItem && tr.prof && tr.prof.good && !tr.prof.lighter && tr.floor <= D && !sentKeys.has(tr.key) && tr.eligible(D)
        && (!contacted[tr.p.id] || daysBetween(contacted[tr.p.id], D) >= cfg.photoGapDays) && !day.items.some(i => i.partyId === tr.p.id));
      const worth = tr => (1 + Math.log10(1 + tr.prof.value365 / 10000)) * (1 + 0.05 * Math.min(60, contacted[tr.p.id] ? daysBetween(contacted[tr.p.id], D) : 60));
      for (const tr of wanted.sort((a, b) => worth(b) - worth(a) || a.p.name.localeCompare(b.p.name))) {
        if (left <= 0 || slots <= 0) break;
        const cand = candFor(tr, D, true); if (!cand) continue;
        if (take({ key: tr.key, kind: 'sales', partyId: tr.p.id, name: tr.p.name, phone: tr.phone, origin: 'photos', due: D, movedFrom: null, holdNote: null, cand }, tr)) { left--; tr.origin = 'sales'; }
      }
    }
    out.push(day);
  }
  const seenHeld = new Set(), heldList = held.filter(h => { const k = h.partyId + '|' + (h.resume ? h.key : h.reason); if (seenHeld.has(k)) return false; seenHeld.add(k); return true; });
  const next = {};                                            // partyId → { payment, sales }: the next day a message is planned
  for (const D of out) for (const i of D.items) if (i.status !== 'sent' && (i.kind === 'payment' || i.kind === 'sales')) { const n = (next[i.partyId] ||= {}); n[i.kind] ||= D.day; }
  for (const tr of trackers) { if (tr.statement || tr.newItem) continue; const n = (next[tr.p.id] ||= {}); if (!n[tr.kind] && tr.due) n[tr.kind] = tr.due; }
  return { t0, days: out, excluded, placed, held: heldList, brokenPromises, next };
}

const ORIGIN = { overdue: 'First reminder (bill just became due)', repeat: 'Reminder', afterPayment: '15 days after their last payment', followup: 'Follow-up date you set', promise: 'The day the customer promised to pay', monthly: 'Monthly statement', intro: 'Introduction (never bought from us)', newArrival: 'New arrival in a category they buy', sales: 'Sales check-in', scheduled: 'Scheduled WhatsApp', moved: 'Moved here by you' };

export const FIRM_WORDS = /\b(turant|fauran|aaj hi|immediately|urgent|jaldi se jaldi|last reminder|last time|last baar|aakhri|akhri|antim|legal|court|notice|maal band|maal rok\w*|supply band|supply rok\w*|band kar\w*|warna|otherwise|strict|serious|bahut ho gaya|kitni baar|kai baar|no more)\b/i;

const ordinal = n => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');

// The calendar the agent works from: projection + your decisions + message text.
export function createCalendar({ cfg, st, save, event, brain, now, getErp, getBook = () => null }) {
  st.cal ||= { days: {} };
  let view = null;
  const ovOf = d => (st.cal.days[d] ||= {});
  const preview = cand => { try { return brain.templateOutreach(cand); } catch { return ''; } };

  // Your edit of a payment reminder teaches the agent about this customer: lines you added are carried into their next
  // reminders (figures kept up to date), and firm words ("turant", "aakhri baar", "maal rokna padega"…) set a firm tone.
  function learnFromEdit(it, text) {
    const c = it.cand, auto = preview({ ...c, ownLines: null });
    const norm = l => l.replace(/\s+/g, ' ').trim().toLowerCase();
    const autoSet = new Set(auto.split('\n').map(norm));
    const money = [[inr(c.balance), '{amount}'], [inr(c.overdueAmount), '{overdue}']].filter(([a]) => a !== '₹0');
    const lines = [];
    for (const raw of text.split('\n')) {
      const l = raw.trim(), n = norm(l);
      if (!l || !/[\p{L}\p{N}]/u.test(l) || autoSet.has(n) || /^[•*-]\s/.test(l) || /^—\s*pratik/i.test(l) || /^(namaste|namaskar|bhaiya namaste|ram ram|jai shree ram)\b[^a-z]*(bhaiya|ji|sir)?[^a-z]*$/i.test(l)) continue;
      let x = l; for (const [a, b] of money) x = x.split(a).join(b);
      x = unfixAge(x);
      if (/₹\s*\d/.test(x) || /\b\d{1,2}\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\b\d{1,2}[\/.-]\d{1,2}\b|\b(aaj|kal|parso|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(x)) continue;   // other amounts / dates go stale
      if (!checkDraft(x.replace(/\{\w+\}/g, ''), { balance: 0, overdueAmount: 0, bills: [] }).ok) continue;   // a word the agent never sends on its own
      lines.push(x.slice(0, 200));
    }
    (st.partyWords ||= {})[c.partyId] = { lines: lines.slice(0, 3), at: now() };
    const t = (st.partyTone ||= {})[c.partyId];
    if (FIRM_WORDS.test(text) && !(t && t.by === 'you')) st.partyTone[c.partyId] = { tone: 'firm', by: 'edit', at: now() };
  }

  function rebuild() {
    const erp = getErp(); if (!erp) return view;
    const t0 = ist(now()).ymd;
    for (const d of Object.keys(st.cal.days)) if (d < addDays(t0, -3)) delete st.cal.days[d];
    for (const [k, h] of Object.entries(st.holds || {})) if ((h.until || h.on) && (h.until || h.on) < addDays(t0, -30)) delete st.holds[k];
    const p = project({ erp, cfg, st, nowTs: now(), overrides: st.cal.days, book: getBook() });
    for (const day of p.days) {
      const ov = st.cal.days[day.day] || {}, snap = ov.snap || {}, edits = ov.edits || {}, okKeys = new Set(ov.okKeys || []);
      day.approvedAt = ov.approvedAt || null;
      for (const it of day.items) {
        if (it.status === 'sent') continue;
        it.amountSig = amountSigOf(it.cand);
        it.info = it.kind === 'payment' ? { balance: it.cand.balance, overdueAmount: it.cand.overdueAmount, maxOverdueDays: it.cand.maxOverdueDays, promiseDue: it.cand.promiseDue || null }
          : { daysSince: it.cand.daysSince, lastItem: it.cand.lastItem || '' };
        const e = edits[it.key];
        if (e) { it.text = e.text; it.edited = true; it.status = e.amountSig !== it.amountSig ? 'review' : 'queued'; if (it.status === 'review') it.note = 'Figures changed since you edited this message — check it'; }
        else if (it.customText) { it.text = it.customText; it.edited = true; it.status = 'queued'; }
        else { it.text = preview(it.cand) || ''; it.status = 'queued'; }
        const s = snap[it.key];
        if (s && s.amountSig !== it.amountSig && it.kind === 'payment' && !it.note) {
          it.tag = 'updated'; it.note = it.cand.balance < s.balance ? `Payment received — balance ${inr(s.balance)} → ${inr(it.cand.balance)}` : `Balance changed ${inr(s.balance)} → ${inr(it.cand.balance)}`;
        }
        if (okKeys.has(it.key)) {
          it.ok = true;
          const sg = textSigOf(it.text);
          if (s && s.textSig === undefined) s.textSig = sg;                           // approved before this rule existed: what shows now counts as approved
          else if (s && s.textSig !== sg && s.amountSig === it.amountSig && !e && !it.customText) { it.ok = false; it.tag = 'reworded'; it.note ||= 'The wording changed since you approved it — read it and approve again'; }
        }
        else if (day.approvedAt) { it.tag ||= 'new'; it.ok = !!cfg.autoApproveNext; }
        else it.ok = false;
        it.originLabel = it.origin === 'repeat' && it.kind === 'payment' ? STAGE_LABEL[it.cand.stage] || ORIGIN.repeat : ORIGIN[it.origin] || '';
        if (it.origin === 'overdue') { const age = Math.max(0, ...it.cand.bills.filter(b => b.date >= '2000').map(b => b.daysSince)); it.originLabel = age ? `First reminder (oldest bill ${age} days)` : 'First reminder (old balance)'; }
        if (it.cand.round) it.originLabel += ` · ${ordinal(it.cand.round + 1)} message`;
        if (it.cand.goodPayer && it.origin !== 'monthly') it.originLabel += ' · good payer: gentler pace';
        if (p.brokenPromises[it.partyId] && it.kind === 'payment') it.originLabel += ` · broke ${p.brokenPromises[it.partyId]} promise${p.brokenPromises[it.partyId] > 1 ? 's' : ''}`;
        if (it.holdNote) it.note ||= it.holdNote;
        if (it.origin === 'photos') it.originLabel = 'Good customer · product photos, as the day has room';
        else if (it.kind === 'sales' && it.origin !== 'scheduled') {
          const t = it.cand.tpl, ds = it.cand.daysSince;
          it.originLabel = t === 'intro' ? ORIGIN.intro : t === 'newArrival' ? ORIGIN.newArrival : t === 'lighter' ? `Lighter customer · last order ${ds} days ago` : t === 'lakdi' ? `Lakdi chulha customer · last order ${ds} days ago`
            : t === 'recommend' ? `Regular buyer · suggesting a product they haven't bought` : t === 'cycle' ? `Their usual order time · last order ${ds} days ago` : `No purchase for ${ds} days`;
          if (it.origin === 'moved') it.originLabel += ' · moved here by you'; else if (it.origin === 'followup') it.originLabel = ORIGIN.followup;
          if (it.cand.round) it.originLabel += ` · ${ordinal(it.cand.round + 1)} message`;
          if (it.cand.winback && !it.edited) it.alts = { winback: preview({ ...it.cand, tpl: 'winback' }) };
        }
        const cv = st.convos[it.phone] || []; it.chat = cv.slice(-3).map(c => ({ who: c.who, text: String(c.text || '').slice(0, 160), at: c.ts ? new Date(c.ts).toISOString() : null }));
      }
      // approved earlier but no longer on this day: say why
      for (const key of Object.keys(snap)) {
        if (day.items.some(i => i.key === key) || day.skipped.some(i => i.key === key)) continue;
        const pid = key.split(':')[1], where = p.placed[key];
        day.skipped.push({ key, kind: key.split(':')[0], partyId: pid, name: snap[key].name, status: 'dropped', reason: where ? 'moved to ' + fmtDate(where) : (p.excluded[pid] || 'no longer due') });
      }
    }
    view = p; return view;
  }

  function applyAction(a) {
    if (!a.day || a.day < ist(now()).ymd) return false;
    const ov = ovOf(a.day), v = view || rebuild(), day = v && v.days.find(d => d.day === a.day);
    if (!day) return false;
    const it = day.items.find(i => i.key === a.key) || day.skipped.find(i => i.key === a.key);
    const log = (status, note) => event({ ts: now(), type: 'plan', status, name: it ? it.name : null, partyId: it ? it.partyId : null, note });
    switch (a.op) {
      case 'approve': {
        ov.approvedAt = now(); const live = day.items.filter(i => i.status !== 'sent');
        ov.okKeys = [...new Set([...(ov.okKeys || []), ...live.filter(i => i.status === 'queued').map(i => i.key)])];
        ov.snap = { ...(ov.snap || {}) }; for (const i of live) ov.snap[i.key] = { amountSig: i.amountSig, balance: i.cand?.balance || 0, name: i.name, textSig: textSigOf(i.text) };
        log('approved', `${fmtDate(a.day)} approved: ${live.length} message${live.length === 1 ? '' : 's'}`); break;
      }
      case 'unapprove': ov.approvedAt = null; ov.okKeys = []; log('unapproved', `${fmtDate(a.day)}: approval withdrawn`); break;
      case 'approveItem': if (!it || it.status !== 'queued') return false; ov.okKeys = [...new Set([...(ov.okKeys || []), it.key])]; (ov.snap ||= {})[it.key] = { amountSig: it.amountSig, balance: it.cand?.balance || 0, name: it.name, textSig: textSigOf(it.text) }; break;
      case 'skip': {
        if (!it || !['queued', 'review'].includes(it.status)) return false;
        // what to do instead: '' = just skip this day; '7' / '14' / '21' / '28' = move it that many days; 'date:YYYY-MM-DD'; 'stop'
        const opt = String(a.text || '').trim(), holds = (st.holds ||= {});
        if (opt === 'stop') { holds[it.key] = { stop: true, at: now() }; log('skipped', `${it.kind === 'payment' ? 'Payment reminders' : it.kind === 'sales' ? 'Sales check-ins' : 'Scheduled WhatsApp'} stopped by you`); break; }
        let until = null;
        if (/^\d{1,3}$/.test(opt) && +opt > 0) until = addDays(a.day, +opt);
        else if (/^date:\d{4}-\d{2}-\d{2}$/.test(opt)) until = opt.slice(5);
        if (opt && (!until || until <= a.day)) return false;
        if (until) { holds[it.key] = { until, at: now() }; log('skipped', 'Moved by you to ' + fmtDate(until)); break; }
        (ov.skips ||= {})[it.key] = true; log('skipped', 'Skipped by you on ' + fmtDate(a.day)); break;
      }
      case 'move': {                                                // reschedule this message to an exact day (earlier or later); your edit moves with it
        if (!it || !['queued', 'review', 'skipped'].includes(it.status)) return false;
        const to = String(a.text || '').replace(/^date:/, '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || to < ist(now()).ymd || to === a.day) return false;
        (st.holds ||= {})[it.key] = { on: to, at: now(), why: 'Rescheduled by you' };
        if (ov.skips) delete ov.skips[it.key];
        if (ov.edits && ov.edits[it.key]) { const tov = ovOf(to); (tov.edits ||= {})[it.key] = ov.edits[it.key]; delete ov.edits[it.key]; }
        log('moved', 'Rescheduled by you to ' + fmtDate(to)); break;
      }
      case 'unskip': if (!ov.skips || !ov.skips[a.key]) return false; delete ov.skips[a.key]; log('restored', 'Skip undone'); break;
      case 'edit': {
        const text = String(a.text || '').trim();
        if (!it || !['queued', 'review'].includes(it.status) || !text || text.length > 1000) return false;
        (ov.edits ||= {})[it.key] = { text, amountSig: it.amountSig }; log('edited', 'Message edited by you');
        if (it.kind === 'payment' && it.cand) learnFromEdit(it, text);
        break;
      }
      case 'keep': if (!it || it.status !== 'review' || !ov.edits?.[it.key]) return false; ov.edits[it.key].amountSig = it.amountSig; break;
      case 'reset': if (!ov.edits || !ov.edits[a.key]) return false; delete ov.edits[a.key]; break;
      default: return false;
    }
    save(); rebuild(); return true;
  }

  function block(day, key, reason, name) { (ovOf(day).blocked ||= {})[key] = reason; event({ ts: now(), type: 'plan', status: 'dropped', name, note: reason }); save(); }
  const todayView = () => { const v = view || rebuild(); return v && v.days.find(d => d.day === ist(now()).ymd); };
  const nextItem = () => { const d = todayView(); return d && d.approvedAt ? d.items.find(i => i.status === 'queued' && i.ok) || null : null; };

  const publicView = () => {
    const v = view; if (!v) return null;
    const pub = i => ({ key: i.key, kind: i.kind, partyId: i.partyId, name: i.name, text: i.text, edited: !!i.edited, ok: !!i.ok, status: i.status, reason: i.reason || null, chat: i.chat && i.chat.length ? i.chat : null,
      tag: i.tag || null, note: i.note || null, info: i.info || null, media: i.cand?.media || null, mediaMore: i.cand?.more ? i.cand.more.map(m => m.media) : null, alts: i.alts || null, tpl: i.cand?.tpl || null, origin: i.origin || null, originLabel: i.originLabel || null, movedFrom: i.movedFrom || null,
      sentAt: i.sentAt ? new Date(i.sentAt).toISOString() : null,
      ...(i.kind === 'payment' && i.partyId ? { tone: ((st.partyTone || {})[i.partyId] || {}).tone || 'normal', toneBy: ((st.partyTone || {})[i.partyId] || {}).by || null, ownLines: ((st.partyTone || {})[i.partyId] || {}).tone === 'standard' ? null : ((st.partyWords || {})[i.partyId] || {}).lines || null } : {}) });
    return { v: 2, today: v.t0, mode: cfg.mode, days: v.days.map(d => ({ day: d.day, off: d.off, closed: d.closed, limit: d.limit, approvedAt: d.approvedAt ? new Date(d.approvedAt).toISOString() : null, items: d.items.map(pub), skipped: d.skipped.map(pub) })),
      held: (v.held || []).map(h => ({ key: h.key, kind: h.kind, partyId: h.partyId, name: h.name, reason: h.reason, until: h.until || null, resume: !!h.resume })) };
  };
  const summary = () => { const d = todayView(); if (!d) return null; const n = s => d.items.filter(i => i.status === s).length; return { day: d.day, approved: !!d.approvedAt, queued: n('queued'), review: n('review'), sent: n('sent'), skipped: d.skipped.length }; };
  const resetApprovals = () => { for (const ov of Object.values(st.cal.days)) { ov.approvedAt = null; ov.okKeys = []; } };

  return { rebuild, applyAction, block, nextItem, todayView, publicView, summary, resetApprovals, get view() { return view; } };
}
