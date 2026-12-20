// Bank-statement import — pure logic (no React, no app state), so it can be tested in Node
// (see scripts/test-bank.mjs). The screen is src/BankImport.jsx.
//
//   file text / sheet rows → detectLayout → extractRows → orderAndCheck → rows with
//   {date, desc, ref, debit, credit}; then match against what is already booked
//   (duplicates), suggest category/party from earlier imports, and finally build the
//   exact txn / payment records the Accounts form would have created (buildEntries).

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

// ── CSV (our own parser: SheetJS would guess month-first dates for "05/11/2026") ──
export function parseCSV(text) {
  const t = String(text || '').replace(/^﻿/, '');
  const firstLines = t.split(/\r?\n/).slice(0, 15).join('\n');
  const count = ch => (firstLines.match(new RegExp(ch === '|' || ch === '\t' ? '\\' + ch : ch, 'g')) || []).length;
  const delim = [',', ';', '\t', '|'].map(d => [d, count(d)]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cell); cell = ''; rows.push(row); row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => String(x).trim() !== ''));
}

// ── cell parsers ─────────────────────────────────────────────────────────────
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function ymd(y, m, d) {
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
const fullYear = y => (y < 100 ? 2000 + y : y);

// → 'YYYY-MM-DD' or null. Indian statements are day-first; an unambiguous value (13/05) wins either way.
export function parseDateCell(v, dayFirst = true) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return isNaN(v) ? null : ymd(v.getFullYear(), v.getMonth() + 1, v.getDate());
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) { const d = new Date(Math.round((v - 25569) * 86400000)); return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); }
    return null;
  }
  let s = String(v).trim();
  if (!s) return null;
  s = s.replace(/[\sT]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*(am|pm)?(\s*(z|[+-]\d{2}:?\d{2}))?$/i, '');
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) return ymd(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/. ]([A-Za-z]{3,9})[-/. ,]*(\d{2,4})$/))) {
    const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
    return mo ? ymd(fullYear(+m[3]), mo, +m[1]) : null;
  }
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) {
    const a = +m[1], b = +m[2], y = fullYear(+m[3]);
    if (a > 12) return ymd(y, b, a);
    if (b > 12) return ymd(y, a, b);
    return dayFirst ? ymd(y, b, a) : ymd(y, a, b);
  }
  return null;
}

// → {n, tag} | null   ("1,23,456.78", "₹ 500 Dr", "(250.00)", "-300")
export function parseAmount(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? { n: v, tag: null } : null;
  let s = String(v).trim();
  if (!s || /^[-–—.]+$/.test(s)) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  let tag = null;
  const m = s.match(/\s*(dr|cr|d|c)\.?\s*$/i);
  if (m) { tag = m[1][0].toLowerCase(); s = s.slice(0, m.index); }
  s = s.replace(/₹|rs\.?|inr|,|\s/gi, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (!/^\d*\.?\d+$/.test(s)) return null;
  const n = parseFloat(s);
  return { n: neg ? -n : n, tag };
}

// ── find the header row and which column is which ───────────────────────────
const HEADER_PATTERNS = {
  date: /^(txn|tran|transaction|value|posting|trans)?\.?\s*date$|^date$|^dt$/,
  desc: /narration|description|particulars|remarks|details|transaction remarks|txn remarks/,
  debit: /debit|withdraw|paid\s*out|money\s*out|^dr\.?$|^dr\s*amount/,
  credit: /credit|deposit|paid\s*in|money\s*in|^cr\.?$|^cr\s*amount/,
  amount: /^amount|^txn\s*amount|^transaction\s*amount/,
  drcr: /^dr\s*\/\s*cr$|^cr\s*\/\s*dr$|^debit\s*\/\s*credit$|^txn\s*type$|^type$|^cr\/dr/,
  balance: /balance/,
  ref: /^ref|chq|cheque|utr|instrument|transaction\s*id|txn\s*id|reference/,
};
export function detectLayout(aoa) {
  let best = null;
  const limit = Math.min(aoa.length, 80);
  for (let i = 0; i < limit; i++) {
    const row = (aoa[i] || []).map(c => String(c ?? '').trim().toLowerCase());
    if (row.filter(Boolean).length < 3) continue;
    const cols = { date: -1, desc: -1, debit: -1, credit: -1, amount: -1, drcr: -1, balance: -1, ref: -1 };
    row.forEach((cell, idx) => {
      if (!cell) return;
      for (const k of ['date', 'drcr', 'debit', 'credit', 'amount', 'balance', 'desc', 'ref']) {
        if (cols[k] === -1 && HEADER_PATTERNS[k].test(cell)) {
          // a "Value Date" column next to a "Txn Date" one: keep the first date column
          cols[k] = idx; break;
        }
      }
    });
    const hasAmounts = (cols.debit >= 0 && cols.credit >= 0) || cols.amount >= 0;
    if (cols.date >= 0 && hasAmounts) {
      const score = Object.values(cols).filter(x => x >= 0).length;
      if (!best || score > best.score) best = { headerRow: i, cols, score };
      if (score >= 4) break;
    }
  }
  return best;
}

// ── rows ─────────────────────────────────────────────────────────────────────
export function extractRows(aoa, layout, { dayFirst = true } = {}) {
  const { headerRow, cols } = layout;
  const out = [];
  for (let i = headerRow + 1; i < aoa.length; i++) {
    const r = aoa[i] || [];
    const date = cols.date >= 0 ? parseDateCell(r[cols.date], dayFirst) : null;
    const descRaw = cols.desc >= 0 ? String(r[cols.desc] ?? '').replace(/\s+/g, ' ').trim() : '';
    let debit = 0, credit = 0;
    if (cols.debit >= 0 || cols.credit >= 0) {
      const d = cols.debit >= 0 ? parseAmount(r[cols.debit]) : null;
      const c = cols.credit >= 0 ? parseAmount(r[cols.credit]) : null;
      if (d) debit = Math.abs(d.n);
      if (c) credit = Math.abs(c.n);
    } else if (cols.amount >= 0) {
      const a = parseAmount(r[cols.amount]);
      if (a) {
        let tag = a.tag;
        if (!tag && cols.drcr >= 0) {
          const t = String(r[cols.drcr] ?? '').trim().toLowerCase();
          if (/^(dr|debit|d\b|w|wd|withdraw)/.test(t)) tag = 'd'; else if (/^(cr|credit|c\b|dep)/.test(t)) tag = 'c';
        }
        if (tag === 'd') debit = Math.abs(a.n); else if (tag === 'c') credit = Math.abs(a.n);
        else if (a.n < 0) debit = Math.abs(a.n); else credit = a.n;
      }
    }
    if (debit > 0 && credit > 0) { const net = credit - debit; debit = net < 0 ? -net : 0; credit = net > 0 ? net : 0; }
    let balance = null;
    if (cols.balance >= 0) { const b = parseAmount(r[cols.balance]); if (b) balance = b.tag === 'd' ? -Math.abs(b.n) : b.n; }
    if (!date) {
      // some banks wrap a long narration onto an extra line with no date/amount
      if (out.length && descRaw && !(debit > 0) && !(credit > 0) && balance == null) out[out.length - 1].desc += ' ' + descRaw;
      continue;
    }
    if (!(debit > 0 || credit > 0)) continue;              // opening-balance / total rows
    out.push({ n: i + 1, date, desc: descRaw, ref: cols.ref >= 0 ? String(r[cols.ref] ?? '').trim() : '', debit: round2(debit), credit: round2(credit), balance });
  }
  return out;
}

// Statements come oldest-first or newest-first. If a Balance column is present, use it to tell which
// (and to flag mis-parsed columns); return rows oldest-first.
export function orderAndCheck(rows) {
  const scoreOf = arr => {
    let ok = 0, bad = 0;
    for (let i = 1; i < arr.length; i++) {
      if (arr[i].balance == null || arr[i - 1].balance == null) continue;
      Math.abs(arr[i - 1].balance + arr[i].credit - arr[i].debit - arr[i].balance) < 0.02 ? ok++ : bad++;
    }
    return { ok, bad };
  };
  const asc = scoreOf(rows), desc = scoreOf([...rows].reverse());
  let order = 'unknown', list = rows, chk = asc;
  if (asc.ok + asc.bad > 0) {
    if (desc.ok > asc.ok) { order = 'newest-first'; list = [...rows].reverse(); chk = desc; } else order = 'oldest-first';
  }
  // oldest first by date; ties keep their (now chronological) file order
  const sorted = list.map((r, i) => ({ r, i })).sort((a, b) => a.r.date.localeCompare(b.r.date) || a.i - b.i).map(x => x.r);
  return { rows: sorted, order, balanceChecked: chk.ok + chk.bad, balanceBad: chk.bad };
}

// ── similarity & keys ────────────────────────────────────────────────────────
const NOISE = new Set(['upi', 'neft', 'imps', 'rtgs', 'ach', 'ecs', 'nach', 'mmt', 'inb', 'ib', 'trf', 'transfer', 'payment', 'pay', 'paid', 'bank', 'ltd', 'the', 'and', 'for', 'from', 'to', 'by', 'ref', 'no', 'chq', 'cheque', 'cash', 'dep', 'deposit', 'withdrawal', 'clg', 'clearing', 'pos', 'atm', 'cr', 'dr', 'debit', 'credit', 'int', 'ifsc', 'sbin', 'hdfc', 'icic', 'utib', 'ibkl', 'barb', 'punb', 'kkbk', 'yesb', 'fdrl', 'mahb', 'icici', 'sbi', 'axis', 'kotak', 'idfc', 'pnb', 'bob', 'canara', 'union', 'indian', 'okaxis', 'oksbi', 'okhdfc', 'okicici', 'ybl', 'paytm', 'ptsbi', 'apl', 'ibl', 'axl']);
// Same normalised text ⇒ "same kind of narration" (numbers, refs, dates and bank noise removed).
export function normDesc(desc) {
  const toks = String(desc || '').toLowerCase().replace(/[^a-z]+/g, ' ').split(' ').filter(t => t.length >= 3 && !NOISE.has(t));
  return toks.slice(0, 2).join(' ');        // first two meaningful words ≈ the payee's name
}
function fnv(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
// Stable id per statement line, so re-importing an overlapping statement recognises lines already booked.
export function assignKeys(rows, accountId) {
  const seen = new Map();
  return rows.map(r => {
    const base = [accountId, r.date, r.debit, r.credit, r.ref, String(r.desc).toLowerCase().replace(/\s+/g, ' ')].join('|');
    const n = (seen.get(base) || 0) + 1; seen.set(base, n);
    return { ...r, key: fnv(base) + '-' + n };
  });
}

// ── what's already in the books ──────────────────────────────────────────────
// Effect of a txn on an account's balance (mirrors getAccBal in store.js).
export function effectOn(t, acc) {
  if (t.type === 'transfer') { if (t.account === acc) return -t.amount; if (t.toAccount === acc) return t.amount; return 0; }
  if (t.account !== acc) return 0;
  return (t.type === 'receipt' || t.type === 'party_payment') ? t.amount : -t.amount;
}
export function findDuplicates(rows, accountId, txns) {
  const byKey = new Set(txns.filter(t => t.importKey).map(t => t.importKey));
  const used = new Set();
  const out = {};
  for (const r of rows) {
    if (byKey.has(r.key)) { out[r.key] = { kind: 'imported', text: 'Already imported from an earlier statement' }; continue; }
    const eff = round2(r.credit - r.debit);
    const hit = txns.find(t => !t.importKey && !used.has(t.id) && t.date === r.date && Math.abs(effectOn(t, accountId) - eff) < 0.005 && effectOn(t, accountId) !== 0);
    // a receipt approved from a WhatsApp screenshot may carry a date a few days off the bank's
    const near = hit || txns.find(t => !t.importKey && !used.has(t.id) && (t.proofId || t.via === 'whatsapp') && Math.abs(Date.parse(t.date) - Date.parse(r.date)) <= 3 * 86400000 && eff !== 0 && Math.abs(effectOn(t, accountId) - eff) < 0.005);
    if (near) {
      used.add(near.id);
      const who = near.partyName || near.payee || '';
      out[r.key] = { kind: 'existing', text: 'Already entered: ' + (near.type === 'transfer' ? 'transfer' : (near.category || near.type)) + (who ? ' · ' + who : '') + (near.notes ? ' · ' + near.notes : '') };
    }
  }
  return out;
}

// ── learn from earlier imports ───────────────────────────────────────────────
export function buildHistoryIndex(txns) {
  const idx = new Map();
  const sorted = txns.filter(t => t.importDesc).slice().sort((a, b) => String(a.createdAt || a.date).localeCompare(String(b.createdAt || b.date)));
  for (const t of sorted) idx.set(normDesc(t.importDesc), t);        // later (newer) overwrites earlier
  return idx;
}
export function suggestFor(row, idx) {
  const k = normDesc(row.desc);
  if (!k) return null;
  const t = idx.get(k);
  if (!t) return null;
  let cat;
  if (t.type === 'transfer') cat = 'transfer';
  else if (t.type === 'party_payment') cat = 'party_receipt';
  else if (t.type === 'receipt') cat = 'other_receipt';
  else cat = t.category;
  if (!cat) return null;
  return { cat, partyId: t.partyId || '', partyName: t.partyName || '', payee: t.type === 'payment' && !t.partyId ? (t.payee || '') : '',
    toAcc: t.type === 'transfer' ? (t.account === row.accountId ? t.toAccount : t.account) : '' };
}

// ── turn a classified row into the records the Accounts form would have saved ─
// row: {date, desc, ref, debit, credit, key, cat, partyId, payee, toAcc, note}
// ctx: {accountId, cats, parties, uid, batchId, nowIso}
export function buildEntries(row, ctx) {
  const cat = ctx.cats.find(c => c.id === row.cat);
  if (!cat) return { error: 'Choose a category' };
  const dir = row.credit > 0 ? 'in' : 'out';
  const amt = round2(row.credit > 0 ? row.credit : row.debit);
  if (!(amt > 0)) return { error: 'No amount' };
  const isTransfer = cat.id === 'transfer';
  const isParty = !!cat.party;
  const party = isParty ? ctx.parties.find(p => p.id === row.partyId) : null;
  if (isParty && !party) return { error: 'Choose the ' + cat.party };
  if (isTransfer && (!row.toAcc || row.toAcc === ctx.accountId)) return { error: 'Choose the other account' };
  const isSupplier = cat.party === 'supplier', isTransporter = cat.party === 'transporter';

  let account = ctx.accountId, toAccount, signed;
  if (isTransfer) {
    signed = amt;
    if (dir === 'out') { account = ctx.accountId; toAccount = row.toAcc; } else { account = row.toAcc; toAccount = ctx.accountId; }
  } else {
    signed = dir === cat.dir ? amt : -amt;                 // a refund goes the other way round (negative), as in the form
  }
  let type, category, source;
  if (isTransfer) type = 'transfer';
  else if (cat.id === 'party_receipt') type = 'party_payment';
  else if (cat.id === 'other_receipt') { type = 'receipt'; source = 'other'; }
  else { type = 'payment'; category = cat.id; }

  const notes = row.note || '';
  const txn = {
    id: ctx.uid('TXN'), date: row.date, type, account, toAccount: isTransfer ? toAccount : undefined, amount: signed,
    payee: (type === 'party_payment' || isSupplier || isTransporter) ? (party?.name || '') : (row.payee || ''),
    partyId: isParty ? party.id : undefined, partyName: party?.name || undefined, category, source, notes,
    createdAt: ctx.nowIso, importKey: row.key, importBatch: ctx.batchId, importDesc: row.desc, importRef: row.ref || undefined,
  };
  let payment, supplierPayment;
  if ((isSupplier || isTransporter) && party) supplierPayment = { id: ctx.uid('SPMT'), txnId: txn.id, date: row.date, partyId: party.id, partyName: party.name, amount: signed, account, notes };
  else if (isParty && party) payment = { id: ctx.uid('PMT'), txnId: txn.id, date: row.date, partyId: party.id, partyName: party.name, amount: signed, account, notes };
  return { txn, payment, supplierPayment };
}
