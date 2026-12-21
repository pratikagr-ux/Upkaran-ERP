// Books check — fixed accounting rules (no guessing) that say where purchases, sales, money and stock do not tally.
// Pure: takes the ERP's lists, changes nothing. Used by the app's Dashboard and by the WhatsApp agent's daily message.
//
//   data     { sales, purchases, payments, supplierPayments, freightCharges, txns, items, parties,
//              stockAdjustments, stockReconciliations, repairExpenses }
//   options  { today: 'YYYY-MM-DD', accounts: [{ id, short, ob }], ignored: [finding ids you marked as fine] }

const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const num = v => +v || 0;
const r0 = v => Math.round(num(v));
const inr = v => (v < 0 ? '-₹' : '₹') + Math.abs(r0(v)).toLocaleString('en-IN');
const dmy = ymd => ymd ? new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : 'no date';
const list = v => Array.isArray(v) ? v : [];
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const moneyIn = t => t.type === 'receipt' || t.type === 'party_payment';

export const AREAS = { money: 'Cash & bank', bills: 'Sales & purchases', stock: 'Stock', parties: 'Party balances' };

// ── stock: what the last count plus every later entry adds up to, per item ──
export function expectedStock(data) {
  const counts = {};
  for (const c of list(data.stockReconciliations)) if (!counts[c.itemId] || String(c.createdAt) > String(counts[c.itemId].createdAt)) counts[c.itemId] = c;
  const out = {};
  for (const [id, c] of Object.entries(counts)) out[id] = { expected: num(c.physicalQty), count: c, moves: 0 };
  const move = (id, qty, when, day) => {
    const o = out[id]; if (!o) return;
    if (String(when || '') > String(o.count.createdAt) || (day && day > o.count.date)) { o.expected += qty; o.moves++; }
  };
  for (const s of list(data.sales)) for (const l of list(s.items)) {
    if (s.type === 'return') { if (l.destination !== 'damaged' && l.destination !== 'repaired') move(l.itemId, Math.abs(num(l.qty)), s.createdAt); }
    else move(l.itemId, -num(l.qty), s.createdAt);
  }
  // goods count when received; purchase returns carry negative quantities
  for (const p of list(data.purchases)) if (p.receivedDate) for (const l of list(p.items)) move(l.itemId, num(l.qty), p.createdAt, p.receivedDate);
  for (const a of list(data.stockAdjustments)) {
    if (a.itemId) move(a.itemId, num(a.qty), a.createdAt);
    else { move(a.fromItemId, -num(a.qty), a.createdAt); move(a.toItemId, num(a.qty), a.createdAt); }
  }
  for (const e of list(data.repairExpenses)) if (e.itemId && e.source === 'return') move(e.itemId, -num(e.qty), e.createdAt);
  return out;
}

export function auditBooks(data, { today, accounts = [], ignored = [] } = {}) {
  const found = [], checks = [];
  const skip = new Set(ignored);
  const add = (area, severity, id, title, detail, date = null, partyId = null) => { if (!skip.has(id)) found.push({ id, area, severity, title, detail, date, partyId }); };
  const check = (area, name, n) => checks.push({ area, name, checked: n });

  const sales = list(data.sales), purchases = list(data.purchases), payments = list(data.payments), supplierPayments = list(data.supplierPayments);
  const txns = list(data.txns), items = list(data.items), parties = list(data.parties), freight = list(data.freightCharges);
  const P = new Map(parties.map(p => [p.id, p])), I = new Map(items.map(i => [i.id, i])), T = new Map(txns.map(t => [t.id, t]));
  const nameOf = (id, fallback) => P.get(id)?.name || fallback || 'unknown party';
  const itemName = it => it.internal || it.customer || it.name || it.id;

  // ── every receipt and payment has its cash / bank entry, and they agree ──
  const used = new Map();
  for (const [kind, rows, label] of [['rcpt', payments, 'Receipt'], ['paid', supplierPayments, 'Payment']]) {
    for (const p of rows) {
      const t = T.get(p.txnId), who = nameOf(p.partyId, p.partyName);
      if (!t) { add('money', 'error', `${kind}:${p.id}:nocash`, `${label} without a cash/bank entry`, `${who} · ${inr(p.amount)} on ${dmy(p.date)} is in the party's account but not in any cash or bank account.`, p.date, p.partyId); continue; }
      used.set(t.id, (used.get(t.id) || 0) + 1);
      const diff = [];
      if (Math.abs(num(t.amount) - num(p.amount)) > 0.5) diff.push(`amount ${inr(p.amount)} vs ${inr(t.amount)}`);
      if ((t.account || '') !== (p.account || '')) diff.push(`account ${p.account} vs ${t.account}`);
      if (t.date !== p.date) diff.push(`date ${dmy(p.date)} vs ${dmy(t.date)}`);
      if (t.partyId !== p.partyId) diff.push(`party ${who} vs ${nameOf(t.partyId, t.partyName)}`);
      if (diff.length) add('money', 'error', `${kind}:${p.id}:differs`, `${label} and cash/bank entry disagree`, `${who}: ${diff.join(', ')}.`, p.date, p.partyId);
    }
    check('money', `${label}s matched with cash/bank`, rows.length);
  }
  const reimbursed = new Set(list(data.repairExpenses).map(e => e.linkedTxnId).filter(Boolean));
  for (const t of txns) {
    if ((used.get(t.id) || 0) > 1) add('money', 'error', `txn:${t.id}:twice`, 'One cash/bank entry used twice', `${t.payee || t.partyName || ''} ${inr(t.amount)} on ${dmy(t.date)} is counted against two entries.`, t.date);
    if (t.partyId && !used.has(t.id) && !reimbursed.has(t.id) && t.type !== 'transfer')
      add('money', 'error', `txn:${t.id}:noledger`, 'Cash/bank entry not in the party account', `${nameOf(t.partyId, t.partyName)} · ${inr(t.amount)} on ${dmy(t.date)} moved money but the party's balance does not show it.`, t.date, t.partyId);
    if (!isDate(t.date)) add('money', 'error', `txn:${t.id}:nodate`, 'Entry without a date', `${t.payee || t.partyName || 'Entry'} · ${inr(t.amount)} (${t.account}) has no date, so it is missing from monthly profit and expense reports.`, null);
    else if (t.date > today) add('money', 'error', `txn:${t.id}:future`, 'Entry dated in the future', `${t.payee || t.partyName || 'Entry'} · ${inr(t.amount)} is dated ${dmy(t.date)}.`, t.date);
    if (t.type === 'transfer' && (!t.toAccount || t.toAccount === t.account)) add('money', 'error', `txn:${t.id}:transfer`, 'Transfer with no destination', `${inr(t.amount)} on ${dmy(t.date)} left ${t.account} but did not arrive anywhere else.`, t.date);
    if (t.type !== 'transfer' && t.toAccount) add('money', 'error', `txn:${t.id}:nottransfer`, 'Transfer saved as a payment', `${inr(t.amount)} on ${dmy(t.date)} from ${t.account} names ${t.toAccount} as its destination but is not a transfer, so ${t.toAccount} never received it.`, t.date);
    if (t.type === 'payment' && !t.partyId && !t.category) add('money', 'warn', `txn:${t.id}:nocat`, 'Expense without a category', `${t.payee || 'Expense'} · ${inr(t.amount)} on ${dmy(t.date)}.`, t.date);
  }
  check('money', 'Cash/bank entries checked (date, party, category)', txns.length);

  // ── money in hand can never be below zero (an overdraft account that opens below zero is left out) ──
  const dayOf = t => isDate(t.date) ? t.date : String(t.createdAt || '').slice(0, 10);
  const byDay = {}; for (const t of txns) (byDay[dayOf(t)] ||= []).push(t);
  const bal = Object.fromEntries(accounts.map(a => [a.id, num(a.ob)])), streak = {}, since = addDays(today, -90);
  const closeStreak = a => {
    const s = streak[a.id]; if (!s) return; delete streak[a.id];
    if (s.to < since) return;
    add('money', 'warn', `neg:${a.id}:${s.from}`, `${a.short} went below zero`, `${a.short} shows ${inr(s.low)} ${s.from === s.to ? 'on ' + dmy(s.from) : `between ${dmy(s.from)} and ${dmy(s.to)}`}. Money cannot go below zero: a receipt or transfer is missing, or a payment has the wrong date or account.`, s.from);
  };
  for (const day of Object.keys(byDay).sort()) {
    for (const t of byDay[day]) {
      if (t.type === 'transfer') { bal[t.account] = num(bal[t.account]) - num(t.amount); if (t.toAccount) bal[t.toAccount] = num(bal[t.toAccount]) + num(t.amount); }
      else bal[t.account] = num(bal[t.account]) + (moneyIn(t) ? num(t.amount) : -num(t.amount));
    }
    for (const a of accounts) {
      if (num(a.ob) < 0) continue;
      if (bal[a.id] < -1) { const s = streak[a.id] ||= { from: day, to: day, low: 0 }; s.to = day; s.low = Math.min(s.low, bal[a.id]); }
      else closeStreak(a);
    }
  }
  for (const a of accounts) closeStreak(a);
  check('money', 'Days checked for cash/bank below zero', Object.keys(byDay).length);

  // ── possible double entries ──
  const dup = (rows, keyOf, make) => { const m = new Map(); for (const x of rows) { const k = keyOf(x); if (k) (m.get(k) || m.set(k, []).get(k)).push(x); } for (const [k, v] of m) if (v.length > 1) make(k, v); };
  const lines = s => list(s.items).map(l => `${l.itemId}×${l.qty}`).sort().join(',');
  dup(payments.filter(p => p.account !== 'writeoff'), p => `${p.partyId}|${p.date}|${p.amount}|${p.account}`, (k, v) => add('money', 'warn', `dup:rcpt:${v.map(x => x.id).sort().join('+')}`, 'Same receipt entered twice?', `${nameOf(v[0].partyId, v[0].partyName)} · ${inr(v[0].amount)} (${v[0].account}) entered ${v.length} times for ${dmy(v[0].date)}.`, v[0].date, v[0].partyId));
  dup(supplierPayments, p => `${p.partyId}|${p.date}|${p.amount}|${p.account}`, (k, v) => add('money', 'warn', `dup:paid:${v.map(x => x.id).sort().join('+')}`, 'Same payment entered twice?', `${nameOf(v[0].partyId, v[0].partyName)} · ${inr(v[0].amount)} (${v[0].account}) paid ${v.length} times on ${dmy(v[0].date)}.`, v[0].date, v[0].partyId));
  dup(txns.filter(t => !t.partyId && t.type === 'payment' && num(t.amount) >= 1000), t => `${t.date}|${t.amount}|${t.account}|${t.category}|${t.payee || ''}`, (k, v) => add('money', 'warn', `dup:exp:${v.map(x => x.id).sort().join('+')}`, 'Same expense entered twice?', `${v[0].payee || v[0].category || 'Expense'} · ${inr(v[0].amount)} (${v[0].account}) ${v.length} times on ${dmy(v[0].date)}.`, v[0].date));
  dup(sales.filter(s => s.type !== 'return'), s => `${s.partyId}|${s.date}|${s.total}|${lines(s)}`, (k, v) => add('bills', 'warn', `dup:sale:${v.map(x => x.id).sort().join('+')}`, 'Same sale bill twice?', `${nameOf(v[0].partyId, v[0].partyName)} · ${inr(v[0].total)} on ${dmy(v[0].date)}.`, v[0].date, v[0].partyId));
  dup(purchases.filter(p => p.type !== 'return'), p => `${p.partyId}|${p.date}|${p.total}|${lines(p)}`, (k, v) => add('bills', 'warn', `dup:pur:${v.map(x => x.id).sort().join('+')}`, 'Same purchase twice?', `${nameOf(v[0].partyId, v[0].partyName)} · ${inr(v[0].total)} on ${dmy(v[0].date)}.`, v[0].date, v[0].partyId));

  // ── bills add up ──
  const recent = addDays(today, -60);
  for (const [kind, rows, label] of [['sale', sales, 'Sale'], ['pur', purchases, 'Purchase']]) {
    for (const s of rows) {
      const who = nameOf(s.partyId, s.partyName);
      if (!P.has(s.partyId)) add('bills', 'error', `${kind}:${s.id}:noparty`, `${label} without a party`, `${s.partyName || ''} · ${inr(s.total)} on ${dmy(s.date)} is not in any party's account.`, s.date);
      let sum = 0;
      for (const l of list(s.items)) {
        sum += num(l.amount);
        if (l.qty != null && l.rate != null && Math.abs(num(l.amount) - num(l.qty) * num(l.rate)) > 1) add('bills', 'error', `${kind}:${s.id}:line:${l.itemId || l.itemName}`, `${label} line does not multiply`, `${who}: ${l.itemName} ${l.qty} × ${inr(l.rate)} is not ${inr(l.amount)}.`, s.date, s.partyId);
        if (s.date >= recent && !I.has(l.itemId) && !/freight/i.test(String(l.itemName || ''))) add('bills', 'warn', `${kind}:${s.id}:noitem:${l.itemName}`, 'Bill line not linked to an item', `${who}: "${l.itemName}" on ${dmy(s.date)} did not change any stock.`, s.date, s.partyId);
      }
      if (list(s.items).length && Math.abs(num(s.total) - sum) > 1) add('bills', 'error', `${kind}:${s.id}:total`, `${label} total differs from its lines`, `${who} on ${dmy(s.date)}: total ${inr(s.total)}, lines add to ${inr(sum)}.`, s.date, s.partyId);
    }
    check('bills', `${label} bills added up`, rows.length);
  }
  const byPurchase = new Map(); for (const f of freight) byPurchase.set(f.purchaseId, (byPurchase.get(f.purchaseId) || 0) + num(f.amount));
  const PU = new Set(purchases.map(p => p.id));
  for (const p of purchases) {
    const booked = byPurchase.get(p.id), want = num(p.freightAmount);
    if (want > 0 && p.transporterId && p.receivedDate && booked == null) add('bills', 'warn', `freight:${p.id}:missing`, 'Freight not in the transporter\'s account', `${nameOf(p.partyId, p.partyName)} purchase of ${dmy(p.date)} has ${inr(want)} freight (${p.transporterName || nameOf(p.transporterId)}) that is not booked.`, p.date, p.transporterId);
    else if (booked != null && Math.abs(booked - want) > 1) add('bills', 'warn', `freight:${p.id}:differs`, 'Freight differs from the purchase', `${nameOf(p.partyId, p.partyName)} purchase of ${dmy(p.date)} says ${inr(want)}, the transporter's account says ${inr(booked)}.`, p.date, p.transporterId);
    if (!p.receivedDate && p.expectedDate && p.expectedDate < addDays(today, -10)) add('bills', 'warn', `pur:${p.id}:pending`, 'Purchase still not received', `${nameOf(p.partyId, p.partyName)} · ${inr(p.total)} was expected ${dmy(p.expectedDate)}.`, p.date, p.partyId);
  }
  for (const f of freight) if (f.purchaseId && !PU.has(f.purchaseId)) add('bills', 'warn', `freight:${f.id}:orphan`, 'Freight for a purchase that is gone', `${f.transporterName || ''} · ${inr(f.amount)} on ${dmy(f.date)}.`, f.date, f.transporterId);
  for (const s of sales) if (s.type !== 'return' && s.date >= addDays(today, -30)) for (const l of list(s.items)) {
    const it = I.get(l.itemId), cost = num(it?.purch);
    if (it && num(l.rate) > 0 && cost > num(l.rate) * 1.001) add('bills', 'warn', `cost:${s.id}:${l.itemId}`, 'Sold below cost', `${itemName(it)} to ${nameOf(s.partyId, s.partyName)} at ${inr(l.rate)}; it costs ${inr(cost)}.`, s.date, s.partyId);
  }

  // ── stock agrees with the last count plus the bills ──
  const exp = expectedStock(data);
  for (const [id, o] of Object.entries(exp)) {
    const it = I.get(id); if (!it || it.active === false) continue;
    const have = num(it.stock), diff = have - o.expected;
    if (Math.abs(diff) > 0.001) add('stock', 'error', `stock:${id}:${r0(diff)}:${o.count.id}`, 'Stock does not match the bills', `${itemName(it)}: book shows ${have}, but the count of ${dmy(o.count.date)} (${o.count.physicalQty}) plus later bills gives ${o.expected}. Count it and save the count.`, null);
  }
  check('stock', 'Items tallied against their last count', Object.keys(exp).length);
  for (const it of items) if (it.active !== false && num(it.stock) < 0) add('stock', 'error', `stock:${it.id}:negative`, 'Stock below zero', `${itemName(it)}: ${it.stock}. A purchase is missing or a sale is entered twice.`);
  const never = items.filter(it => it.active !== false && num(it.stock) > 0 && !exp[it.id]);
  if (never.length) add('stock', 'warn', `stock:never:${never.length}`, `${never.length} items have never been counted`, `Their stock cannot be verified until counted once: ${never.slice(0, 6).map(itemName).join(', ')}${never.length > 6 ? ' and more' : ''}.`);

  // ── party balances that point to a missing bill ──
  const sum = (rows, key, id, val) => rows.filter(x => x[key] === id).reduce((a, x) => a + val(x), 0);
  for (const p of parties) {
    if (p.test || p.type === 'both') continue;
    if (p.type === 'supplier' || p.type === 'transporter') {
      const b = num(p.ob) + sum(purchases, 'partyId', p.id, x => num(x.total) + num(x.extraChargesTotal)) + sum(freight, 'transporterId', p.id, x => num(x.amount)) - sum(supplierPayments, 'partyId', p.id, x => num(x.amount));
      if (b < -1000) add('parties', 'warn', `adv:${p.id}:${r0(b)}`, 'Paid more than was billed', `${p.name}: ${inr(-b)} more paid than purchases/freight entered. A bill may be missing, or it is an advance.`, null, p.id);
    } else {
      const b = num(p.ob) + sum(sales, 'partyId', p.id, x => num(x.total)) - sum(payments, 'partyId', p.id, x => num(x.amount));
      if (b < -1000) add('parties', 'warn', `adv:${p.id}:${r0(b)}`, 'Received more than was billed', `${p.name}: ${inr(-b)} more received than sold. A sale bill may be missing, or it is an advance.`, null, p.id);
    }
  }
  check('parties', 'Party balances checked', parties.length);

  const rank = { error: 0, warn: 1 };
  found.sort((a, b) => rank[a.severity] - rank[b.severity] || String(b.date || '9999').localeCompare(String(a.date || '9999')));
  return { today, findings: found, checks, errors: found.filter(f => f.severity === 'error').length, warnings: found.filter(f => f.severity === 'warn').length };
}

// ── the day's business in a few numbers ──
export function businessBrief(data, { today, accounts = [] } = {}) {
  const tags = data.categoryTags || {};
  const business = cat => (tags[cat] || (cat === 'ghar_kharch' || cat === 'personal' ? 'personal' : 'business')) === 'business';
  const sales = list(data.sales), txns = list(data.txns), payments = list(data.payments);
  const total = (rows, f) => rows.reduce((a, x) => a + f(x), 0);
  const mStart = today.slice(0, 8) + '01';
  const lm = new Date(Date.parse(mStart + 'T00:00:00Z') - 86400000).toISOString().slice(0, 8);
  const lmStart = lm + '01', lmSame = lm + String(Math.min(+today.slice(8), 28)).padStart(2, '0');
  const inRange = (from, to) => x => x.date >= from && x.date <= to;
  const soldIn = (from, to) => total(sales.filter(inRange(from, to)), s => num(s.total));
  const expIn = (from, to) => total(txns.filter(t => t.type === 'payment' && !t.partyId && t.category && !['vendor', 'transporter_payment'].includes(t.category) && business(t.category)).filter(inRange(from, to)), t => num(t.amount));
  const gotIn = (from, to) => total(payments.filter(p => p.account !== 'writeoff').filter(inRange(from, to)), p => num(p.amount));
  const bal = Object.fromEntries(accounts.map(a => [a.id, num(a.ob)]));
  for (const t of txns) {
    if (t.type === 'transfer') { bal[t.account] = num(bal[t.account]) - num(t.amount); if (t.toAccount) bal[t.toAccount] = num(bal[t.toAccount]) + num(t.amount); }
    else bal[t.account] = num(bal[t.account]) + (moneyIn(t) ? num(t.amount) : -num(t.amount));
  }
  return {
    today: { sales: r0(soldIn(today, today)), bills: sales.filter(s => s.date === today && s.type !== 'return').length, received: r0(gotIn(today, today)),
      paid: r0(total(list(data.supplierPayments).filter(p => p.date === today), p => num(p.amount))), expenses: r0(expIn(today, today)) },
    month: { sales: r0(soldIn(mStart, today)), received: r0(gotIn(mStart, today)), expenses: r0(expIn(mStart, today)) },
    lastMonth: { sales: r0(soldIn(lmStart, lmSame)), received: r0(gotIn(lmStart, lmSame)), expenses: r0(expIn(lmStart, lmSame)) },
    accounts: accounts.map(a => ({ id: a.id, short: a.short, balance: r0(bal[a.id]) })),
  };
}
