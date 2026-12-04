// Works out WHO should be contacted, from the ERP's own numbers (same functions the screens use).
import { normPhone } from './phone.js';
import { ist, daysBetween } from './time.js';

export const inr = v => '₹' + Math.round(v).toLocaleString('en-IN');
const fmtDate = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export { fmtDate };

export function buildCandidates(erp, cfg, now, extra = {}) {
  const s = erp.state, todayIst = ist(now).ymd;
  const payment = [], sales = [];
  const openFU = {};                                   // partyId → most recent OPEN payment follow-up
  for (const f of s.followups || []) {
    if (f.type !== 'payment' || f.status !== 'open') continue;
    if (!openFU[f.partyId] || f.date > openFU[f.partyId].date) openFU[f.partyId] = f;
  }
  const owing = new Set(), excluded = {};              // excluded: partyId → why they are NOT on the payment list

  for (const p of s.parties) {
    if (p.type === 'supplier' || p.type === 'transporter') continue;
    const bal = erp.getCustomerBal(p.id);
    if (bal < cfg.minBalance) { excluded[p.id] = bal > 0.5 ? `balance ${inr(bal)} is below the ${inr(cfg.minBalance)} minimum` : (s.sales || []).some(x => x.partyId === p.id) ? 'paid in full' : 'no bills yet'; continue; }
    const bills = erp.getPartyBills(p).filter(b => b.remaining > 0.5);
    const overdue = bills.filter(b => b.overdue > 0);
    if (!overdue.length) { excluded[p.id] = 'nothing overdue now'; continue; }      // nothing past its credit period yet
    owing.add(p.id);
    const fu = openFU[p.id];
    if (fu && fu.followUpDate && fu.followUpDate > todayIst) { excluded[p.id] = 'follow-up set for ' + fmtDate(fu.followUpDate); continue; }     // customer promised a later date — leave them alone until then
    if ((extra.promises || {})[p.id] && extra.promises[p.id] > todayIst) { excluded[p.id] = 'customer promised ' + fmtDate(extra.promises[p.id]); continue; }   // promise the agent itself recorded
    const phone = normPhone(p.phone);
    const overdueAmount = overdue.reduce((a, b) => a + b.remaining, 0);
    payment.push({
      kind: 'payment', partyId: p.id, name: p.name, phone, balance: bal, overdueAmount, test: !!p.test,
      maxOverdueDays: Math.max(...overdue.map(b => b.overdue)),
      bills: bills.slice(0, 14).map(b => ({ date: b.date, remaining: b.remaining, daysSince: b.daysSince, overdue: b.overdue })),
      promiseDue: fu && fu.followUpDate && fu.followUpDate <= todayIst ? fu.followUpDate : null,
      lastNote: fu ? fu.response : null,
    });
  }
  // most urgent first: promise date reached, then biggest overdue amount
  payment.sort((a, b) => (!!b.promiseDue - !!a.promiseDue) || b.overdueAmount - a.overdueAmount);

  for (const c of erp.getSalesFollowupCandidates()) {
    if (owing.has(c.partyId)) continue;                // never pitch a sale to someone overdue on payment
    const last = [...s.sales].filter(x => x.partyId === c.partyId && x.type !== 'return').sort((a, b) => b.date.localeCompare(a.date))[0];
    const item = last && (last.items || [])[0];
    sales.push({
      kind: 'sales', partyId: c.partyId, name: c.partyName, phone: normPhone(c.phone), daysSince: c.daysSince, test: !!(s.parties.find(x => x.id === c.partyId) || {}).test,
      lastSaleDate: c.lastSaleDate, lastItem: item ? (item.customerName || item.itemName) : '', lastNote: c.lastNote || null,
      dueFollowUp: c.dueFollowUp,
    });
  }
  return { payment, sales, owingCount: owing.size, owing, excluded };
}

// Next customer to contact. Payment reminders come first, but every `salesEvery`-th new conversation is a sales
// check-in (if one is eligible) so sales don't wait weeks behind the payment list.
export function pickNext(cands, can, { seq = 0, salesEvery = 0 } = {}) {
  const skipped = {}, hard = ['agent is off', 'paused by owner', 'paused from the app', 'outside business hours', 'daily limit reached', 'hourly limit reached'];
  const preferSales = salesEvery > 0 && seq % salesEvery === salesEvery - 1;
  const order = preferSales ? [...cands.sales, ...cands.payment] : [...cands.payment, ...cands.sales];
  for (const c of order) {
    const r = can(c);
    if (r.ok) return { cand: c, skipped };
    skipped[r.reason] = (skipped[r.reason] || 0) + 1;
    if (hard.includes(r.reason)) return { cand: null, stop: r.reason, skipped };
  }
  return { cand: null, skipped };
}
