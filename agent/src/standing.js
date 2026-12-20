// Customer standing — what the recovery side and the sales side both read before they decide anything about a customer.
//   value    key / regular / small      — what they bought from us in the last 12 months
//   habit    prompt / slow / chronic    — how late they pay (past bills, oldest paid first, plus bills still open)
//   exposure — balance, the age that sets the pace (a small leftover does not count), how many bills are late
//   stance   what that means: cooperative · standard · light-sales · recovery  (+ "call": better for you to phone)
// Pure: no WhatsApp, no sending. Phase 1 only *shows* what it would change (see standingView); nothing is applied yet.
import { daysBetween } from './time.js';
import { partyPhones } from './phone.js';

const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

export const STANDING_DEFAULTS = { keyYearly: 70000, regularYearly: 26000, slowLate: 7, chronicLate: 30, manyDelayed: 3, smallOverdue: 5000 };

// reminder gap (days) a stance would use for a bill of this pace-age — and the one used today (cfg stages)
export function gapFor(stance, age, cfg) {
  if (stance === 'cooperative') return age >= 120 ? 7 : age >= 60 ? 10 : 15;
  if (stance === 'recovery') return age >= cfg.payFrequentFromDays ? 2 : age >= 30 ? 4 : 7;
  if (stance === 'light-sales') return age >= 60 ? 7 : 15;
  return currentGap(age, cfg);
}
export const currentGap = (age, cfg) => age >= cfg.payFrequentFromDays ? cfg.payFrequentGapDays : age >= cfg.payWeeklyFromDays ? cfg.payWeeklyGapDays : cfg.paymentGapDays;

export function createStanding({ erp, cfg, st = {}, todayYmd, thresholds = {} }) {
  const T = { ...STANDING_DEFAULTS, ...thresholds }, S = erp.state, year = addDays(todayYmd, -365);
  const salesBy = {}, paysBy = {};
  for (const s of S.sales || []) if (s.partyId && s.type !== 'return' && s.total > 0) (salesBy[s.partyId] ||= []).push(s);
  for (const p of S.payments || []) if (p.partyId && p.amount > 0 && p.account !== 'writeoff') (paysBy[p.partyId] ||= []).push(p);
  const lastIn = {}; for (const e of st.log || []) if (e.dir === 'in' && !e.test && e.phone && e.ts > (lastIn[e.phone] || 0)) lastIn[e.phone] = e.ts;
  const nowTs = Date.parse(todayYmd + 'T12:00:00Z');
  const paceBills = (bills, bal) => { const small = b => b.remaining < (cfg.smallLeftover || 0) && b.remaining < 0.1 * bal; const big = bills.filter(b => !small(b)); return big.length ? big : bills; };

  // average days late, weighted by amount: bills paid (oldest first, last 12 months) and bills still open
  function lateness(p, bills) {
    const credit = p.credit || 30, q = (salesBy[p.id] || []).slice().sort((a, b) => a.date.localeCompare(b.date)).map(x => ({ d: x.date, rem: x.total }));
    let w = 0, n = 0;
    for (const py of (paysBy[p.id] || []).slice().sort((a, b) => a.date.localeCompare(b.date))) {
      let a = py.amount;
      for (const b of q) { if (a <= 0) break; if (b.rem <= 0) continue; const u = Math.min(a, b.rem); b.rem -= u; a -= u;
        if (py.date >= year) { w += Math.max(0, daysBetween(b.d, py.date) - credit) * u; n += u; } }
    }
    for (const b of bills) if (b.date >= '2000') { w += Math.max(0, b.daysSince - credit) * b.remaining; n += b.remaining; }
    return n > 0 ? Math.round(w / n) : null;
  }

  function of(p) {
    const bal = Math.max(0, erp.getCustomerBal(p.id)), credit = p.credit || 30;
    const sales = salesBy[p.id] || [], y1 = sales.filter(s => s.date >= year).reduce((a, s) => a + s.total, 0);
    const bills = erp.getPartyBills(p).filter(b => b.remaining > 0.5);
    const real = bills.filter(b => b.date >= '2000'), pace = bills.length ? paceBills(bills, bal) : [];
    const paceAge = pace.length ? Math.max(...pace.map(b => b.daysSince)) : 0, oldest = real.length ? Math.max(...real.map(b => b.daysSince)) : 0;
    const nDelayed = real.filter(b => b.daysSince > (b.credit || credit)).length, overdueAmt = real.filter(b => b.daysSince > (b.credit || credit)).reduce((a, b) => a + b.remaining, 0);
    const avgLate = lateness(p, real);
    const value = y1 >= T.keyYearly ? 'key' : y1 >= T.regularYearly ? 'regular' : 'small';
    const habit = avgLate == null ? 'unknown' : avgLate > T.chronicLate || (paceAge >= 90 && avgLate > T.slowLate * 2) ? 'chronic' : avgLate > T.slowLate ? 'slow' : 'prompt';
    const unanswered = Math.max(0, ...partyPhones(p).map(ph => (st.unanswered || {})[ph] || 0));
    const promises = (st.promiseLog || []).filter(x => x.partyId === p.id), broken = promises.filter(x => !x.kept).length, kept = promises.length - broken;
    const smallDue = bal <= T.smallOverdue || (y1 > 0 && bal < 0.1 * y1);
    let stance = 'standard', why = [];
    if (bal < (cfg.minBalance || 0)) { stance = 'none'; why.push('nothing meaningful due'); }
    else if (value === 'key') {
      if (habit === 'chronic' && paceAge >= 90) { stance = 'recovery'; why.push('big customer but pays very late and the bill is 90+ days'); }
      else { stance = 'cooperative'; why.push(`big buyer (${Math.round(y1 / 1000)}k a year)${habit === 'prompt' ? ', pays promptly' : habit === 'slow' ? ', pays a little late' : ''}: patient, polite, keep selling`); }
    } else if (value === 'regular') {
      if (nDelayed >= T.manyDelayed && paceAge >= 60) { stance = 'recovery'; why.push(`${nDelayed} bills late, the oldest ${paceAge} days`); }
      else why.push('regular customer: the normal pace');
    } else {
      if (smallDue && !(habit === 'chronic' && paceAge >= 90)) { stance = 'light-sales'; why.push(`small amount (${Math.round(bal / 1000)}k): gentle reminder, a little sales to keep them buying`); }
      else if (habit === 'chronic' || paceAge >= 45 || nDelayed >= T.manyDelayed) { stance = 'recovery'; why.push(`small customer who pays late (${avgLate == null ? '?' : avgLate} days on average): money first, no sales`); }
      else why.push('small customer: the normal pace');
    }
    if (stance !== 'none' && nDelayed >= T.manyDelayed && stance !== 'recovery' && value !== 'key') why.push(`${nDelayed} bills are late`);
    const noReply = unanswered >= (cfg.maxUnansweredPayment || 6);
    const call = stance !== 'none' && (noReply || (value === 'key' && paceAge >= 60 && bal >= 20000) || (stance === 'recovery' && broken >= 2));
    if (noReply) why.push(`no reply to ${unanswered} reminders`); if (broken >= 2) why.push(`${broken} broken payment promises`);
    const tone = stance === 'cooperative' || stance === 'light-sales' ? 'cooperative' : stance === 'recovery' ? (paceAge >= 60 ? 'firm' : 'normal') : 'normal';
    const replied = partyPhones(p).some(ph => lastIn[ph] && nowTs - lastIn[ph] < 30 * 86400000 + 43200000);
    let salesMode = stance === 'cooperative' ? 'push' : stance === 'light-sales' ? 'light' : stance === 'recovery' ? 'none' : stance === 'none' ? 'normal' : (bal > 0.5 ? 'none' : 'normal');
    if (stance === 'recovery' && salesMode === 'none' && replied && !noReply && broken === 0 && paceAge < 90) { salesMode = 'light'; why.push('replies to us, so a little sales stays'); }
    else if (stance === 'recovery' && replied && (broken > 0 || paceAge >= 90)) why.push(broken > 0 ? 'replied but broke a payment promise: no sales until it is paid' : 'owes for 90+ days: no sales until it is paid');
    return { partyId: p.id, name: p.name, city: p.city || '', value, y1: Math.round(y1), habit, avgLate, bal: Math.round(bal), paceAge, oldest, nDelayed, overdue: Math.round(overdueAmt), unanswered, broken, kept, replied,
      stance, call, tone, salesMode, gapNow: stance === 'none' ? null : currentGap(paceAge, cfg), gapNew: stance === 'none' ? null : gapFor(stance, paceAge, cfg), reason: why.join(' · ') };
  }
  return { of };
}

export const STANCE_LABEL = { cooperative: 'Cooperative — patient, keep selling', standard: 'Standard pace', 'light-sales': 'Gentle reminder + light sales', recovery: 'Recovery first — no sales', none: 'Nothing due' };
