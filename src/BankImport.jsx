// ─────────────────────────────────────────────────────────────────────────────
// Bank statement import (Accounts → "Import bank statement").
//
//   1. Pick the account (MM / Upkaran / …) and upload the statement (CSV or Excel).
//   2. Every line is listed with its date, debit and credit — categories and parties
//      are filled in by hand (with suggestions learnt from earlier imports, and
//      "apply to similar narrations" for repeat payees).
//   3. Post: the chosen lines become real Accounts entries, booked exactly as the
//      Accounts form books them (party receipts → customer payments, vendor /
//      transporter payments → supplier payments, expenses, other receipts, transfers).
//
// Safety: lines already in the books (manual entries, or an earlier import of an
// overlapping statement) are flagged and skipped by default; every imported entry is
// tagged with its import batch so a whole import can be undone; lines you haven't
// classified are simply not posted. All parsing / booking logic is in bankStatement.js.
// ─────────────────────────────────────────────────────────────────────────────
import { useState, useMemo, useRef, Fragment } from 'react';
import * as XLSX from 'xlsx';
import { C, fmt, fmtD, today, uid, ACCOUNTS, ACC_MAP, TXN_CATEGORIES, PAYEE_ITEM_DEFAULTS } from './constants.js';
import { state, save } from './store.js';
import { Btn, Badge, Modal, useToast, useIsMobile } from './App.jsx';
import { parseCSV, detectLayout, extractRows, orderAndCheck, assignKeys, findDuplicates, buildHistoryIndex, suggestFor, buildEntries, normDesc } from './bankStatement.js';
import { matchProofs } from './paymentProofs.mjs';
import { pdfItemsToAoa, pdfStatementMeta, readPdfPages } from './pdfStatement.js';

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const colLetter = i => { let s = '', n = i; do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0); return s; };
const LAST_ACC_KEY = 'ui:last:bankImportAccount';
const ACCT_MAP_KEY = 'ui:bankAcctMap';        // bank account number → which of our accounts it is (learnt from earlier PDFs)
const readAcctMap = () => { try { return JSON.parse(localStorage.getItem(ACCT_MAP_KEY) || '{}') || {}; } catch { return {}; } };
const allCats = () => [...TXN_CATEGORIES, ...(state.customCategories || [])];

function importBatches() {
  const m = new Map();
  for (const t of state.txns) {
    if (!t.importBatch) continue;
    const b = m.get(t.importBatch) || { id: t.importBatch, count: 0, from: t.date, to: t.date, at: t.createdAt || '', account: t.type === 'transfer' ? t.account : t.account, inn: 0, out: 0 };
    b.count++; if (t.date < b.from) b.from = t.date; if (t.date > b.to) b.to = t.date;
    if ((t.createdAt || '') > b.at) b.at = t.createdAt;
    const eff = t.type === 'transfer' ? 0 : ((t.type === 'receipt' || t.type === 'party_payment') ? t.amount : -t.amount);
    if (eff > 0) b.inn += eff; else b.out += -eff;
    m.set(t.importBatch, b);
  }
  return [...m.values()].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 12);
}

export default function BankImportModal({ onClose, onDone }) {
  const mobile = useIsMobile();
  const { toast, TC } = useToast();
  const [full, setFull] = useState(true);
  const [step, setStep] = useState('upload');                 // upload | map | review
  const accounts = ACCOUNTS.filter(a => a.id !== 'cash');
  const [accountId, setAccountId] = useState(() => { try { const a = localStorage.getItem(LAST_ACC_KEY); return accounts.some(x => x.id === a) ? a : 'mm'; } catch { return 'mm'; } });
  const [fileName, setFileName] = useState('');
  const [aoa, setAoa] = useState([]);
  const [mapping, setMapping] = useState(null);               // { headerRow, cols }
  const [dayFirst, setDayFirst] = useState(true);
  const [rows, setRows] = useState([]);
  const [pdfMeta, setPdfMeta] = useState(null);                // name / account no. / period read from a PDF statement
  const [meta, setMeta] = useState(null);                     // order / balance check
  const [filter, setFilter] = useState('all');
  const [sel, setSel] = useState(() => new Set());
  const [bulk, setBulk] = useState({ text: '', cat: '', toAcc: '' });
  const [batchTick, setBatchTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);

  const batches = useMemo(importBatches, [batchTick, step]);     // earlier imports (hook kept at top level)
  const cats = allCats();
  // One "Party / Description" box per line. Picking a party fills the category from its role (customer → receipt,
  // supplier → vendor payment, …); picking a known description fills the category it was last booked under (Milk →
  // Ghar Kharch). whoIndex maps what's typed to what it means. A party who is both customer and supplier — or whose
  // name is shared — is offered once per role: "Name (customer)" / "Name (supplier)".
  const catById0 = Object.fromEntries(cats.map(c => [c.id, c]));
  const whoIndex = useMemo(() => {
    const map = new Map(), partyOpts = [];
    const roleCat = { customer: 'party_receipt', supplier: 'vendor', transporter: 'transporter_payment' };
    const nameCount = new Map();
    const live = state.parties.filter(p => p.active !== false);
    live.forEach(p => { const k = p.name.trim().toLowerCase(); nameCount.set(k, (nameCount.get(k) || 0) + 1); });
    for (const p of live) {
      const roles = p.type === 'both' ? ['customer', 'supplier'] : [p.type === 'transporter' ? 'transporter' : p.type === 'supplier' ? 'supplier' : 'customer'];
      const ambiguous = roles.length > 1 || nameCount.get(p.name.trim().toLowerCase()) > 1;
      for (const role of roles) {
        const label = ambiguous ? p.name.trim() + ' (' + role + ')' : p.name.trim();
        map.set(label.toLowerCase(), { kind: 'party', partyId: p.id, cat: roleCat[role] });
        partyOpts.push({ label, cat: roleCat[role] });
      }
    }
    // descriptions: what each name was booked under before (books + lines classified in this import) + unique starter items
    const hist = new Map();
    const addDesc = (cat, name) => { const n = String(name || '').trim(); if (!cat || !n || cat === 'transfer' || catById0[cat]?.party) return; const k = n.toLowerCase(); const cur = hist.get(k) || { name: n, cats: new Map(), count: 0 }; cur.cats.set(cat, (cur.cats.get(cat) || 0) + 1); cur.count++; hist.set(k, cur); };
    for (const t of state.txns) { if (t.partyId || t.type === 'transfer' || t.type === 'party_payment') continue; addDesc(t.type === 'receipt' ? 'other_receipt' : t.category, t.payee); }
    for (const r of rows) if (!r.partyId) addDesc(r.cat, r.payee);
    const descOpts = [...hist.values()].map(d => ({ name: d.name, cat: [...d.cats.entries()].sort((a, b) => b[1] - a[1])[0][0], count: d.count }));
    const where = new Map();
    for (const [cid, names] of Object.entries(PAYEE_ITEM_DEFAULTS)) for (const n of names) { const k = n.toLowerCase(); (where.get(k) || where.set(k, { n, cs: [] }).get(k)).cs.push(cid); }
    const have = new Set(descOpts.map(d => d.name.toLowerCase()));
    for (const { n, cs } of where.values()) if (cs.length === 1 && !have.has(n.toLowerCase())) descOpts.push({ name: n, cat: cs[0], count: 0 });
    for (const d of descOpts) if (!map.has(d.name.toLowerCase())) map.set(d.name.toLowerCase(), { kind: 'desc', name: d.name, cat: d.cat });
    return { map, partyOpts, descOpts };
  }, [rows, batchTick, state.txns.length, state.parties.length, state.customCategories]);
  // dropdown contents per direction: the likelier side first (receipts → customers; payments → suppliers / transporters / expense items)
  const whoOptions = useMemo(() => {
    const mk = dir => {
      const pref = o => (dir === 'in') === (o.cat === 'party_receipt');
      const parties = [...whoIndex.partyOpts].sort((a, b) => (pref(b) - pref(a)) || a.label.localeCompare(b.label)).map(x => x.label);
      const descs = [...whoIndex.descOpts].sort((a, b) => ((catById0[b.cat]?.dir === dir) - (catById0[a.cat]?.dir === dir)) || b.count - a.count).map(d => d.name);
      return [...parties, ...descs];
    };
    return { in: mk('in'), out: mk('out') };
  }, [whoIndex]);
  const catById = useMemo(() => Object.fromEntries(cats.map(c => [c.id, c])), [state.customCategories]);
  const partyLists = useMemo(() => ({
    customer: state.parties.filter(p => p.type === 'customer' || p.type === 'both'),
    supplier: state.parties.filter(p => p.type === 'supplier' || p.type === 'both'),
    transporter: state.parties.filter(p => p.type === 'transporter'),
  }), [state.parties.length]);
  const partyByName = useMemo(() => {
    const o = {};
    for (const k of Object.keys(partyLists)) { o[k] = new Map(partyLists[k].map(p => [p.name.trim().toLowerCase(), p])); }
    return o;
  }, [partyLists]);

  // ── reading the file ───────────────────────────────────────────────────────
  const buildRows = (data, layout, df = dayFirst, acc = accountId) => {
    const raw = extractRows(data, layout, { dayFirst: df });
    if (!raw.length) { toast('No transactions found with those columns', 'error'); return false; }
    const checked = orderAndCheck(raw);
    const keyed = assignKeys(checked.rows, acc);
    const dupes = findDuplicates(keyed, acc, state.txns);
    const idx = buildHistoryIndex(state.txns);
    const proofs = matchProofs(keyed, state.paymentProofs);    // names from payment screenshots on WhatsApp
    const isCustomer = id => state.parties.some(p => p.id === id && (p.type === 'customer' || p.type === 'both'));
    setRows(keyed.map((r, i) => {
      const m = proofs[r.key];
      const proof = m && { ...m, choices: m.choices.filter(c => isCustomer(c.partyId)) };
      const named = proof && proof.partyId && isCustomer(proof.partyId) ? { cat: 'party_receipt', partyId: proof.partyId, partyName: proof.partyName, proof: proof.note, sure: proof.level === 'sure' } : null;
      const sug = named || suggestFor({ ...r, accountId: acc }, idx);
      return { ...r, id: i, accountId: acc, proof: proof && !named && proof.choices.length ? proof : null, skip: !!dupes[r.key], dupe: dupes[r.key] || null, cat: '', partyId: '', partyText: '', payee: '', toAcc: '', note: r.desc.slice(0, 160), sug: sug && (sug.cat === 'transfer' ? sug.toAcc : true) ? sug : null, posted: false, catManual: false };
    }));
    setMeta({ order: checked.order, checked: checked.balanceChecked, bad: checked.balanceBad });
    setSel(new Set()); setFilter('all');
    return true;
  };
  const onFile = async f => {
    if (!f) return;
    const ext = f.name.split('.').pop().toLowerCase();
    setFileName(f.name);
    try {
      let candidates = [];
      let pdfAcc = null;
      setPdfMeta(null);
      if (ext === 'pdf') {
        setBusy(true);
        const pages = await readPdfPages(await f.arrayBuffer());
        const conv = pdfItemsToAoa(pages);
        if (conv.error) {
          const hint = conv.error === 'no-header' || conv.error === 'no-rows' ? 'I couldn\'t find the transaction table in this PDF (is it a scanned image?)' : 'I couldn\'t work out the columns of this PDF\'s table';
          return toast(hint + ' — please download the CSV / Excel version instead.', 'error');
        }
        const meta = pdfStatementMeta(pages);
        setPdfMeta(meta);
        // which of our accounts is this? remembered account number first, then the name printed on the statement
        const known = meta.account && readAcctMap()[meta.account];
        const byName = /mahamaya/i.test(meta.name) ? 'mm' : /upkaran/i.test(meta.name) ? 'upkaran' : null;
        pdfAcc = [known, byName].find(a => a && accounts.some(x => x.id === a)) || null;
        if (pdfAcc && pdfAcc !== accountId) { setAccountId(pdfAcc); toast('This is the ' + ACC_MAP[pdfAcc].short + ' statement (' + (meta.name || 'A/C ' + meta.account) + ') — account set to ' + ACC_MAP[pdfAcc].short); }
        candidates = [conv.aoa];
      } else
      if (ext === 'csv' || ext === 'txt' || ext === 'tsv') candidates = [parseCSV(await f.text())];
      else if (ext === 'xlsx' || ext === 'xls' || ext === 'xlsm') {
        const wb = XLSX.read(await f.arrayBuffer(), { type: 'array', cellDates: false });
        candidates = wb.SheetNames.map(n => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' }));
      } else return toast('Upload a .csv, .xlsx or .pdf file', 'error');
      candidates = candidates.filter(c => c.length);
      if (!candidates.length) return toast('That file looks empty', 'error');
      let data = candidates[0], layout = null;
      for (const c of candidates) { const l = detectLayout(c); if (l) { data = c; layout = l; break; } }
      setAoa(data);
      if (layout) { setMapping({ headerRow: layout.headerRow, cols: layout.cols }); if (buildRows(data, layout, dayFirst, pdfAcc || accountId)) setStep('review'); }
      else {
        const hr = Math.max(0, data.findIndex(r => r.filter(x => String(x).trim() !== '').length >= 3));
        setMapping({ headerRow: hr, cols: { date: -1, desc: -1, debit: -1, credit: -1, amount: -1, drcr: -1, balance: -1, ref: -1 } });
        toast('Couldn\'t recognise the columns automatically — please map them', 'error');
        setStep('map');
      }
    } catch (e) { toast('Couldn\'t read that file: ' + (e.message || e), 'error'); }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const useMapping = () => {
    const c = mapping.cols;
    if (c.date < 0 || !(c.amount >= 0 || (c.debit >= 0 || c.credit >= 0))) return toast('Choose the Date column and either Debit/Credit or Amount', 'error');
    if (buildRows(aoa, mapping)) setStep('review');
  };

  // ── editing rows ───────────────────────────────────────────────────────────
  const patchRows = (ids, patchFn) => setRows(prev => prev.map(r => ids.has(r.id) ? { ...r, ...patchFn(r) } : r));
  const stripRole = t => String(t || '').trim().replace(/\s*\((customer|supplier|transporter)\)\s*$/i, '');
  const resolveParty = (catId, text) => {
    const c = catById[catId]; if (!c || !c.party) return '';
    return partyByName[c.party]?.get(stripRole(text).toLowerCase())?.id || '';
  };
  // Text typed in Party / Description → resolve the party / known description and fill the category in
  // (unless the category was chosen by hand). forceCat = a category to apply regardless.
  const whoPatch = (r, text, forceCat) => {
    const t = String(text || '');
    const res = whoIndex.map.get(t.trim().toLowerCase());
    let cat = r.cat;
    if (forceCat !== undefined) cat = forceCat;
    else if (res && (!r.catManual || !r.cat)) cat = res.cat || r.cat;
    const c = catById[cat];
    let partyId = '', payee = '';
    if (c && c.party) partyId = (res && res.kind === 'party' && catById[res.cat]?.party === c.party) ? res.partyId : resolveParty(cat, t);
    else payee = t;                                          // a description (also for transfers / unchosen category)
    return { partyText: t, cat, partyId, payee, toAcc: cat === 'transfer' ? (r.toAcc && r.toAcc !== r.accountId ? r.toAcc : '') : '' };
  };
  const setCat = (id, catId) => patchRows(new Set([id]), r => ({ ...whoPatch(r, r.partyText, catId), catManual: !!catId }));
  const setWho = (id, text) => patchRows(new Set([id]), r => whoPatch(r, text));
  const suggestionPatch = r => {
    const s = r.sug; if (!s) return {};
    const text = s.partyName || s.payee || '';
    const base = whoPatch(r, text, s.cat);
    return { ...base, partyId: s.partyId || base.partyId, toAcc: s.toAcc && s.toAcc !== r.accountId ? s.toAcc : base.toAcc, catManual: false };
  };
  const applySuggestion = r => patchRows(new Set([r.id]), () => suggestionPatch(r));
  const applyAllSuggestions = () => {
    setRows(prev => prev.map(r => (!r.cat && r.sug && !r.posted && !r.skip) ? { ...r, ...suggestionPatch(r) } : r));
  };
  // copy one row's classification onto every other UNclassified row with the same kind of narration
  const similarIds = r => rows.filter(x => x.id !== r.id && !x.cat && !x.posted && normDesc(x.desc) && normDesc(x.desc) === normDesc(r.desc) && ((x.credit > 0) === (r.credit > 0)));
  const applyToSimilar = r => {
    const ids = new Set(similarIds(r).map(x => x.id));
    patchRows(ids, () => ({ cat: r.cat, partyId: r.partyId, partyText: r.partyText, payee: r.payee, toAcc: r.toAcc, catManual: r.catManual }));
    toast('Applied to ' + ids.size + ' similar line' + (ids.size === 1 ? '' : 's'));
  };
  const applyBulk = () => {
    if (!sel.size) return;
    if (!bulk.cat && !bulk.text.trim()) return toast('Type a party / description or choose a category first', 'error');
    patchRows(sel, r => {
      const p = bulk.cat ? { ...whoPatch(r, bulk.text.trim() ? bulk.text : r.partyText, bulk.cat), catManual: true } : whoPatch(r, bulk.text);
      if (p.cat === 'transfer' && bulk.toAcc && bulk.toAcc !== r.accountId) p.toAcc = bulk.toAcc;
      return p;
    });
    toast('Set on ' + sel.size + ' line' + (sel.size === 1 ? '' : 's'));
  };

  // ── derived views ──────────────────────────────────────────────────────────
  const ctx = { accountId, cats, parties: state.parties, uid: p => p + 'X', batchId: 'preview', nowIso: '' };
  const problemOf = r => (r.skip || r.posted || !r.cat) ? '' : (buildEntries(r, ctx).error || '');
  const visible = rows.filter(r => {
    if (filter === 'todo') return !r.cat && !r.skip && !r.posted;
    if (filter === 'debit') return r.debit > 0;
    if (filter === 'credit') return r.credit > 0;
    if (filter === 'dupes') return !!r.dupe;
    if (filter === 'ready') return !r.skip && !r.posted && !!r.cat;
    if (filter === 'problems') return !!problemOf(r);
    return true;
  });
  const counts = {
    all: rows.length, todo: rows.filter(r => !r.cat && !r.skip && !r.posted).length, ready: rows.filter(r => !r.skip && !r.posted && r.cat && !problemOf(r)).length,
    dupes: rows.filter(r => r.dupe).length, problems: rows.filter(r => problemOf(r)).length, posted: rows.filter(r => r.posted).length,
    sugg: rows.filter(r => !r.cat && r.sug && !r.posted && !r.skip).length,
  };
  const totals = rows.reduce((t, r) => ({ debit: t.debit + r.debit, credit: t.credit + r.credit }), { debit: 0, credit: 0 });
  const readyRows = rows.filter(r => !r.skip && !r.posted && r.cat && !problemOf(r));   // a line still missing its party / account waits; the others post
  const readyIn = r2(readyRows.reduce((s, r) => s + r.credit, 0)), readyOut = r2(readyRows.reduce((s, r) => s + r.debit, 0));
  const dateRange = rows.length ? fmtD(rows[0].date) + ' → ' + fmtD(rows[rows.length - 1].date) : '';
  const acc = ACC_MAP[accountId];

  // ── posting ────────────────────────────────────────────────────────────────
  const post = () => {
    if (!readyRows.length) { if (counts.problems) setFilter('problems'); return toast(counts.problems ? 'Nothing is ready — ' + counts.problems + ' line' + (counts.problems === 1 ? ' is' : 's are') + ' missing a party or account (shown now)' : 'Nothing ready — choose a category for the lines you want to post', 'error'); }
    if (!window.confirm('Post ' + readyRows.length + ' entr' + (readyRows.length === 1 ? 'y' : 'ies') + ' to ' + acc.label + '?\n\nMoney in: ' + fmt(readyIn) + '\nMoney out: ' + fmt(readyOut) + (counts.problems ? '\n\n' + counts.problems + ' line' + (counts.problems === 1 ? '' : 's') + ' with a missing party/account will be left for later.' : '') + '\n\nThis creates real Accounts entries (you can undo the whole import afterwards).')) return;
    setBusy(true);
    try {
      let seq = 0;
      const mk = p => uid(p) + '-' + (++seq);                    // uid() is millisecond-based — add a sequence so a bulk run never collides
      const batchId = mk('BI'), nowIso = new Date().toISOString();
      const built = readyRows.map(r => ({ r, e: buildEntries(r, { accountId, cats, parties: state.parties, uid: mk, batchId, nowIso }) }));
      const bad = built.find(b => b.e.error);
      if (bad) { toast('Line ' + bad.r.n + ': ' + bad.e.error, 'error'); return; }
      const newest = arr => arr.slice().reverse();                  // lists are newest-first
      state.txns = [...newest(built.map(b => b.e.txn)), ...state.txns]; save.txnsSilent();
      const pays = built.map(b => b.e.payment).filter(Boolean);
      if (pays.length) { state.payments = [...newest(pays), ...state.payments]; save.paymentsSilent(); }
      const sps = built.map(b => b.e.supplierPayment).filter(Boolean);
      if (sps.length) { state.supplierPayments = [...newest(sps), ...state.supplierPayments]; save.supplierPaymentsSilent(); }
      const done = new Set(readyRows.map(r => r.id));
      setRows(prev => prev.map(r => done.has(r.id) ? { ...r, posted: true } : r));
      setSel(new Set());
      setBatchTick(t => t + 1);
      if (pdfMeta?.account) { try { const m = readAcctMap(); m[pdfMeta.account] = accountId; localStorage.setItem(ACCT_MAP_KEY, JSON.stringify(m)); } catch { } }
      toast('Posted ' + built.length + ' entr' + (built.length === 1 ? 'y' : 'ies') + ' ✓');
      onDone && onDone();
    } finally { setBusy(false); }
  };
  const undoBatch = b => {
    if (!window.confirm('Undo this import? All ' + b.count + ' entries it created (and their customer / supplier payment records) will be deleted.')) return;
    const ids = new Set(state.txns.filter(t => t.importBatch === b.id).map(t => t.id));
    state.txns = state.txns.filter(t => !ids.has(t.id)); save.txnsSilent();
    state.payments = state.payments.filter(p => !ids.has(p.txnId)); save.paymentsSilent();
    state.supplierPayments = state.supplierPayments.filter(p => !ids.has(p.txnId)); save.supplierPaymentsSilent();
    setBatchTick(t => t + 1);
    toast('Import undone — ' + ids.size + ' entries removed');
    onDone && onDone();
  };
  const close = () => {
    if (rows.some(r => r.cat && !r.posted) && !window.confirm('Close without posting? The categories you chose on unposted lines will be lost.')) return;
    onClose();
  };

  // ── styles ─────────────────────────────────────────────────────────────────
  const inp = { padding: '4px 6px', borderRadius: 5, border: `1.5px solid ${C.bdr}`, fontSize: 12, fontFamily: 'inherit', outline: 'none', boxSizing: 'border-box', background: '#fff', color: C.txt, width: '100%', minWidth: 0 };
  const th = (al = 'left') => ({ padding: '6px 7px', fontSize: 10, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .4, textAlign: al, borderBottom: `1px solid ${C.bdr}`, background: '#F6F8FA', whiteSpace: 'nowrap', position: 'sticky', top: 0, zIndex: 1 });
  const td = (al = 'left', x) => ({ padding: '5px 7px', fontSize: 12, textAlign: al, verticalAlign: 'top', color: C.txt, fontVariantNumeric: 'tabular-nums', ...x });
  const chip = (k, label, n) => <button key={k} onClick={() => setFilter(k)} style={{ padding: '3px 10px', borderRadius: 14, border: `1px solid ${filter === k ? C.blue : C.bdr}`, background: filter === k ? C.blueSoft : '#fff', color: filter === k ? C.blue : C.sub, fontSize: 11, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>{label}{n != null ? ` (${n})` : ''}</button>;
  const catOptions = r => {
    const dir = r.credit > 0 ? 'in' : 'out';
    return [...cats].sort((a, b) => ((a.dir === dir ? 0 : a.dir === 'contra' ? 2 : 1) - (b.dir === dir ? 0 : b.dir === 'contra' ? 2 : 1)));
  };

  // ═══════════════════════════ UPLOAD ═══════════════════════════════════════
  if (step === 'upload') {
    return <Modal title="Import bank statement" onClose={close} width={760} full={false}>
      <TC />
      <div style={{ fontSize: 12, color: C.sub, marginBottom: 14 }}>Upload the statement for one account. Every line is listed with its date, debit and credit; you choose the category and party for each, then post them all in one go. Nothing is posted until you press <b>Post</b>.</div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14 }}>
        <div>
          <label style={{ fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', display: 'block', marginBottom: 4 }}>Account</label>
          <div style={{ display: 'flex', gap: 6 }}>
            {accounts.map(a => <button key={a.id} onClick={() => { setAccountId(a.id); try { localStorage.setItem(LAST_ACC_KEY, a.id); } catch { } }} style={{ padding: '8px 14px', borderRadius: 8, border: `2px solid ${accountId === a.id ? a.color : C.bdr}`, background: accountId === a.id ? a.color + '14' : '#fff', color: accountId === a.id ? a.color : C.sub, fontWeight: 700, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>{a.icon} {a.short}</button>)}
          </div>
        </div>
        <div>
          <label style={{ fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', display: 'block', marginBottom: 4 }}>Statement file (.pdf, .csv or .xlsx)</label>
          <input ref={fileRef} type="file" accept=".csv,.xlsx,.xls,.xlsm,.txt,.tsv,.pdf" onChange={e => onFile(e.target.files?.[0])} disabled={busy} style={{ fontSize: 13 }} />
          {busy && <span style={{ fontSize: 12, color: C.sub, marginLeft: 8 }}>Reading the PDF…</span>}
        </div>
      </div>
      <div style={{ fontSize: 11, color: C.muted, marginBottom: 16 }}>Dates are read as day/month/year. PDF statements are read by position — ICICI's "Detailed Statement" PDF works; the balance check after upload tells you whether every line was read correctly. CSV or Excel from net banking is the most reliable if a PDF ever looks wrong.</div>
      {batches.length > 0 && <div>
        <div style={{ fontSize: 12, fontWeight: 700, color: C.txt, marginBottom: 6 }}>Earlier imports</div>
        <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 8 }}>
          {batches.map(b => <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderBottom: `1px solid ${C.bdr}`, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 220, fontSize: 12 }}>
              <b>{ACC_MAP[b.account]?.short || b.account}</b> · {fmtD(b.from)} → {fmtD(b.to)} · {b.count} entries
              <div style={{ fontSize: 11, color: C.sub }}>in {fmt(b.inn)} · out {fmt(b.out)} · imported {b.at ? fmtD(String(b.at).slice(0, 10)) : ''}</div>
            </div>
            <Btn onClick={() => undoBatch(b)} size="sm" variant="danger">Undo import</Btn>
          </div>)}
        </div>
      </div>}
    </Modal>;
  }

  // ═══════════════════════════ COLUMN MAPPING ═══════════════════════════════
  if (step === 'map' && mapping) {
    const maxCols = Math.max(...aoa.slice(0, 40).map(r => r.length), 1);
    const hdr = aoa[mapping.headerRow] || [];
    const opts = [{ v: -1, l: '— none —' }, ...Array.from({ length: maxCols }, (_, i) => ({ v: i, l: colLetter(i) + (String(hdr[i] ?? '').trim() ? ': ' + String(hdr[i]).trim().slice(0, 22) : '') }))];
    const sel2 = (key, label) => <div key={key}><label style={{ fontSize: 10, fontWeight: 700, color: C.sub, textTransform: 'uppercase', display: 'block', marginBottom: 3 }}>{label}</label>
      <select value={mapping.cols[key]} onChange={e => setMapping(m => ({ ...m, cols: { ...m.cols, [key]: +e.target.value } }))} style={{ ...inp, padding: '6px' }}>{opts.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}</select></div>;
    return <Modal title="Tell me which column is which" onClose={close} width={1000} full={false}>
      <TC />
      <div style={{ fontSize: 12, color: C.sub, marginBottom: 10 }}>I couldn't recognise this statement's layout. Pick the header row and the columns (Date and either Debit + Credit, or a single Amount column).</div>
      <div style={{ overflowX: 'auto', border: `1px solid ${C.bdr}`, borderRadius: 6, marginBottom: 12, maxHeight: 220 }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 11 }}>
          <thead><tr><th style={th()}>#</th>{Array.from({ length: maxCols }, (_, i) => <th key={i} style={th()}>{colLetter(i)}</th>)}</tr></thead>
          <tbody>{aoa.slice(0, 18).map((r, i) => <tr key={i} style={{ background: i === mapping.headerRow ? C.blueSoft : 'transparent' }}><td style={td('left', { color: C.muted })}>{i + 1}</td>{Array.from({ length: maxCols }, (_, j) => <td key={j} style={td('left', { whiteSpace: 'nowrap', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis' })}>{String(r[j] ?? '')}</td>)}</tr>)}</tbody>
        </table>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr 1fr' : 'repeat(5,1fr)', gap: 10, marginBottom: 10 }}>
        <div><label style={{ fontSize: 10, fontWeight: 700, color: C.sub, textTransform: 'uppercase', display: 'block', marginBottom: 3 }}>Header row #</label>
          <input type="number" min={1} value={mapping.headerRow + 1} onChange={e => setMapping(m => ({ ...m, headerRow: Math.max(0, (+e.target.value || 1) - 1) }))} style={{ ...inp, padding: '6px' }} /></div>
        {sel2('date', 'Date')}{sel2('desc', 'Narration')}{sel2('debit', 'Debit / Withdrawal')}{sel2('credit', 'Credit / Deposit')}
        {sel2('amount', 'Amount (if one column)')}{sel2('drcr', 'Dr/Cr column')}{sel2('balance', 'Balance')}{sel2('ref', 'Reference')}
      </div>
      <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, marginBottom: 12, cursor: 'pointer' }}><input type="checkbox" checked={dayFirst} onChange={e => setDayFirst(e.target.checked)} /> Dates are day / month / year (untick for month / day / year)</label>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <Btn onClick={() => setStep('upload')} variant="secondary">← Back</Btn>
        <Btn onClick={() => { const c = mapping.cols; if (c.date < 0) return toast('Choose the Date column', 'error'); if (buildRows(aoa, mapping, dayFirst)) setStep('review'); }} variant="success">Use these columns →</Btn>
      </div>
    </Modal>;
  }

  // ═══════════════════════════ REVIEW ═══════════════════════════════════════
  const balMsg = meta && (meta.checked > 0
    ? (meta.bad === 0 ? { t: '✓ balances tie out (' + meta.checked + ' checked)', c: C.green } : { t: '⚠ ' + meta.bad + ' of ' + meta.checked + ' balances don\'t add up — check the columns', c: C.red })
    : { t: 'no balance column to cross-check', c: C.muted });
  return <Modal title={'Import — ' + (acc?.label || '') + ' · ' + fileName} onClose={close} width={1300} full={full}>
    <TC />
    {['in', 'out'].map(d => <datalist key={d} id={'bank-who-' + d}>{whoOptions[d].map(n => <option key={n} value={n} />)}</datalist>)}
    <datalist id="bank-who-all">{[...whoOptions.in, ...whoOptions.out.filter(n => !whoOptions.in.includes(n))].map(n => <option key={n} value={n} />)}</datalist>
    <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8, fontSize: 12 }}>
      <Badge v={acc?.short} color="blue" />
      <span style={{ color: C.sub }}>{dateRange} · <b style={{ color: C.txt }}>{rows.length}</b> lines</span>
      <span>Money out <b style={{ color: C.red }}>{fmt(totals.debit)}</b></span>
      <span>Money in <b style={{ color: C.green }}>{fmt(totals.credit)}</b></span>
      {balMsg && <span style={{ color: balMsg.c, fontWeight: 600 }}>{balMsg.t}</span>}
      {pdfMeta && (pdfMeta.name || pdfMeta.account) && <span style={{ color: C.sub }}>Statement of <b style={{ color: C.txt }}>{pdfMeta.name || '—'}</b>{pdfMeta.account ? ' · A/C …' + pdfMeta.account.slice(-4) : ''}{pdfMeta.bank ? ' · ' + pdfMeta.bank : ''} → posting to <b style={{ color: acc?.color }}>{acc?.short}</b></span>}
      <span style={{ flex: 1 }} />
      <button onClick={() => setStep('map')} style={{ border: 'none', background: 'none', color: C.blue, cursor: 'pointer', fontSize: 12, fontFamily: 'inherit', textDecoration: 'underline' }}>Columns or dates look wrong?</button>
      <Btn onClick={() => setFull(f => !f)} size="sm" variant="secondary">{full ? '🗗 Exit full screen' : '⛶ Full screen'}</Btn>
    </div>

    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
      {chip('all', 'All', counts.all)}{chip('todo', 'To classify', counts.todo)}{chip('ready', 'Ready to post', counts.ready)}{chip('debit', 'Money out')}{chip('credit', 'Money in')}
      {counts.dupes > 0 && chip('dupes', 'Possible duplicates', counts.dupes)}{counts.problems > 0 && chip('problems', 'Need attention', counts.problems)}
      <span style={{ flex: 1 }} />
      {counts.sugg > 0 && <Btn onClick={applyAllSuggestions} size="sm" variant="secondary">💡 Use all suggestions ({counts.sugg})</Btn>}
      <Btn onClick={() => setSel(new Set(visible.filter(r => !r.posted).map(r => r.id)))} size="sm" variant="secondary">Select shown ({visible.filter(r => !r.posted).length})</Btn>
      {sel.size > 0 && <Btn onClick={() => setSel(new Set())} size="sm" variant="ghost">Clear selection</Btn>}
    </div>

    {sel.size > 0 && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', padding: '8px 10px', background: C.blueSoft, border: `1px solid ${C.blue}55`, borderRadius: 8, marginBottom: 8 }}>
      <b style={{ fontSize: 12, color: C.blue }}>{sel.size} selected →</b>
      <input list="bank-who-all" value={bulk.text} onChange={e => setBulk(b => ({ ...b, text: e.target.value }))} placeholder="Party / description…" style={{ ...inp, width: 220 }} />
      <select value={bulk.cat} onChange={e => setBulk(b => ({ ...b, cat: e.target.value }))} style={{ ...inp, width: 190, padding: '5px' }}>
        <option value="">Category: auto from the above</option>{cats.map(c => <option key={c.id} value={c.id}>{c.icon} {c.label}</option>)}</select>
      {bulk.cat === 'transfer' && <select value={bulk.toAcc} onChange={e => setBulk(b => ({ ...b, toAcc: e.target.value }))} style={{ ...inp, width: 150, padding: '5px' }}><option value="">Other account…</option>{ACCOUNTS.filter(a => a.id !== accountId).map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select>}
      <Btn onClick={applyBulk} size="sm" variant="primary">Apply to selected</Btn>
      <Btn onClick={() => { patchRows(sel, () => ({ skip: true })); setSel(new Set()); }} size="sm" variant="secondary">Skip selected</Btn>
      <Btn onClick={() => { patchRows(sel, () => ({ skip: false })); setSel(new Set()); }} size="sm" variant="secondary">Include selected</Btn>
    </div>}

    <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 10, overflow: 'hidden', background: C.surf, marginBottom: 12 }}>
      <div style={{ overflow: 'auto', maxHeight: mobile ? undefined : (full ? 'calc(100vh - 360px)' : '56vh') }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 1000 }}>
          <thead><tr>
            <th style={th()}><input type="checkbox" checked={visible.length > 0 && visible.filter(r => !r.posted).every(r => sel.has(r.id))} onChange={e => setSel(e.target.checked ? new Set(visible.filter(r => !r.posted).map(r => r.id)) : new Set())} /></th>
            <th style={th()}>Date</th><th style={th()}>Party / Description</th><th style={th('right')}>Debit</th><th style={th('right')}>Credit</th><th style={th()}>Category <span style={{ fontWeight: 400, textTransform: 'none' }}>(auto)</span></th><th style={th()}>Note</th><th style={th()}></th>
          </tr></thead>
          <tbody>
            {visible.length === 0 && <tr><td colSpan={8} style={{ padding: 18, textAlign: 'center', color: C.sub, fontSize: 12 }}>Nothing in this view.</td></tr>}
            {visible.map(r => {
              const c = catById[r.cat], err = problemOf(r), dirRow = r.credit > 0 ? 'in' : 'out';
              const reversed = c && c.dir !== 'contra' && c.dir !== dirRow;
              const nSim = r.cat ? similarIds(r).length : 0;
              const dim = r.posted || r.skip;
              return <Fragment key={r.id}>
                <tr style={{ borderTop: `1px solid ${C.bdr}`, background: r.posted ? '#F0FDF4' : err ? '#FFF5F5' : r.skip ? '#F9FAFB' : 'transparent', opacity: dim ? .62 : 1 }}>
                  <td style={td()}>{!r.posted && <input type="checkbox" checked={sel.has(r.id)} onChange={e => setSel(p => { const n = new Set(p); e.target.checked ? n.add(r.id) : n.delete(r.id); return n; })} />}</td>
                  <td style={td('left', { whiteSpace: 'nowrap', fontWeight: 600 })}>{fmtD(r.date)}</td>
                  <td style={td('left', { minWidth: 250, maxWidth: 380 })}>
                    {r.posted ? <div style={{ fontWeight: 600 }}>{r.partyText || '—'}</div>
                      : <input list={'bank-who-' + dirRow} value={r.partyText} onChange={e => setWho(r.id, e.target.value)} placeholder="Party or description…"
                        style={{ ...inp, fontWeight: 600, borderColor: c?.party ? (r.partyId ? C.green : (r.partyText ? C.red : C.amber)) : (!r.cat && !r.skip ? C.amber : C.bdr) }} />}
                    {!r.posted && c?.party && r.partyText && !r.partyId && <div style={{ fontSize: 10, color: C.red }}>no {c.party} with that exact name — pick from the list (add the party in Parties first if new)</div>}
                    {!r.posted && r.partyId && <div style={{ fontSize: 10, color: C.green }}>✓ {c?.party} found</div>}
                    <div style={{ fontSize: 11, color: C.muted, marginTop: 3, wordBreak: 'break-word' }}>{r.desc || '—'}</div>
                    {r.ref && <div style={{ fontSize: 10, color: C.muted }}>ref {r.ref}</div>}
                    {r.dupe && <div style={{ marginTop: 2 }}><Badge v={r.dupe.kind === 'imported' ? 'already imported' : 'possible duplicate'} color="amber" /> <span style={{ fontSize: 10, color: C.amber }}>{r.dupe.text}</span></div>}
                    {r.posted && <Badge v="✓ posted" color="green" />}
                  </td>
                  <td style={td('right', { color: C.red, fontWeight: 700 })}>{r.debit > 0 ? fmt(r.debit) : ''}</td>
                  <td style={td('right', { color: C.green, fontWeight: 700 })}>{r.credit > 0 ? fmt(r.credit) : ''}</td>
                  <td style={td('left', { minWidth: 180 })}>
                    {r.posted ? <span style={{ fontSize: 12 }}>{c ? c.icon + ' ' + c.label : ''}{r.toAcc ? ' → ' + ACC_MAP[r.toAcc]?.short : ''}</span> : <>
                      <select value={r.cat} onChange={e => setCat(r.id, e.target.value)} style={{ ...inp, padding: '5px', borderColor: !r.cat && !r.skip ? C.amber : C.bdr }}>
                        <option value="">— choose —</option>{catOptions(r).map(x => <option key={x.id} value={x.id}>{x.icon} {x.label}</option>)}</select>
                      {r.cat === 'transfer' && <select value={r.toAcc} onChange={e => patchRows(new Set([r.id]), () => ({ toAcc: e.target.value }))} style={{ ...inp, padding: '5px', marginTop: 4, borderColor: r.toAcc ? C.bdr : C.amber }}>
                        <option value="">{dirRow === 'out' ? 'To account…' : 'From account…'}</option>{ACCOUNTS.filter(a => a.id !== accountId).map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select>}
                      {!r.cat && r.sug && !r.skip && <div style={{ fontSize: 10, marginTop: 2, color: C.blue }}>{r.sug.proof ? '📎' : '💡'} {catById[r.sug.cat]?.label}{r.sug.partyName ? ' · ' + r.sug.partyName : ''} <button onClick={() => applySuggestion(r)} style={{ border: `1px solid ${C.blue}`, background: '#fff', color: C.blue, borderRadius: 10, padding: '0 7px', fontSize: 10, cursor: 'pointer', fontFamily: 'inherit' }}>use</button>{r.sug.proof && <div style={{ color: r.sug.sure ? C.green : C.amber }}>{r.sug.proof}{r.sug.sure ? '' : ' (please check)'}</div>}</div>}
                      {!r.cat && r.proof && !r.sug?.proof && !r.skip && <div style={{ fontSize: 10, marginTop: 2, color: C.sub }}>📎 {r.proof.note}: {r.proof.choices.map(c => <button key={c.partyId} onClick={() => patchRows(new Set([r.id]), () => suggestionPatch({ ...r, sug: { cat: 'party_receipt', partyId: c.partyId, partyName: c.partyName } }))} style={{ border: `1px solid ${C.bdr}`, background: '#fff', color: C.blue, borderRadius: 10, padding: '0 7px', margin: '2px 4px 0 0', fontSize: 10, cursor: 'pointer', fontFamily: 'inherit' }}>{c.partyName}</button>)}</div>}
                      {reversed && <div style={{ fontSize: 10, color: C.amber, marginTop: 2 }}>↩ booked as a reversal / refund</div>}
                      {err && <div style={{ fontSize: 10, color: C.red, marginTop: 2 }}>{err}</div>}
                    </>}
                  </td>
                  <td style={td('left', { minWidth: 160 })}>{!r.posted && <input value={r.note} onChange={e => patchRows(new Set([r.id]), () => ({ note: e.target.value }))} style={inp} />}</td>
                  <td style={td('left', { whiteSpace: 'nowrap' })}>
                    {!r.posted && <>
                      {nSim > 0 && <button onClick={() => applyToSimilar(r)} title="Copy this category/party to the other unclassified lines with a similar narration" style={{ border: `1px solid ${C.blue}`, background: '#fff', color: C.blue, borderRadius: 10, padding: '1px 8px', fontSize: 10, cursor: 'pointer', fontFamily: 'inherit', marginRight: 4 }}>≈ {nSim} similar</button>}
                      <button onClick={() => patchRows(new Set([r.id]), x => ({ skip: !x.skip }))} style={{ border: `1px solid ${C.bdr}`, background: '#fff', color: C.sub, borderRadius: 10, padding: '1px 8px', fontSize: 10, cursor: 'pointer', fontFamily: 'inherit' }}>{r.skip ? 'Include' : 'Skip'}</button>
                    </>}
                  </td>
                </tr>
              </Fragment>;
            })}
          </tbody>
        </table>
      </div>
    </div>

    <div style={{ display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', position: 'sticky', bottom: 0, background: '#fff', padding: '10px 0 2px', borderTop: `1px solid ${C.bdr}` }}>
      <div style={{ fontSize: 12, color: C.sub }}>
        <b style={{ color: C.txt }}>{counts.ready}</b> ready to post (in {fmt(readyIn)} · out {fmt(readyOut)}) · {counts.todo} still to classify{counts.problems > 0 ? <span style={{ color: C.red, fontWeight: 700 }}> · {counts.problems} need attention (not posted)</span> : ''}{counts.posted > 0 ? ' · ' + counts.posted + ' posted' : ''}{rows.filter(r => r.skip && !r.posted).length > 0 ? ' · ' + rows.filter(r => r.skip && !r.posted).length + ' skipped' : ''}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <Btn onClick={close} variant="secondary">Close</Btn>
        <Btn onClick={post} variant="success" disabled={busy || counts.ready === 0}>Post {counts.ready} entr{counts.ready === 1 ? 'y' : 'ies'} →</Btn>
      </div>
    </div>
  </Modal>;
}
