// ─────────────────────────────────────────────────────────────────────────────
// Sourcing — vendor-tour catalogues, price structures, shortlist & funds.
//
//  1. Catalogue   every product with photo, pack size, quoted prices and the
//                 full price walk (discounts → GST → freight → landing cost →
//                 % of MRP → selling price at our margin).
//  2. Vendors     contact + default price terms per vendor (products inherit
//                 them; any term can be overridden on a single product).
//  3. Shortlist   products of interest, order qty in packs, finalise, and the
//                 fund requirement (per vendor and overall, vs a budget).
//  4. Notes       what was discussed with each vendor during the visit.
//
// All maths lives in sourcingCalc.js. Data lives in state.sourcing* (store.js).
// Saves here are silent (see store.js) so open forms are never remounted;
// this module re-renders itself through `bump`.
// ─────────────────────────────────────────────────────────────────────────────
import { useState, useRef, useEffect, Fragment } from 'react';
import * as XLSX from 'xlsx';
import { C, fmt, fmtD, today } from './constants.js';
import { DB } from './db.js';
import { supabase } from './supabaseClient.js';
import { state, save } from './store.js';
import { Btn, IconBtn, Inp, Sel, Modal, Grid2, SectionHead, StatCard, Chip, Badge, CardTable, useToast, useIsMobile, usePersistedTab } from './App.jsx';
import { DEFAULT_SETTINGS, TERM_KEYS, has, num, resolveTerms, computePrice, sellAtMargin, sellAtDealerDisc, computePlan } from './sourcingCalc.js';

// ── small helpers ────────────────────────────────────────────────────────────
const nid = p => p + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
const getSettings = () => ({ ...DEFAULT_SETTINGS, ...(state.sourcingSettings || {}) });
const vendorById = id => state.sourcingVendors.find(v => v.id === id);
const rs = n => n == null || isNaN(n) ? '—' : '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rs0 = n => n == null || isNaN(n) ? '—' : fmt(Math.round(n));
const pc = (n, d = 1) => n == null || isNaN(n) ? '—' : Number(n).toFixed(d) + '%';
const buildRows = () => { const S = getSettings(); return state.sourcingProducts.map(p => { const v = vendorById(p.vendorId); return { p, v, calc: computePrice(p, v, S) }; }); };
const isShort = p => p.status === 'shortlist' || p.status === 'final';

const NOTE_TAGS = ['Pricing', 'Terms', 'Credit / payment', 'Freight / delivery', 'Sample', 'Exclusivity / territory', 'Scheme / offer', 'Quality', 'Follow-up', 'Other'];
const TAG_COLOR = { 'Pricing': 'blue', 'Terms': 'purple', 'Credit / payment': 'amber', 'Freight / delivery': 'gray', 'Sample': 'green', 'Exclusivity / territory': 'purple', 'Scheme / offer': 'green', 'Quality': 'red', 'Follow-up': 'amber', 'Other': 'gray' };

// ── photos ───────────────────────────────────────────────────────────────────
// Photos go to Supabase Storage (same bucket the Inventory catalogue uses) when
// cloud sync is on, so only a URL lives in the product. Otherwise — or if the
// upload fails — a small compressed copy is kept in state.sourcingPhotos under
// a 'loc:<id>' reference.
const photoSrc = ref => !ref ? '' : ref.startsWith('loc:') ? (state.sourcingPhotos[ref] || '') : ref;
function compressImage(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, maxDim / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      cv.toBlob(b => b ? resolve(b) : reject(new Error('Could not process image')), 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Not a readable image')); };
    img.src = url;
  });
}
const blobToDataUrl = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
async function addPhotoFile(file, key) {
  if (supabase) {
    try {
      const blob = await compressImage(file, 1000, 0.78);
      return await DB.uploadPhoto(new File([blob], 'photo.jpg', { type: 'image/jpeg' }), 'sourcing-' + key);
    } catch (e) { /* fall through to a local copy */ }
  }
  const dataUrl = await blobToDataUrl(await compressImage(file, 640, 0.6));
  const id = 'loc:' + nid('PH');
  state.sourcingPhotos = { ...state.sourcingPhotos, [id]: dataUrl };
  const ok = await save.sourcingPhotos();
  if (!ok) { const { [id]: _, ...rest } = state.sourcingPhotos; state.sourcingPhotos = rest; throw new Error('Browser storage is full — sign in with cloud sync or remove some photos'); }
  return id;
}
function dropPhotoRefs(refs) {
  const loc = refs.filter(r => r.startsWith('loc:'));
  if (loc.length) { const next = { ...state.sourcingPhotos }; loc.forEach(r => delete next[r]); state.sourcingPhotos = next; save.sourcingPhotos(); }
  refs.filter(r => !r.startsWith('loc:')).forEach(r => DB.deletePhoto(r));
}

function Thumb({ refs, size = 42, onClick }) {
  const src = photoSrc((refs || [])[0]);
  return <div onClick={onClick} style={{ width: size, height: size, flexShrink: 0, borderRadius: 7, border: `1px solid ${C.bdr}`, background: C.bg, overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: size * 0.45, color: C.muted, cursor: onClick ? 'pointer' : 'default' }}>
    {src ? <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : '📦'}
  </div>;
}

// ── tiny form bits ───────────────────────────────────────────────────────────
// Select the box's contents on focus (deferred so the click that focused it doesn't clear the selection) — typing then replaces the number.
const selectAll = e => { const t = e.target; setTimeout(() => { try { t.select(); } catch (_) {} }, 0); };
function Label({ children }) { return <label style={{ fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5 }}>{children}</label>; }
function TextArea({ label, value, onChange, placeholder, rows = 3 }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
    {label && <Label>{label}</Label>}
    <textarea value={value || ''} onChange={e => onChange(e.target.value)} placeholder={placeholder} rows={rows}
      style={{ padding: '8px 12px', borderRadius: 7, border: `1.5px solid ${C.bdr}`, fontSize: 13, color: C.txt, outline: 'none', fontFamily: 'inherit', background: C.surf, resize: 'vertical' }} />
  </div>;
}
function ListInp({ label, value, onChange, options, placeholder }) {
  const id = useRef('dl' + Math.random().toString(36).slice(2)).current;
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
    {label && <Label>{label}</Label>}
    <input list={id} value={value || ''} onChange={e => onChange(e.target.value)} placeholder={placeholder}
      style={{ padding: '8px 12px', borderRadius: 7, border: `1.5px solid ${C.bdr}`, fontSize: 13, color: C.txt, outline: 'none', fontFamily: 'inherit', background: C.surf }} />
    <datalist id={id}>{options.map(o => <option key={o} value={o} />)}</datalist>
  </div>;
}
// number box that commits on blur / Enter (so we don't write to cloud per keystroke)
function QtyInput({ value, onCommit, width = 70 }) {
  const [v, setV] = useState(value == null || value === 0 ? '' : String(value));
  useEffect(() => { setV(value == null || value === 0 ? '' : String(value)); }, [value]);
  const commit = () => { const n = num(v); if ((n ?? 0) !== (value ?? 0)) onCommit(n ?? 0); };
  return <input type="text" inputMode="decimal" value={v} onChange={e => setV(e.target.value)} onBlur={commit} onFocus={selectAll}
    onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }} onClick={e => { e.stopPropagation(); e.target.select(); }}
    style={{ width, padding: '6px 8px', borderRadius: 6, border: `1.5px solid ${C.bdr}`, fontSize: 13, textAlign: 'right', fontFamily: 'inherit' }} />;
}
const cardBox = { background: C.surf, border: `1px solid ${C.bdr}`, borderRadius: 8, padding: 16 };

// ═════════════════════════════════════════════════════════════════════════════
// MODULE
// ═════════════════════════════════════════════════════════════════════════════
export default function SourcingModule() {
  const { toast, TC } = useToast();
  const mobile = useIsMobile();
  const [, setTick] = useState(0);
  const bump = () => setTick(t => t + 1);
  const [tab, setTab] = usePersistedTab('sourcing.tab', 'catalogue');
  const [vendorF, setVendorF] = usePersistedTab('sourcing.vendorF', '');
  const [noteVendor, setNoteVendor] = useState('');
  const [modal, setModal] = useState(null); // {type:'product'|'detail'|'vendor'|'settings'|'import', ...}

  const S = getSettings();
  const rows = buildRows();
  const nShort = rows.filter(r => isShort(r.p)).length;
  const openFU = state.sourcingNotes.filter(n => n.followUp && !n.done).length;

  const tabs = [
    ['catalogue', `Catalogue (${rows.length})`],
    ['sheet', 'Price Sheet'],
    ['match', 'Match & Compare'],
    ['compare', `Compare (${new Set(rows.filter(r => r.p.group).map(r => r.p.group)).size} groups)`],
    ['vendors', `Vendors (${state.sourcingVendors.length})`],
    ['plan', `Shortlist & Order (${nShort})`],
    ['notes', `Visit Notes (${state.sourcingNotes.length})`],
  ];
  const ctx = { rows, S, bump, toast, mobile, setModal, vendorF, setVendorF };

  return <div>
    <TC />
    <SectionHead title="Sourcing" sub="Vendor catalogues, price structure, shortlist and fund requirement"
      action={<div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Btn variant="secondary" onClick={() => setModal({ type: 'settings' })}>⚙ Defaults · dealer discount {S.dealerDiscPct || 0}%</Btn>
        <Btn onClick={() => state.sourcingVendors.length ? setModal({ type: 'product', vendorId: vendorF }) : setModal({ type: 'vendor', then: 'product' })}>+ Add product</Btn>
      </div>} />

    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
      {tabs.map(([id, label]) => <Chip key={id} v={label} active={tab === id} onClick={() => setTab(id)} />)}
      {openFU > 0 && <span style={{ alignSelf: 'center', fontSize: 11, color: C.amber, fontWeight: 700 }}>● {openFU} open follow-up{openFU > 1 ? 's' : ''}</span>}
    </div>

    {tab === 'catalogue' && <CatalogueTab {...ctx} />}
    {tab === 'sheet' && <SheetTab {...ctx} />}
    {tab === 'match' && <MatchCompareTab {...ctx} />}
    {tab === 'compare' && <CompareTab {...ctx} />}
    {tab === 'vendors' && <VendorsTab {...ctx} setTab={setTab} setNoteVendor={setNoteVendor} />}
    {tab === 'plan' && <PlanTab {...ctx} />}
    {tab === 'notes' && <NotesTab {...ctx} noteVendor={noteVendor} setNoteVendor={setNoteVendor} />}

    {modal?.type === 'product' && <ProductModal {...ctx} init={modal.product} vendorId={modal.vendorId} onClose={() => setModal(null)} />}
    {modal?.type === 'detail' && <ProductDetailModal {...ctx} id={modal.id} onClose={() => setModal(null)} />}
    {modal?.type === 'vendor' && <VendorModal {...ctx} init={modal.vendor} then={modal.then} onClose={() => setModal(null)} />}
    {modal?.type === 'settings' && <SettingsModal {...ctx} onClose={() => setModal(null)} />}
    {modal?.type === 'import' && <ImportModal {...ctx} onClose={() => setModal(null)} />}
  </div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// CATALOGUE TAB
// ═════════════════════════════════════════════════════════════════════════════
function setProductStatus(id, status) {
  state.sourcingProducts = state.sourcingProducts.map(p => p.id === id ? { ...p, status } : p);
  save.sourcingProducts();
}

function CatalogueTab({ rows, S, bump, toast, mobile, setModal, vendorF, setVendorF }) {
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [st, setSt] = useState('all');
  const [sort, setSort] = useState('recent');
  const [limit, setLimit] = useState(150);

  const cats = [...new Set(state.sourcingProducts.map(p => (p.category || '').trim()).filter(Boolean))].sort();
  let list = rows.filter(r =>
    (!vendorF || r.p.vendorId === vendorF) && (!cat || (r.p.category || '').trim() === cat) &&
    (st === 'all' || (st === 'short' && isShort(r.p)) || (st === 'final' && r.p.status === 'final') || (st === 'open' && !isShort(r.p))) &&
    (!q || `${r.p.name} ${r.p.code || ''} ${r.v?.name || ''} ${r.p.category || ''} ${r.p.group || ''}`.toLowerCase().includes(q.toLowerCase())));
  const sorters = {
    recent: (a, b) => (b.p.createdAt || '').localeCompare(a.p.createdAt || ''),
    name: (a, b) => a.p.name.localeCompare(b.p.name),
    vendor: (a, b) => (a.v?.name || '').localeCompare(b.v?.name || '') || a.p.name.localeCompare(b.p.name),
    landing: (a, b) => (a.calc?.pct.cost ?? 1e9) - (b.calc?.pct.cost ?? 1e9),
    margin: (a, b) => (b.calc?.marginAtMrpPct ?? -1e9) - (a.calc?.marginAtMrpPct ?? -1e9),
  };
  list = [...list].sort(sorters[sort]);

  const withPct = list.filter(r => r.calc?.pct.cost != null);
  const avgLanding = withPct.length ? withPct.reduce((a, r) => a + r.calc.pct.cost, 0) / withPct.length : null;

  const toggleShort = (r, e) => { e.stopPropagation(); setProductStatus(r.p.id, isShort(r.p) ? 'new' : 'shortlist'); bump(); };

  const exportCatalogue = () => {
    const out = list.map(({ p, v, calc: c }) => ({
      Vendor: v?.name || '', Product: p.name, Code: p.code || '', Category: p.category || '', 'Pcs per pack': c?.packQty ?? p.packQty ?? '',
      'MRP /pc': c?.mrpPc ?? '', 'Dealer price /pc': c?.dealerPc ?? '', 'Discount base': c?.basis ?? '',
      'Distributor disc %': c?.t.distPct ?? '', 'Additional disc %': c?.t.addlPct ?? '', 'Cash disc %': c?.t.cashPct ?? '',
      'Net price /pc': c?.net ?? '', 'GST %': c?.t.gstPct ?? '', 'GST in quoted price': c ? (c.gstIncluded ? 'Included' : 'Extra') : '',
      'Taxable /pc': c?.taxable ?? '', 'GST /pc': c?.gstAmt ?? '', 'Invoice /pc': c?.invoice ?? '', 'Freight /pc': c?.freight ?? '',
      'Landing incl GST /pc': c?.landingIncl ?? '', 'Landing ex GST /pc': c?.landingEx ?? '', 'Effective landing /pc': c?.cost ?? '',
      'Landing % of MRP': c?.pct.cost ?? '', 'Landing incl GST % of MRP': c?.pct.landingIncl ?? '',
      'Dealer discount % (on MRP)': c?.sellMode === 'mrp' ? c.t.dealerDiscPct : '', 'Our selling price /pc': c?.sellIncl ?? '',
      'GST payable on sale /pc': c?.gstPayable ?? '', 'True profit ₹ /pc': c?.marginAmt ?? '', 'True profit % on landing cost': c?.markupPct ?? '', 'True profit % of selling price (ex-GST)': c?.marginPctOnSale ?? '',
      'Landing /pack': c ? c.cost * c.packQty : '', 'Status': p.status === 'final' ? 'Finalised' : p.status === 'shortlist' ? 'Shortlisted' : '', 'Order packs': p.orderPacks || '', Notes: p.notes || '',
    }));
    const ws = XLSX.utils.json_to_sheet(out); const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Catalogue'); XLSX.writeFile(wb, `sourcing-catalogue-${today()}.xlsx`);
  };

  const cols = [
    { key: 'p', label: '', hideOnMobile: true, render: r => <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <button title={isShort(r.p) ? 'Remove from shortlist' : 'Shortlist'} onClick={e => toggleShort(r, e)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: isShort(r.p) ? C.amber : C.muted, padding: 0 }}>{isShort(r.p) ? '★' : '☆'}</button>
      <Thumb refs={r.p.photos} />
    </div> },
    { key: 'name', label: 'Product', render: r => <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
      {mobile && <Thumb refs={r.p.photos} />}
      <div style={{ minWidth: 0, textAlign: 'left' }}>
        <div style={{ fontWeight: 600 }}>{r.p.name}{r.p.status === 'final' && <span style={{ marginLeft: 6 }}><Badge v="Final" color="green" /></span>}</div>
        <div style={{ fontSize: 11, color: C.sub }}>{r.v?.name || '—'}{r.p.code ? ` · ${r.p.code}` : ''}{r.p.category ? ` · ${r.p.category}` : ''}</div>
        {r.calc?.warnings.length > 0 && <div style={{ fontSize: 11, color: C.amber }}>⚠ {r.calc.warnings[0]}</div>}
        {!r.calc && <div style={{ fontSize: 11, color: C.red }}>No price entered</div>}
      </div></div> },
    { key: 'pack', label: 'Pack', align: 'right', render: r => `${r.p.packQty || 1} pcs` },
    { key: 'mrp', label: 'MRP /pc', align: 'right', render: r => r.calc && r.calc.mrpPc != null ? <div>{rs(r.calc.mrpPc)}{r.calc.mrpDerived && <div style={{ fontSize: 11, color: C.sub }}>{r.calc.t.mrpMultiple}× dealer</div>}</div> : '—' },
    { key: 'dealer', label: 'Dealer /pc', align: 'right', render: r => r.calc && r.calc.dealerPc != null ? <div>{rs(r.calc.dealerPc)}{r.calc.dealerDerived && <div style={{ fontSize: 11, color: C.sub }}>MRP − {r.calc.t.mrpDiscPct}%</div>}</div> : '—' },
    { key: 'cost', label: 'Landing /pc (incl. GST)', align: 'right', render: r => r.calc ? <div><b>{rs(r.calc.cost)}</b><div style={{ fontSize: 11, color: C.sub }}>ex-GST {rs(r.calc.landingEx)}</div></div> : '—' },
    { key: 'pm', label: '% of MRP', align: 'right', render: r => r.calc ? <div><b style={{ color: C.blue }}>{pc(r.calc.pct.cost)}</b><div style={{ fontSize: 11, color: C.sub }}>ex-GST {pc(r.calc.pct.landingEx)}</div></div> : '—' },
    { key: 'sell', label: 'Our sell /pc', align: 'right', render: r => r.calc && r.calc.needsMargin ? <span style={{ fontSize: 11, color: C.amber }}>enter margin</span> : r.calc && r.calc.sellIncl != null ? <div><b>{rs(r.calc.sellIncl)}</b><div style={{ fontSize: 11, color: C.sub }}>{r.calc.sellMode === 'mrp' ? `MRP − ${r.calc.t.dealerDiscPct}%` : r.calc.mrpPc != null ? `fixed margin ${r.calc.t.marginPct}%` : 'no MRP: target margin'}</div></div> : '—' },
    { key: 'mg', label: 'True profit', align: 'right', render: r => r.calc && r.calc.marginAmt != null ? <div><b style={{ color: r.calc.marginAmt < 0 ? C.red : C.green }}>{pc(r.calc.markupPct)}</b> · {rs(r.calc.marginAmt)}<div style={{ fontSize: 11, color: C.sub }}>{pc(r.calc.marginPctOnSale)} of selling price · after GST {rs(r.calc.gstPayable)}</div></div> : '—' },
  ];

  if (!state.sourcingVendors.length) return <EmptyState setModal={setModal} />;

  return <div>
    <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr 1fr' : 'repeat(4,1fr)', gap: 12, marginBottom: 14 }}>
      <StatCard label="Vendors" value={state.sourcingVendors.length} color={C.blue} />
      <StatCard label="Products" value={rows.length} sub={`${list.length} shown`} color={C.purple} />
      <StatCard label="Shortlisted" value={rows.filter(r => isShort(r.p)).length} sub={`${rows.filter(r => r.p.status === 'final').length} finalised`} color={C.amber} />
      <StatCard label="Avg landing / MRP" value={pc(avgLanding)} sub="of products shown" color={C.green} />
    </div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
      <div style={{ flex: '1 1 200px' }}><Inp value={q} onChange={setQ} placeholder="Search product, code, vendor…" /></div>
      <div style={{ flex: '0 1 170px' }}><Sel value={vendorF} onChange={setVendorF} placeholder="All vendors" options={state.sourcingVendors.map(v => ({ value: v.id, label: v.name }))} /></div>
      <div style={{ flex: '0 1 150px' }}><Sel value={cat} onChange={setCat} placeholder="All categories" options={cats} /></div>
      <div style={{ flex: '0 1 170px' }}><Sel value={sort} onChange={setSort} options={[{ value: 'recent', label: 'Newest first' }, { value: 'name', label: 'Name A–Z' }, { value: 'vendor', label: 'Vendor' }, { value: 'landing', label: 'Lowest landing % of MRP' }, { value: 'margin', label: 'Highest margin at MRP' }]} /></div>
      <Btn variant="secondary" onClick={() => setModal({ type: 'import' })}>⬆ Import Excel</Btn>
      <Btn variant="secondary" onClick={exportCatalogue} disabled={!list.length}>⬇ Export</Btn>
    </div>
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
      {[['all', 'All'], ['open', 'Not shortlisted'], ['short', 'Shortlisted'], ['final', 'Finalised']].map(([k, l]) => <Chip key={k} v={l} active={st === k} onClick={() => setSt(k)} />)}
    </div>
    <div style={{ ...cardBox, padding: mobile ? 10 : 6, overflowX: 'auto' }}>
      <CardTable mobile={mobile} rows={list.slice(0, limit)} keyFn={r => r.p.id} columns={cols} onRowClick={r => setModal({ type: 'detail', id: r.p.id })}
        emptyLabel={rows.length ? 'No products match these filters' : 'No products yet — add one or import an Excel price list'} />
      {list.length > limit && <div style={{ textAlign: 'center', padding: 12 }}><Btn variant="secondary" onClick={() => setLimit(l => l + 200)}>Show more ({list.length - limit} remaining)</Btn></div>}
    </div>
  </div>;
}

function EmptyState({ setModal }) {
  return <div style={{ ...cardBox, textAlign: 'center', padding: '48px 20px' }}>
    <div style={{ fontSize: 34 }}>🧭</div>
    <div style={{ fontSize: 15, fontWeight: 700, color: C.txt, margin: '8px 0 4px' }}>Start with a vendor</div>
    <div style={{ fontSize: 13, color: C.sub, maxWidth: 420, margin: '0 auto 14px' }}>Add each vendor you visited with their default discount, GST and freight terms. Then add (or import) their products and every price breakup is calculated for you.</div>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
      <Btn onClick={() => setModal({ type: 'vendor' })}>+ Add first vendor</Btn>
      <Btn variant="secondary" onClick={() => setModal({ type: 'import' })}>⬆ Import price lists / data</Btn>
    </div>
  </div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// PRICE BREAKDOWN (used in detail modal)
// ═════════════════════════════════════════════════════════════════════════════
const BASIS_LABEL = { mrp: 'MRP', dealer: 'Dealer price' };
function BreakdownTable({ c }) {
  const g = c.t.gstPct;
  const R = [];
  if (c.mrpPc != null) R.push({ l: 'MRP (incl. GST)', v: c.mrpPc, p: c.mrpPc, soft: true });
  if (c.dealerPc != null) R.push({ l: 'Dealer price', v: c.dealerPc, soft: true });
  R.push({ l: `Base for discounts — ${BASIS_LABEL[c.basis]}${c.gstIncluded ? ' (GST included)' : ' (GST extra)'}`, v: c.base, b: true });
  if (c.t.distPct) R.push({ l: `Distributor discount ${c.t.distPct}%`, v: -c.distAmt, neg: true });
  if (c.t.addlPct) R.push({ l: `Additional discount ${c.t.addlPct}%`, v: -c.addlAmt, neg: true });
  if (c.t.cashPct) R.push({ l: `Cash discount ${c.t.cashPct}%`, v: -c.cashAmt, neg: true });
  if (c.t.transDiscPct) R.push({ l: `Transport discount ${c.t.transDiscPct}%`, v: -c.transDiscAmt, neg: true });
  R.push({ l: 'Our purchase price after discounts (incl. GST)', v: c.invoice, b: true, top: true });
  R.push({ l: `of which GST ${g}% — our input credit`, v: c.gstIn, soft: true });
  if (c.freight) R.push({ l: `Transport charge we bear (${c.t.freightMode === 'pct' ? c.t.freightVal + '% of purchase price before GST' : c.t.freightMode === 'pc' ? '₹' + c.t.freightVal + ' per pc' : '₹' + c.t.freightVal + ' per pack'})`, v: c.freight, plus: true });
  R.push({ l: 'Landing cost (incl. GST)', v: c.landingIncl, key: true, top: true });
  if (c.sellIncl != null) {
    R.push({ l: c.sellMode === 'mrp' ? `Our selling price = MRP − dealer discount ${c.t.dealerDiscPct}% (₹${c.dealerDiscAmt.toFixed(2)})` : `Our selling price = landing cost + fixed margin ${c.t.marginPct}% on ${c.t.marginBase === 'sale' ? 'selling price (ex-GST)' : 'landing cost'}${c.impliedDiscPct != null ? ` (= ${c.impliedDiscPct.toFixed(1)}% off MRP)` : c.mrpPc == null ? ' — no MRP' : ''}`, v: c.sellIncl, key: true, gap: true });
    R.push({ l: `GST collected on the sale ${g}% (output, taken out of the selling price)`, v: c.gstOut, soft: true });
    R.push({ l: 'Less GST credit on our purchase (input)', v: c.gstIn, soft: true, neg: true });
    R.push({ l: 'GST payable to government (output − input) — part of our cost', v: c.gstPayable, plus: true, top: true });
    R.push({ l: 'True cost = landing cost + GST payable', v: c.trueCost, b: true });
    R.push({ l: `True profit (${pc(c.markupPct)} on landing cost · ${pc(c.marginPctOnSale)} of selling price ex-GST)`, v: Math.abs(c.marginAmt), key: true, plus: c.marginAmt >= 0, neg: c.marginAmt < 0 });
  }
  const td = { padding: '7px 10px', fontSize: 13, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
  return <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse' }}>
    <thead><tr style={{ borderBottom: `1.5px solid ${C.bdr}` }}>
      {['', '₹ per pc', '% of MRP', `₹ per pack (${c.packQty} pcs)`].map((h, i) => <th key={i} style={{ ...td, textAlign: i ? 'right' : 'left', fontSize: 11, color: C.sub, textTransform: 'uppercase', letterSpacing: .5 }}>{h}</th>)}
    </tr></thead>
    <tbody>{R.map((r, i) => {
      const pctv = r.p != null ? 100 : (c.mrpPc ? Math.abs(r.v) / c.mrpPc * 100 : null);
      const sign = r.neg ? '−' : r.plus ? '+' : '';
      const col = r.neg ? C.red : r.key ? C.blueBright : r.soft ? C.sub : C.txt;
      return <tr key={i} style={{ borderTop: r.top || r.gap ? `1px solid ${C.bdr}` : 'none', background: r.key ? C.blueSoft : 'transparent' }}>
        <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', fontWeight: r.b || r.key ? 700 : 400, color: r.soft ? C.sub : C.txt }}>{r.l}</td>
        <td style={{ ...td, fontWeight: r.b || r.key ? 700 : 400, color: col }}>{sign}{rs(Math.abs(r.v))}</td>
        <td style={{ ...td, color: col }}>{pctv == null ? '—' : sign + pctv.toFixed(1) + '%'}</td>
        <td style={{ ...td, color: col }}>{sign}{rs(Math.abs(r.v) * c.packQty)}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// PRODUCT DETAIL
// ═════════════════════════════════════════════════════════════════════════════
function ProductDetailModal({ id, S, bump, toast, mobile, setModal, onClose }) {
  const p = state.sourcingProducts.find(x => x.id === id);
  const [marginStr, setMarginStr] = useState(null);
  const [big, setBig] = useState(0);
  if (!p) return null;
  const v = vendorById(p.vendorId);
  // With an MRP the lever is the dealer discount; without one we fall back to a target margin.
  const key = computePrice(p, v, S)?.sellMode === 'mrp' ? 'dealerDiscPct' : 'marginPct';
  const live = marginStr != null && has(marginStr) ? { ...p, ov: { ...(p.ov || {}), [key]: num(marginStr) } } : p;
  const c = computePrice(live, v, S);
  const inh = resolveTerms({ ...p, ov: { ...(p.ov || {}), [key]: undefined } }, v, S);

  const patch = obj => { state.sourcingProducts = state.sourcingProducts.map(x => x.id === id ? { ...x, ...obj } : x); save.sourcingProducts(); bump(); };
  const commitMargin = val => {
    const ov = { ...(p.ov || {}) };
    if (has(val)) ov[key] = Number(val); else delete ov[key];
    patch({ ov }); setMarginStr(null);
  };
  const del = () => {
    if (!window.confirm(`Delete "${p.name}" from the catalogue?`)) return;
    dropPhotoRefs(p.photos || []);
    state.sourcingProducts = state.sourcingProducts.filter(x => x.id !== id); save.sourcingProducts(); bump(); onClose();
  };
  const photos = p.photos || [];
  const overridden = Object.keys(p.ov || {}).filter(k => has(p.ov[k]) && k !== 'marginPct' && k !== 'dealerDiscPct' && k !== 'gstPct');

  return <Modal title={p.name} onClose={onClose} width={860}>
    <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : '220px 1fr', gap: 18 }}>
      <div>
        {photos.length ? <>
          <img src={photoSrc(photos[big])} alt="" style={{ width: '100%', borderRadius: 8, border: `1px solid ${C.bdr}`, objectFit: 'cover', aspectRatio: '1' }} />
          {photos.length > 1 && <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>{photos.map((r, i) => <div key={r} style={{ outline: i === big ? `2px solid ${C.blue}` : 'none', borderRadius: 7 }}><Thumb refs={[r]} size={40} onClick={() => setBig(i)} /></div>)}</div>}
        </> : <div style={{ aspectRatio: '1', borderRadius: 8, border: `1px dashed ${C.bdr}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.muted, fontSize: 40 }}>📦</div>}
        <div style={{ marginTop: 12, fontSize: 12, color: C.sub, lineHeight: 1.7 }}>
          <div><b>Vendor:</b> {v?.name || '—'}</div>
          {p.code && <div><b>Code:</b> {p.code}</div>}
          {p.category && <div><b>Category:</b> {p.category}</div>}
          {p.group && <div><b>Compare group:</b> {p.group}</div>}
          <div><b>Std pack:</b> {p.packQty || 1} pcs</div>
          <div><b>Quoted per:</b> {p.quotedPer === 'pack' ? 'pack' : 'pc'}{p.mrp ? ` · MRP ${rs(p.mrp)}` : ''}{p.dealer ? ` · Dealer ${rs(p.dealer)}` : ''}</div>
          {overridden.length > 0 && <div style={{ color: C.amber }}>Product-specific terms: {overridden.join(', ')}</div>}
          {p.notes && <div style={{ marginTop: 6, color: C.txt }}>{p.notes}</div>}
        </div>
      </div>

      <div style={{ minWidth: 0 }}>
        {!c ? <div style={{ color: C.red, fontSize: 13 }}>No usable price entered. Edit the product and add an MRP or dealer price.</div> : <>
          {c.warnings.map((w, i) => <div key={i} style={{ background: C.amberSoft, color: C.amberBright, fontSize: 12, padding: '7px 10px', borderRadius: 7, marginBottom: 8 }}>⚠ {w}</div>)}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10, marginBottom: 14 }}>
            <StatCard label="Landing cost (incl. GST)" value={rs(c.landingIncl)} sub={`${pc(c.pct.landingIncl)} of MRP · ${rs(c.landingIncl * c.packQty)}/pack`} color={C.blue} />
            <StatCard label="GST payable on sale" value={rs(c.gstPayable)} sub={c.gstOut != null ? `out ${rs(c.gstOut)} − in ${rs(c.gstIn)}` : ''} color={C.purple} />
            <StatCard label="Our selling price" value={rs(c.sellIncl)} sub={c.marginAmt != null ? `true profit ${rs(c.marginAmt)} · ${pc(c.markupPct)} on cost` : ''} color={c.marginAmt < 0 ? C.red : C.green} />
          </div>

          <div style={{ ...cardBox, padding: 12, marginBottom: 14, display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ width: 150 }}><Inp label={c.sellMode === 'mrp' ? 'Dealer discount % (off MRP)' : `Fixed margin % (on ${c.t.marginBase === 'sale' ? 'selling price' : 'landing cost'})`} type="number" value={marginStr ?? (c.sellMode === 'mrp' ? String(c.t.dealerDiscPct) : c.t.marginSet ? String(c.t.marginPct) : '')} onChange={setMarginStr}
              onKeyDown={e => { if (e.key === 'Enter') commitMargin(marginStr); }} /></div>
            <Btn size="sm" onClick={() => commitMargin(marginStr)} disabled={marginStr == null}>Apply</Btn>
            {has(p.ov?.[key]) && <Btn size="sm" variant="ghost" onClick={() => commitMargin('')}>Reset to default ({c.sellMode === 'mrp' ? inh.dealerDiscPct + '%' : inh.marginSet ? inh.marginPct + '%' : 'none'})</Btn>}
            <div style={{ fontSize: 12, color: C.sub, flex: 1, minWidth: 200 }}>
              {c.sellMode === 'mrp'
                ? <>Our selling price <b>{rs(c.sellIncl)}</b> = MRP {rs(c.mrpPc)} − dealer discount {rs(c.dealerDiscAmt)}. After GST payable of {rs(c.gstPayable)}, true profit is <b style={{ color: c.marginAmt < 0 ? C.red : C.green }}>{rs(c.marginAmt)}</b>/pc = <b>{pc(c.markupPct)}</b> on landing cost, <b>{pc(c.marginPctOnSale)}</b> of selling price (ex-GST).</>
                : c.needsMargin ? <>This vendor sells from a fixed margin, but none is entered yet — enter one here (or for the whole vendor on its Price Sheet) to see the selling price and profit.</>
                : <>{c.mrpPc != null ? 'This vendor\'s price is built from a fixed margin' : 'No MRP, so the price is built from a fixed margin'}: selling price <b>{rs(c.sellIncl)}</b>{c.impliedDiscPct != null ? <> (= {pc(c.impliedDiscPct)} off MRP)</> : ''}, true profit <b>{rs(c.marginAmt)}</b>/pc = <b>{pc(c.markupPct)}</b> on landing cost.</>}
            </div>
          </div>

          <BreakdownTable c={c} />

          {c.sellMode === 'mrp' ? <>
            <div style={{ marginTop: 16, fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5, marginBottom: 6 }}>If we change the dealer discount</div>
            <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead><tr style={{ borderBottom: `1.5px solid ${C.bdr}` }}>{['Dealer discount', 'Our selling price', 'GST payable', 'True profit /pc', '% on landing cost', '% of selling price', 'Profit /pack'].map((h, i) => <th key={h} style={{ textAlign: i ? 'right' : 'left', padding: '6px 8px', color: C.sub, fontSize: 11, textTransform: 'uppercase' }}>{h}</th>)}</tr></thead>
              <tbody>{[20, 25, 30, 35, 40, 45, 50, 55, 60].map(d => {
                const x = sellAtDealerDisc(c, d); if (!x) return null; const cur = Math.abs(d - c.t.dealerDiscPct) < 1e-9; const loss = x.profit < 0;
                return <tr key={d} onClick={() => commitMargin(String(d))} style={{ cursor: 'pointer', borderBottom: `1px solid ${C.bdr}`, background: cur ? C.blueSoft : 'transparent' }}>
                  <td style={{ padding: '6px 8px', fontWeight: 700 }}>{d}%</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{rs(x.sellIncl)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', color: C.sub }}>{rs(x.gstPayable)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', color: loss ? C.red : C.txt }}>{rs(x.profit)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', color: loss ? C.red : C.txt }}>{pc(x.onCost)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', color: loss ? C.red : C.txt }}>{pc(x.onSale)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{rs(x.profit * c.packQty)}</td>
                </tr>;
              })}</tbody>
            </table></div>
            <div style={{ fontSize: 11, color: C.muted, marginTop: 4 }}>Click a row to use that dealer discount for this product. Red = true profit is negative.</div>
          </> : <>
            <div style={{ marginTop: 16, fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5, marginBottom: 6 }}>If we change the fixed margin</div>
            <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead><tr style={{ borderBottom: `1.5px solid ${C.bdr}` }}>{['Margin', 'Selling price', 'Profit /pc', 'Profit /pack'].map((h, i) => <th key={h} style={{ textAlign: i ? 'right' : 'left', padding: '6px 8px', color: C.sub, fontSize: 11, textTransform: 'uppercase' }}>{h}</th>)}</tr></thead>
              <tbody>{[10, 15, 20, 25, 30, 35, 40].map(m => {
                const x = sellAtMargin(c, m); if (!x) return null; const cur = c.t.marginSet && Math.abs(m - c.t.marginPct) < 1e-9;
                return <tr key={m} onClick={() => commitMargin(String(m))} style={{ cursor: 'pointer', borderBottom: `1px solid ${C.bdr}`, background: cur ? C.blueSoft : 'transparent' }}>
                  <td style={{ padding: '6px 8px', fontWeight: 700 }}>{m}%</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{rs(x.sellIncl)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{rs(x.marginAmt)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{rs(x.marginAmt * c.packQty)}</td>
                </tr>;
              })}</tbody>
            </table></div>
          </>}
        </>}

        <div style={{ ...cardBox, marginTop: 16, display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div style={{ width: 170 }}><Sel label="Status" value={p.status || 'new'} onChange={s => patch({ status: s })}
            options={[{ value: 'new', label: 'Not shortlisted' }, { value: 'shortlist', label: '★ Shortlisted' }, { value: 'final', label: '✔ Finalised to order' }]} /></div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}><Label>{`Order qty (packs of ${p.packQty || 1})`}</Label>
            <QtyInput width={130} value={p.orderPacks} onCommit={n => patch({ orderPacks: n, status: (p.status || 'new') === 'new' && n > 0 ? 'shortlist' : p.status })} /></div>
          {c && p.orderPacks > 0 && <div style={{ fontSize: 12, color: C.sub }}>= {(p.orderPacks * c.packQty).toLocaleString('en-IN')} pcs · pay <b style={{ color: C.txt }}>{rs0(c.landingIncl * c.packQty * p.orderPacks)}</b></div>}
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 16, justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Btn variant="danger" onClick={del}>Delete</Btn>
          <Btn onClick={() => setModal({ type: 'product', product: p })}>✎ Edit product</Btn>
        </div>
      </div>
    </div>
  </Modal>;
}

// ═════════════════════════════════════════════════════════════════════════════
// TERMS FIELDS (shared by vendor + product forms)
// ═════════════════════════════════════════════════════════════════════════════
function TermsFields({ terms, set, inh, level }) {
  const parent = level === 'product' ? 'vendor default' : 'default';
  const ph = k => String(inh[k]);
  const N = (key, label) => <Inp label={label} type="number" value={terms[key] ?? ''} onChange={x => set(key, x)} placeholder={ph(key)} />;
  const inheritLabel = lab => `${level === 'product' ? 'Vendor default' : 'Default'} — ${lab}`;
  const basisName = { auto: 'dealer price if given, else MRP', mrp: 'MRP', dealer: 'dealer price' }[inh.basis];
  const gstName = { auto: 'auto', incl: 'included in price', excl: 'extra on top' }[inh.gstIncl];
  const frName = { none: 'none', pct: `${inh.freightVal}% of taxable`, pc: `₹${inh.freightVal}/pc`, pack: `₹${inh.freightVal}/pack` }[inh.freightMode];
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
    <div style={{ fontSize: 11, color: C.muted }}>Leave a box empty to use the {parent} (shown faded).</div>
    <Grid2>
      <Sel label="Discounts are given on" value={terms.basis || ''} onChange={x => set('basis', x)} placeholder={inheritLabel(basisName)}
        options={[{ value: 'mrp', label: 'MRP' }, { value: 'dealer', label: 'Dealer price' }]} />
      <Sel label="GST in the quoted price" value={terms.gstIncl || ''} onChange={x => set('gstIncl', x)} placeholder={inheritLabel(gstName === 'auto' ? 'auto: MRP incl., dealer excl.' : gstName)}
        options={[{ value: 'incl', label: 'Included in price' }, { value: 'excl', label: 'Extra on top' }]} />
    </Grid2>
    <Grid2>{N('mrpDiscPct', 'Dealer price = MRP less %  (lists with only an MRP)')}{N('mrpMultiple', 'MRP = dealer price ×  (lists with no MRP)')}</Grid2>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 12 }}>
      {N('distPct', 'Distributor disc %')}{N('addlPct', 'Additional / scheme %')}{N('cashPct', 'Cash disc %')}{N('transDiscPct', 'Transport disc %')}{N('gstPct', 'GST %')}
    </div>
    <div style={{ maxWidth: 360 }}><Sel label="Discounts are taken" value={terms.discMode || ''} onChange={x => set('discMode', x)} placeholder={inheritLabel(inh.discMode === 'flat' ? 'each on the list price' : 'one after another')}
      options={[{ value: 'seq', label: 'One after another (each on the reduced price)' }, { value: 'flat', label: 'Each on the list price' }]} /></div>
    <Grid2>
      <Sel label="Freight on us" value={terms.freightMode || ''} onChange={x => set('freightMode', x)} placeholder={inheritLabel(frName)}
        options={[{ value: 'none', label: 'No freight' }, { value: 'pct', label: '% of price before GST' }, { value: 'pc', label: '₹ per pc' }, { value: 'pack', label: '₹ per pack' }]} />
      <Inp label={`Freight value ${terms.freightMode === 'pct' || (!terms.freightMode && inh.freightMode === 'pct') ? '(%)' : '(₹)'}`} type="number" value={terms.freightVal ?? ''} onChange={x => set('freightVal', x)} placeholder={ph('freightVal')} />
    </Grid2>
    <Grid2>
      <Sel label="Our selling price is worked out from" value={terms.sellMethod || ''} onChange={x => set('sellMethod', x)} placeholder={inheritLabel(inh.sellMethod === 'margin' ? 'a fixed margin' : 'MRP less dealer discount')}
        options={[{ value: 'mrp', label: 'MRP less the dealer discount we give' }, { value: 'margin', label: 'A fixed margin over landing cost (dealer price does not track MRP)' }]} />
      <Sel label="Fixed margin is a % of" value={terms.marginBase || ''} onChange={x => set('marginBase', x)} placeholder={inheritLabel(inh.marginBase === 'sale' ? 'selling price (ex-GST)' : 'landing cost')}
        options={[{ value: 'cost', label: 'Landing cost' }, { value: 'sale', label: 'Selling price (ex-GST)' }]} />
      {N('dealerDiscPct', 'Dealer discount % off MRP (when selling from MRP)')}{N('marginPct', 'Fixed margin %  (also used for items with no MRP)')}
    </Grid2>
  </div>;
}
const cleanTerms = terms => {
  const out = {};
  for (const k of TERM_KEYS) {
    const v = terms[k]; if (!has(v)) continue;
    out[k] = ['basis', 'gstIncl', 'freightMode', 'discMode', 'landingGst', 'sellMethod', 'marginBase'].includes(k) ? v : Number(v);
  }
  return out;
};
const termsToForm = t => Object.fromEntries(Object.entries(t || {}).map(([k, v]) => [k, has(v) ? String(v) : '']));

// ═════════════════════════════════════════════════════════════════════════════
// PRODUCT FORM
// ═════════════════════════════════════════════════════════════════════════════
function ProductModal({ init, vendorId, S, bump, toast, mobile, setModal, onClose }) {
  const blank = { vendorId: vendorId || init?.vendorId || state.sourcingVendors[0]?.id || '', name: '', code: '', category: '', group: '', size: '', packQty: '1', quotedPer: 'pc', mrp: '', dealer: '', notes: '', photos: [], ov: {} };
  const [f, setF] = useState(() => init ? { ...blank, ...init, packQty: String(init.packQty ?? 1), size: has(init.size) ? String(init.size) : '', mrp: has(init.mrp) ? String(init.mrp) : '', dealer: has(init.dealer) ? String(init.dealer) : '', ov: termsToForm(init.ov), photos: [...(init.photos || [])] } : blank);
  const [busy, setBusy] = useState(false);
  const [showTerms, setShowTerms] = useState(() => !!init && Object.keys(init.ov || {}).some(k => has(init.ov[k])));
  const added = useRef([]);           // photos uploaded in this session (cleaned up if cancelled)
  const keyRef = useRef(init?.id || nid('P'));
  const fileRef = useRef(null);
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));
  const setOv = (k, v) => setF(x => ({ ...x, ov: { ...x.ov, [k]: v } }));

  const vendor = vendorById(f.vendorId);
  const inh = resolveTerms({}, vendor, S);
  const toProduct = () => ({ ...(init || {}), id: keyRef.current, vendorId: f.vendorId, name: f.name.trim(), code: f.code.trim(), category: f.category.trim(), group: (f.group || '').trim(), size: num(f.size) ?? undefined, packQty: Math.max(1, num(f.packQty) || 1), quotedPer: f.quotedPer, mrp: num(f.mrp), dealer: num(f.dealer), notes: f.notes.trim(), photos: f.photos, ov: cleanTerms(f.ov) });
  const preview = computePrice(toProduct(), vendor, S);

  const onFiles = async files => {
    setBusy(true);
    try {
      for (const file of Array.from(files)) {
        const ref = await addPhotoFile(file, keyRef.current);
        added.current.push(ref); setF(x => ({ ...x, photos: [...x.photos, ref] }));
      }
    } catch (e) { toast(e.message || 'Photo failed', 'error'); }
    setBusy(false); if (fileRef.current) fileRef.current.value = '';
  };
  const removePhoto = ref => setF(x => ({ ...x, photos: x.photos.filter(r => r !== ref) }));
  const closeAndClean = () => { const keep = new Set(f.photos); const orphan = added.current.filter(r => !keep.has(r)); if (orphan.length) dropPhotoRefs(orphan); onClose(); };

  const submit = next => {
    if (!f.vendorId) { toast('Choose a vendor', 'error'); return; }
    if (!f.name.trim()) { toast('Enter the product name', 'error'); return; }
    if (!has(num(f.mrp)) && !has(num(f.dealer))) { toast('Enter an MRP or a dealer price', 'error'); return; }
    const p = toProduct();
    if (init) {
      const removed = (init.photos || []).filter(r => !p.photos.includes(r)); if (removed.length) dropPhotoRefs(removed);
      state.sourcingProducts = state.sourcingProducts.map(x => x.id === init.id ? p : x);
    } else {
      state.sourcingProducts = [{ ...p, status: 'new', orderPacks: 0, createdAt: new Date().toISOString() }, ...state.sourcingProducts];
    }
    save.sourcingProducts(); bump();
    if (next) {
      added.current = []; keyRef.current = nid('P');
      setF(x => ({ ...blank, vendorId: x.vendorId, category: x.category, quotedPer: x.quotedPer, ov: x.ov, packQty: x.packQty }));
      toast('Saved — add the next one');
    } else { toast(init ? 'Product updated' : 'Product added'); onClose(); }
  };

  return <Modal title={init ? 'Edit product' : 'Add product'} onClose={closeAndClean} width={920}>
    <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : '1fr 330px', gap: 20 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
        <Sel label="Vendor" required value={f.vendorId} onChange={v => set('vendorId', v)} placeholder="Choose vendor" options={state.sourcingVendors.map(v => ({ value: v.id, label: v.name }))} />
        <Grid2>
          <Inp label="Product name" required value={f.name} onChange={v => set('name', v)} autoFocus placeholder="e.g. Steel Tiffin 3 Tier" />
          <Inp label="Item code / model" value={f.code} onChange={v => set('code', v)} />
        </Grid2>
        <Grid2>
          <ListInp label="Category" value={f.category} onChange={v => set('category', v)} options={[...new Set(state.sourcingProducts.map(p => (p.category || '').trim()).filter(Boolean))]} placeholder="e.g. Tiffin, Cookware" />
          <Inp label="Pcs per standard pack" required type="number" value={f.packQty} onChange={v => set('packQty', v)} hint="Orders are placed in packs" />
        </Grid2>
        <Inp label="Size / capacity (ml) — optional" type="number" value={f.size} onChange={v => set('size', v)} hint="Used by Match & Compare when the name doesn't show a size" />
        <ListInp label="Comparison group" value={f.group} onChange={v => set('group', v)} options={[...new Set(state.sourcingProducts.map(p => (p.group || '').trim()).filter(Boolean))].sort()} placeholder="e.g. Casserole 2000 ml (steel body) — same text on like-for-like items from different vendors" />
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 12 }}>
          <Inp label="MRP (₹)" type="number" value={f.mrp} onChange={v => set('mrp', v)} />
          <Inp label="Dealer price (₹)" type="number" value={f.dealer} onChange={v => set('dealer', v)} />
          <Sel label="Prices quoted per" value={f.quotedPer} onChange={v => set('quotedPer', v)} options={[{ value: 'pc', label: 'Piece' }, { value: 'pack', label: 'Standard pack' }]} />
        </div>
        <div>
          <Label>Photos</Label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
            {f.photos.map(r => <div key={r} style={{ position: 'relative' }}>
              <Thumb refs={[r]} size={64} />
              <button onClick={() => removePhoto(r)} title="Remove" style={{ position: 'absolute', top: -6, right: -6, width: 18, height: 18, borderRadius: 9, border: 'none', background: C.red, color: '#fff', fontSize: 11, cursor: 'pointer', lineHeight: 1 }}>×</button>
            </div>)}
            <button onClick={() => fileRef.current?.click()} disabled={busy} style={{ width: 64, height: 64, borderRadius: 7, border: `1.5px dashed ${C.bdrStrong}`, background: C.bg, color: C.sub, cursor: 'pointer', fontSize: 12 }}>{busy ? '…' : '+ Photo'}</button>
            <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={e => onFiles(e.target.files)} />
          </div>
        </div>
        <TextArea label="Notes" value={f.notes} onChange={v => set('notes', v)} rows={2} placeholder="Colour/size options, MOQ, scheme, quality remarks…" />
        <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 8 }}>
          <div onClick={() => setShowTerms(s => !s)} style={{ padding: '10px 14px', cursor: 'pointer', fontSize: 13, fontWeight: 700, color: C.txt, display: 'flex', justifyContent: 'space-between' }}>
            <span>Price terms for this product <span style={{ fontWeight: 400, color: C.sub }}>— only if different from {vendor?.name || 'the vendor'}</span></span><span>{showTerms ? '▾' : '▸'}</span>
          </div>
          {showTerms && <div style={{ padding: '0 14px 14px' }}><TermsFields terms={f.ov} set={setOv} inh={inh} level="product" /></div>}
        </div>
      </div>

      <div style={{ alignSelf: 'start', position: mobile ? 'static' : 'sticky', top: 70 }}>
        <div style={{ ...cardBox, background: C.bg }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5, marginBottom: 8 }}>Live price check</div>
          {!preview ? <div style={{ fontSize: 12.5, color: C.sub }}>Enter an MRP or dealer price to see the landing cost and selling price.</div> : <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {preview.warnings.map((w, i) => <div key={i} style={{ color: C.amberBright, fontSize: 12 }}>⚠ {w}</div>)}
            {[['Base (' + BASIS_LABEL[preview.basis] + ')', rs(preview.base)], ['Our purchase price (after discounts)', rs(preview.invoice)], ['Transport', rs(preview.freight)]].map(([l, v]) => <div key={l} style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: C.sub }}>{l}</span><span>{v}</span></div>)}
            <div style={{ borderTop: `1px solid ${C.bdr}`, paddingTop: 6, display: 'flex', justifyContent: 'space-between' }}><b>Landing cost (incl. GST)</b><b style={{ color: C.blue }}>{rs(preview.landingIncl)}</b></div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: C.sub }}>% of MRP</span><b>{pc(preview.pct.landingIncl)}</b></div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: C.sub }}>Per pack ({preview.packQty} pcs)</span><span>{rs(preview.landingIncl * preview.packQty)}</span></div>
            <div style={{ borderTop: `1px solid ${C.bdr}`, paddingTop: 6, display: 'flex', justifyContent: 'space-between' }}><b>{preview.sellMode === 'mrp' ? `Our price: MRP − ${preview.t.dealerDiscPct}%` : `Fixed margin ${preview.t.marginPct}%`}</b><b style={{ color: C.green }}>{rs(preview.sellIncl)}</b></div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ color: C.sub }}>True profit (after GST payable {rs(preview.gstPayable)})</span><span style={{ color: preview.marginAmt < 0 ? C.red : C.txt }}>{rs(preview.marginAmt)} ({pc(preview.markupPct)})</span></div>
          </div>}
          <div style={{ fontSize: 11, color: C.muted, marginTop: 10 }}>Terms in use — disc {inh.distPct}%{inh.addlPct ? ` + ${inh.addlPct}%` : ''}{inh.cashPct ? ` + cash ${inh.cashPct}%` : ''}, GST {inh.gstPct}% (from {vendor?.name || 'defaults'} unless overridden).</div>
        </div>
      </div>
    </div>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20, flexWrap: 'wrap' }}>
      <Btn variant="secondary" onClick={closeAndClean}>Cancel</Btn>
      {!init && <Btn variant="secondary" onClick={() => submit(true)} disabled={busy}>Save & add next</Btn>}
      <Btn onClick={() => submit(false)} disabled={busy}>{init ? 'Save changes' : 'Save product'}</Btn>
    </div>
  </Modal>;
}

// ═════════════════════════════════════════════════════════════════════════════
// VENDORS
// ═════════════════════════════════════════════════════════════════════════════
function termsSummary(v, S) {
  const t = resolveTerms({}, v, S);
  const parts = [`${t.basis === 'mrp' ? 'MRP' : t.basis === 'dealer' ? 'Dealer' : 'Dealer/MRP'}`];
  if (t.distPct) parts.push(`−${t.distPct}%`); if (t.addlPct) parts.push(`−${t.addlPct}%`); if (t.cashPct) parts.push(`cash −${t.cashPct}%`);
  parts.push(`GST ${t.gstPct}% ${t.gstIncl === 'incl' ? 'incl' : t.gstIncl === 'excl' ? 'extra' : ''}`.trim());
  if (t.freightMode !== 'none') parts.push(`freight ${t.freightMode === 'pct' ? t.freightVal + '%' : '₹' + t.freightVal + (t.freightMode === 'pc' ? '/pc' : '/pack')}`);
  return parts;
}

function VendorsTab({ rows, S, bump, toast, mobile, setModal, setVendorF, setTab, setNoteVendor }) {
  const del = v => {
    const n = state.sourcingProducts.filter(p => p.vendorId === v.id).length, nn = state.sourcingNotes.filter(x => x.vendorId === v.id).length;
    if (!window.confirm(`Delete ${v.name}${n || nn ? ` along with its ${n} product(s) and ${nn} note(s)` : ''}? This cannot be undone.`)) return;
    dropPhotoRefs(state.sourcingProducts.filter(p => p.vendorId === v.id).flatMap(p => p.photos || []));
    state.sourcingProducts = state.sourcingProducts.filter(p => p.vendorId !== v.id); save.sourcingProducts();
    state.sourcingNotes = state.sourcingNotes.filter(x => x.vendorId !== v.id); save.sourcingNotes();
    state.sourcingVendors = state.sourcingVendors.filter(x => x.id !== v.id); save.sourcingVendors(); bump();
  };
  if (!state.sourcingVendors.length) return <EmptyState setModal={setModal} />;
  return <div>
    <div style={{ marginBottom: 12 }}><Btn onClick={() => setModal({ type: 'vendor' })}>+ Add vendor</Btn></div>
    <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : 'repeat(auto-fill,minmax(380px,1fr))', gap: 14 }}>
      {[...state.sourcingVendors].sort((a, b) => a.name.localeCompare(b.name)).map(v => {
        const mine = rows.filter(r => r.p.vendorId === v.id);
        const notes = state.sourcingNotes.filter(n => n.vendorId === v.id).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        return <div key={v.id} style={cardBox}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 800, color: C.txt }}>{v.name}</div>
              <div style={{ fontSize: 12, color: C.sub }}>{[v.market, v.contact].filter(Boolean).join(' · ') || '—'}{v.visitDate ? ` · visited ${fmtD(v.visitDate)}` : ''}</div>
              {v.phone && <a href={`tel:${v.phone}`} style={{ fontSize: 12, color: C.blue, textDecoration: 'none' }}>📞 {v.phone}</a>}
              {v.supplies && <div style={{ fontSize: 12, color: C.sub, marginTop: 2 }}>Supplies: {v.supplies}</div>}
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
              <IconBtn title="Edit" onClick={() => setModal({ type: 'vendor', vendor: v })}>✎</IconBtn>
              <IconBtn title="Delete" color={C.red} onClick={() => del(v)}>🗑</IconBtn>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', margin: '10px 0' }}>{termsSummary(v, S).map((t, i) => <Badge key={i} v={t} color="gray" />)}</div>
          <div style={{ fontSize: 12, color: C.sub, lineHeight: 1.6 }}>
            {[v.minOrder ? `Min order ${rs0(v.minOrder)}` : '', v.lumpFreight ? `Lump freight ${rs0(v.lumpFreight)}` : '', has(v.advancePct) && Number(v.advancePct) < 100 ? `${v.advancePct}% advance` : '', v.paymentTerms].filter(Boolean).join(' · ')}
          </div>
          {notes[0] && <div style={{ marginTop: 8, padding: '8px 10px', background: C.bg, borderRadius: 7, fontSize: 12, color: C.sub }}>
            <b style={{ color: C.txt }}>{notes[0].tag}:</b> {notes[0].text.length > 110 ? notes[0].text.slice(0, 110) + '…' : notes[0].text}</div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <Btn size="sm" variant="secondary" onClick={() => { setVendorF(v.id); setTab('catalogue'); }}>{mine.length} product{mine.length === 1 ? '' : 's'} · {mine.filter(r => isShort(r.p)).length} ★</Btn>
            <Btn size="sm" variant="secondary" onClick={() => { setNoteVendor(v.id); setTab('notes'); }}>Notes ({notes.length})</Btn>
            <Btn size="sm" onClick={() => setModal({ type: 'product', vendorId: v.id })}>+ Product</Btn>
          </div>
        </div>;
      })}
    </div>
  </div>;
}

function VendorModal({ init, then, S, bump, toast, mobile, setModal, onClose }) {
  const [f, setF] = useState(() => ({ name: '', market: '', contact: '', phone: '', visitDate: today(), supplies: '', lumpFreight: '', minOrder: '', advancePct: '', paymentTerms: '', ...(init || {}), ...Object.fromEntries(['lumpFreight', 'minOrder', 'advancePct'].map(k => [k, has(init?.[k]) ? String(init[k]) : ''])) }));
  const [terms, setTerms] = useState(() => termsToForm(init?.terms));
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));
  const inh = resolveTerms({}, null, S);
  const submit = () => {
    if (!f.name.trim()) { toast('Enter the vendor name', 'error'); return; }
    const v = { ...(init || {}), id: init?.id || nid('V'), name: f.name.trim(), market: f.market.trim(), contact: f.contact.trim(), phone: f.phone.trim(), visitDate: f.visitDate, supplies: f.supplies.trim(), paymentTerms: f.paymentTerms.trim(), lumpFreight: num(f.lumpFreight), minOrder: num(f.minOrder), advancePct: num(f.advancePct), terms: cleanTerms(terms), createdAt: init?.createdAt || new Date().toISOString() };
    state.sourcingVendors = init ? state.sourcingVendors.map(x => x.id === init.id ? v : x) : [...state.sourcingVendors, v];
    save.sourcingVendors(); bump(); onClose();
    if (then === 'product') setTimeout(() => setModal({ type: 'product', vendorId: v.id }), 0);
    toast(init ? 'Vendor updated' : 'Vendor added');
  };
  return <Modal title={init ? 'Edit vendor' : 'Add vendor'} onClose={onClose} width={680}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Grid2>
        <Inp label="Vendor / company" required value={f.name} onChange={v => set('name', v)} autoFocus />
        <Inp label="Market / area" value={f.market} onChange={v => set('market', v)} placeholder="e.g. Sadar Bazar, Delhi" />
        <Inp label="Contact person" value={f.contact} onChange={v => set('contact', v)} />
        <Inp label="Phone" value={f.phone} onChange={v => set('phone', v)} />
        <Inp label="Visit date" type="date" value={f.visitDate} onChange={v => set('visitDate', v)} />
        <Inp label="Supplies" value={f.supplies} onChange={v => set('supplies', v)} placeholder="e.g. Steel utensils, plasticware" />
      </Grid2>
      <div style={{ fontSize: 12, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5, marginTop: 4 }}>Default price terms (apply to all this vendor's products)</div>
      <TermsFields terms={terms} set={(k, v) => setTerms(t => ({ ...t, [k]: v }))} inh={inh} level="vendor" />
      <div style={{ fontSize: 12, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5, marginTop: 4 }}>Order terms</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 12 }}>
        <Inp label="Min order value (₹)" type="number" value={f.minOrder} onChange={v => set('minOrder', v)} />
        <Inp label="Lump-sum freight (₹)" type="number" value={f.lumpFreight} onChange={v => set('lumpFreight', v)} hint="Once per consignment" />
        <Inp label="Advance at order (%)" type="number" value={f.advancePct} onChange={v => set('advancePct', v)} placeholder="100" />
      </div>
      <Inp label="Payment terms" value={f.paymentTerms} onChange={v => set('paymentTerms', v)} placeholder="e.g. 30 days credit after first order" />
    </div>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
      <Btn variant="secondary" onClick={onClose}>Cancel</Btn>
      <Btn onClick={submit}>{init ? 'Save changes' : then === 'product' ? 'Save & add product' : 'Save vendor'}</Btn>
    </div>
  </Modal>;
}

// ═════════════════════════════════════════════════════════════════════════════
// SHORTLIST & ORDER
// ═════════════════════════════════════════════════════════════════════════════
function PlanTab({ rows, S, bump, toast, mobile, setModal }) {
  const sl = rows.filter(r => isShort(r.p));
  const fin = sl.filter(r => r.p.status === 'final');
  const mkPlan = list => computePlan(list.filter(r => r.calc && r.p.orderPacks > 0).map(r => ({ product: r.p, vendor: r.v, calc: r.calc, packs: r.p.orderPacks })));
  const planS = mkPlan(sl), planF = mkPlan(fin);
  const gS = planS.grand, gF = planF.grand;
  const budget = num(S.budget) || 0;

  const setBudget = v => { state.sourcingSettings = { ...state.sourcingSettings, budget: num(v) ?? 0 }; save.sourcingSettings(); bump(); };
  const setPacks = (id, n) => { state.sourcingProducts = state.sourcingProducts.map(p => p.id === id ? { ...p, orderPacks: n } : p); save.sourcingProducts(); bump(); };
  const setStatus = (id, s) => { setProductStatus(id, s); bump(); };
  const finalizeVendor = vid => {
    const mine = sl.filter(r => r.p.vendorId === vid && r.p.status !== 'final');
    const ok = mine.filter(r => r.p.orderPacks > 0), skipped = mine.length - ok.length;
    state.sourcingProducts = state.sourcingProducts.map(p => ok.some(r => r.p.id === p.id) ? { ...p, status: 'final' } : p); save.sourcingProducts(); bump();
    toast(skipped ? `Finalised ${ok.length}; ${skipped} skipped (no quantity)` : `Finalised ${ok.length} product(s)`, skipped ? 'error' : 'success');
  };

  const vendorsInPlan = [...new Map(sl.map(r => [r.p.vendorId, r.v])).values()].filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  const grp = (plan, vid) => plan.groups.find(g => g.vendor?.id === vid);

  const poText = v => {
    const lines = fin.filter(r => r.p.vendorId === v.id && r.p.orderPacks > 0 && r.calc);
    if (!lines.length) { toast('No finalised lines for this vendor', 'error'); return; }
    const g = grp(planF, v.id);
    const body = lines.map((r, i) => `${i + 1}. ${r.p.name}${r.p.code ? ` [${r.p.code}]` : ''} — ${r.p.orderPacks} pack${r.p.orderPacks > 1 ? 's' : ''} × ${r.calc.packQty} pcs = ${r.p.orderPacks * r.calc.packQty} pcs @ ${rs(r.calc.net)}/pc${r.calc.gstIncluded ? ' (GST incl.)' : ` + ${r.calc.t.gstPct}% GST`}`).join('\n');
    const txt = `Order — ${v.name}\nDate: ${fmtD(today())}\n\n${body}\n\nTotal payable (incl. GST${g.freight || g.lump ? ' & freight' : ''}): ${rs0(g.payable)}${v.paymentTerms ? `\nPayment: ${v.paymentTerms}` : ''}`;
    navigator.clipboard?.writeText(txt).then(() => toast('Order text copied'), () => toast('Could not copy', 'error'));
  };

  const exportPlan = () => {
    const sheet1 = sl.map(({ p, v, calc: c }) => { const ln = c ? { pcs: (p.orderPacks || 0) * c.packQty, pay: c.landingIncl * c.packQty * (p.orderPacks || 0) } : { pcs: 0, pay: 0 }; return {
      Vendor: v?.name || '', Product: p.name, Code: p.code || '', Status: p.status === 'final' ? 'Finalised' : 'Shortlisted', 'Pcs per pack': c?.packQty ?? '', 'Order packs': p.orderPacks || 0, 'Order pcs': ln.pcs,
      'Net rate /pc': c?.net ?? '', 'GST %': c?.t.gstPct ?? '', 'Landing incl GST /pc': c?.landingIncl ?? '', 'Amount payable': ln.pay, 'Effective landing /pc': c?.cost ?? '', 'Sell ex GST /pc': c?.sellEx ?? '', 'Expected profit': c ? (c.marginAmt || 0) * ln.pcs : '' }; });
    const sheet2 = [...planS.groups.map(g => ({ g, kind: 'Shortlisted' })), ...planF.groups.map(g => ({ g, kind: 'Finalised' }))].map(({ g, kind }) => ({
      Vendor: g.vendor?.name || '', Scope: kind, Goods: Math.round(g.goods), 'Lump freight': g.lump, 'Total payable': Math.round(g.payable), 'Advance %': g.advPct, 'Pay at order': Math.round(g.advance), 'Balance later': Math.round(g.balance), 'Min order': g.mov || '', 'Below min order': g.belowMov ? 'YES' : '' }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet1), 'Lines'); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet2), 'By vendor');
    XLSX.writeFile(wb, `sourcing-order-plan-${today()}.xlsx`);
  };

  if (!sl.length) return <div style={{ ...cardBox, textAlign: 'center', padding: '40px 20px', color: C.sub, fontSize: 13 }}>
    <div style={{ fontSize: 30 }}>☆</div>Nothing shortlisted yet. Tap the ☆ next to a product in the Catalogue to shortlist it, then come back to set quantities and finalise.</div>;

  const metric = (label, a, b, opts = {}) => <tr style={{ borderTop: `1px solid ${C.bdr}`, fontWeight: opts.b ? 700 : 400 }}>
    <td style={{ padding: '8px 10px', fontSize: 13 }}>{label}</td>
    <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>{opts.raw ? a : rs0(a)}</td>
    <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13, fontVariantNumeric: 'tabular-nums', color: opts.b ? C.blueBright : C.txt }}>{opts.raw ? b : rs0(b)}</td></tr>;
  const overBudget = budget > 0 && gF.payable > budget;

  return <div>
    <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : '1.3fr 1fr', gap: 14, marginBottom: 16 }}>
      <div style={{ ...cardBox, padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><th style={{ padding: '10px', textAlign: 'left', fontSize: 11, color: C.sub, textTransform: 'uppercase' }}>Fund requirement</th>
            <th style={{ padding: '10px', textAlign: 'right', fontSize: 11, color: C.sub, textTransform: 'uppercase' }}>Shortlisted</th>
            <th style={{ padding: '10px', textAlign: 'right', fontSize: 11, color: C.blueBright, textTransform: 'uppercase' }}>Finalised</th></tr></thead>
          <tbody>
            {metric('Products (with qty)', gS.skus, gF.skus, { raw: true })}
            {metric('Total pcs', gS.pcs.toLocaleString('en-IN'), gF.pcs.toLocaleString('en-IN'), { raw: true })}
            {metric('Goods value (ex-GST)', gS.taxable, gF.taxable)}
            {metric('+ GST', gS.gst, gF.gst)}
            {metric('+ Freight (per-product + lump-sum)', gS.freight + gS.lump, gF.freight + gF.lump)}
            {metric('Total payable', gS.payable, gF.payable, { b: true })}
            {metric('Pay at order (advance)', gS.advance, gF.advance)}
            {metric('Balance / on credit', gS.payable - gS.advance, gF.payable - gF.advance)}
            {metric('Expected sales (ex-GST)', gS.revenueEx, gF.revenueEx)}
            {metric('GST payable when sold (output − input)', gS.gstPayable, gF.gstPayable)}
            {metric('Expected true profit (after GST payable)', gS.margin, gF.margin)}
            {metric('Profit % of sales', gS.revenueEx ? pc(gS.margin / gS.revenueEx * 100) : '—', gF.revenueEx ? pc(gF.margin / gF.revenueEx * 100) : '—', { raw: true })}
          </tbody>
        </table>
      </div>
      <div style={{ ...cardBox, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}><Label>Funds available / budget (₹)</Label>
          <QtyInput width="100%" value={budget} onCommit={setBudget} />
          <span style={{ fontSize: 11, color: C.muted }}>Compared against the finalised order</span></div>
        {budget > 0 && <div style={{ padding: 12, borderRadius: 8, background: overBudget ? C.redSoft : C.greenSoft, color: overBudget ? C.redBright : C.greenBright }}>
          <div style={{ fontSize: 12, fontWeight: 700 }}>{overBudget ? 'OVER BUDGET BY' : 'WITHIN BUDGET — LEFT'}</div>
          <div style={{ fontSize: 22, fontWeight: 800 }}>{rs0(Math.abs(budget - gF.payable))}</div>
          <div style={{ fontSize: 12 }}>Finalised {rs0(gF.payable)} = {pc(gF.payable / budget * 100, 0)} of budget · shortlisted {rs0(gS.payable)} = {pc(gS.payable / budget * 100, 0)}</div>
        </div>}
        <div style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.6 }}>"Total payable" is cash out: invoice incl. GST plus freight. Expected profit is true profit: our selling price (MRP less the dealer discount) less landing cost and the GST payable on resale, less lump-sum freight. Quantities are in standard packs.</div>
        <Btn variant="secondary" onClick={exportPlan}>⬇ Export order plan (Excel)</Btn>
      </div>
    </div>

    {vendorsInPlan.map(v => {
      const lines = sl.filter(r => r.p.vendorId === v.id).sort((a, b) => a.p.name.localeCompare(b.p.name));
      const gs = grp(planS, v.id), gf = grp(planF, v.id);
      const cols = [
        { key: 'name', label: 'Product', render: r => <div style={{ display: 'flex', gap: 10, alignItems: 'center', textAlign: 'left' }}>
          <Thumb refs={r.p.photos} size={36} /><div><div style={{ fontWeight: 600 }}>{r.p.name}</div><div style={{ fontSize: 11, color: r.calc ? C.sub : C.red }}>{r.calc ? `${r.calc.packQty} pcs/pack${r.p.code ? ' · ' + r.p.code : ''}` : 'No price entered'}</div></div></div> },
        { key: 'rate', label: 'Cost / pack', align: 'right', render: r => r.calc ? <div>{rs(r.calc.landingIncl * r.calc.packQty)}<div style={{ fontSize: 11, color: C.sub }}>{rs(r.calc.landingIncl)}/pc incl GST</div></div> : '—' },
        { key: 'qty', label: 'Qty (packs)', align: 'right', render: r => <QtyInput value={r.p.orderPacks} onCommit={n => setPacks(r.p.id, n)} /> },
        { key: 'pcs', label: 'Pcs', align: 'right', render: r => r.calc ? ((r.p.orderPacks || 0) * r.calc.packQty).toLocaleString('en-IN') : '—' },
        { key: 'amt', label: 'Payable', align: 'right', render: r => r.calc && r.p.orderPacks > 0 ? <b>{rs0(r.calc.landingIncl * r.calc.packQty * r.p.orderPacks)}</b> : <span style={{ color: C.amber, fontSize: 11 }}>set qty</span> },
        { key: 'st', label: 'Status', render: r => <select value={r.p.status} onClick={e => e.stopPropagation()} onChange={e => setStatus(r.p.id, e.target.value)} style={{ padding: '5px 6px', borderRadius: 6, border: `1.5px solid ${r.p.status === 'final' ? C.green : C.bdr}`, fontSize: 12, fontFamily: 'inherit', background: r.p.status === 'final' ? C.greenSoft : C.surf }}>
          <option value="shortlist">★ Shortlisted</option><option value="final">✔ Finalised</option><option value="new">✕ Remove</option></select> },
      ];
      const foot = (label, g, strong) => g && <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 12.5, padding: '4px 0', fontWeight: strong ? 700 : 400, color: strong ? C.blueBright : C.sub }}>
        <span>{label}: goods {rs0(g.goods)}{g.lump ? ` + lump freight ${rs0(g.lump)}` : ''} = <b style={{ color: C.txt }}>{rs0(g.payable)}</b></span>
        <span>pay at order {rs0(g.advance)} ({g.advPct}%){g.balance > 0 ? ` · balance ${rs0(g.balance)}` : ''}</span></div>;
      const movBad = [gs, gf].find(g => g?.belowMov);
      return <div key={v.id} style={{ ...cardBox, marginBottom: 14, padding: mobile ? 12 : 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
          <div><span style={{ fontSize: 15, fontWeight: 800 }}>{v.name}</span> <span style={{ fontSize: 12, color: C.sub }}>{v.market}</span></div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Btn size="sm" variant="success" onClick={() => finalizeVendor(v.id)}>✔ Finalise all with qty</Btn>
            <Btn size="sm" variant="secondary" onClick={() => poText(v)}>Copy order text</Btn>
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}><CardTable mobile={mobile} rows={lines} keyFn={r => r.p.id} columns={cols} onRowClick={r => setModal({ type: 'detail', id: r.p.id })} /></div>
        <div style={{ borderTop: `1px solid ${C.bdr}`, marginTop: 8, paddingTop: 8 }}>
          {foot('Shortlisted', gs)}{foot('Finalised', gf, true)}
          {movBad && <div style={{ marginTop: 4, fontSize: 12, color: C.redBright, background: C.redSoft, padding: '6px 10px', borderRadius: 6 }}>⚠ Below {v.name}'s minimum order of {rs0(v.minOrder)} — {rs0(movBad.movShort)} short{movBad === gf ? ' (finalised order)' : ' (shortlist)'}.</div>}
        </div>
      </div>;
    })}
  </div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// VISIT NOTES
// ═════════════════════════════════════════════════════════════════════════════
function NotesTab({ S, bump, toast, mobile, noteVendor, setNoteVendor }) {
  const [f, setF] = useState({ vendorId: noteVendor || '', date: today(), tag: 'Pricing', text: '', followUp: '' });
  const [only, setOnly] = useState('all');
  useEffect(() => { if (noteVendor) setF(x => ({ ...x, vendorId: noteVendor })); }, [noteVendor]);
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));

  const add = () => {
    if (!f.vendorId) { toast('Choose a vendor', 'error'); return; }
    if (!f.text.trim()) { toast('Write the note', 'error'); return; }
    state.sourcingNotes = [{ id: nid('N'), vendorId: f.vendorId, date: f.date, tag: f.tag, text: f.text.trim(), followUp: f.followUp || '', done: false, createdAt: new Date().toISOString() }, ...state.sourcingNotes];
    save.sourcingNotes(); setF(x => ({ ...x, text: '', followUp: '' })); bump(); toast('Note saved');
  };
  const toggleDone = id => { state.sourcingNotes = state.sourcingNotes.map(n => n.id === id ? { ...n, done: !n.done } : n); save.sourcingNotes(); bump(); };
  const del = id => { if (!window.confirm('Delete this note?')) return; state.sourcingNotes = state.sourcingNotes.filter(n => n.id !== id); save.sourcingNotes(); bump(); };

  if (!state.sourcingVendors.length) return <div style={{ ...cardBox, textAlign: 'center', color: C.sub, fontSize: 13 }}>Add a vendor first, then record what you discussed with them.</div>;
  const list = state.sourcingNotes.filter(n => (!noteVendor || n.vendorId === noteVendor) && (only === 'all' || (only === 'fu' && n.followUp && !n.done)))
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));

  return <div>
    <div style={{ ...cardBox, marginBottom: 16 }}>
      <Grid2>
        <Sel label="Vendor" required value={f.vendorId} onChange={v => set('vendorId', v)} placeholder="Choose vendor" options={state.sourcingVendors.map(v => ({ value: v.id, label: v.name }))} />
        <Sel label="Topic" value={f.tag} onChange={v => set('tag', v)} options={NOTE_TAGS} />
        <Inp label="Date" type="date" value={f.date} onChange={v => set('date', v)} />
        <Inp label="Follow-up on (optional)" type="date" value={f.followUp} onChange={v => set('followUp', v)} />
      </Grid2>
      <div style={{ marginTop: 12 }}><TextArea label="What was discussed" value={f.text} onChange={v => set('text', v)} rows={3} placeholder="e.g. Will give extra 3% on 500+ packs. Freight to Raipur on party's account. Sample set to be couriered…" /></div>
      <div style={{ marginTop: 12 }}><Btn onClick={add}>+ Add note</Btn></div>
    </div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
      <div style={{ flex: '0 1 220px' }}><Sel value={noteVendor} onChange={setNoteVendor} placeholder="All vendors" options={state.sourcingVendors.map(v => ({ value: v.id, label: v.name }))} /></div>
      <Chip v="All" active={only === 'all'} onClick={() => setOnly('all')} />
      <Chip v="Open follow-ups" active={only === 'fu'} onClick={() => setOnly('fu')} color={C.amber} />
    </div>
    {list.length === 0 ? <div style={{ textAlign: 'center', color: C.sub, fontSize: 13, padding: 24 }}>No notes yet.</div> :
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>{list.map(n => {
        const v = vendorById(n.vendorId); const due = n.followUp && !n.done && n.followUp <= today();
        return <div key={n.id} style={{ ...cardBox, padding: 14, borderLeft: `3px solid ${n.followUp && !n.done ? C.amber : C.bdr}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <b style={{ fontSize: 13 }}>{v?.name || 'Unknown vendor'}</b><Badge v={n.tag} color={TAG_COLOR[n.tag] || 'gray'} /><span style={{ fontSize: 11, color: C.muted }}>{fmtD(n.date)}</span>
            </div>
            <IconBtn title="Delete" color={C.red} onClick={() => del(n.id)}>🗑</IconBtn>
          </div>
          <div style={{ fontSize: 13, color: C.txt, marginTop: 6, whiteSpace: 'pre-wrap' }}>{n.text}</div>
          {n.followUp && <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, fontSize: 12, color: n.done ? C.green : due ? C.red : C.amber, cursor: 'pointer' }}>
            <input type="checkbox" checked={!!n.done} onChange={() => toggleDone(n.id)} /> Follow-up {fmtD(n.followUp)}{n.done ? ' — done' : due ? ' — due' : ''}</label>}
        </div>;
      })}</div>}
  </div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// DEFAULTS
// ═════════════════════════════════════════════════════════════════════════════
function SettingsModal({ S, bump, toast, onClose }) {
  const [f, setF] = useState({ dealerDiscPct: String(S.dealerDiscPct ?? 0), marginPct: S.marginPct == null ? '' : String(S.marginPct), marginMode: S.marginMode, gstPct: String(S.gstPct), });
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));
  const submit = () => {
    state.sourcingSettings = { ...state.sourcingSettings, dealerDiscPct: num(f.dealerDiscPct) ?? 0, marginPct: num(f.marginPct), marginMode: f.marginMode, gstPct: num(f.gstPct) ?? DEFAULT_SETTINGS.gstPct };
    save.sourcingSettings(); bump(); toast('Defaults saved'); onClose();
  };
  return <Modal title="Sourcing defaults" onClose={onClose} width={520}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Grid2>
        <Inp label="Default dealer discount % off MRP" type="number" value={f.dealerDiscPct} onChange={v => set('dealerDiscPct', v)} hint="Our selling price = MRP − this. Vendors and items can override it" />
        <div />
        <Inp label="Fixed margin % (optional default)" type="number" value={f.marginPct} onChange={v => set('marginPct', v)} hint="Leave empty to enter the margin per vendor — nothing is assumed" />
        <Sel label="Fixed margin is a % of" value={f.marginMode} onChange={v => set('marginMode', v)} options={[{ value: 'markup', label: 'Landing cost' }, { value: 'onsale', label: 'Selling price (ex-GST)' }]} />
        <Inp label="Default GST %" type="number" value={f.gstPct} onChange={v => set('gstPct', v)} />
      </Grid2>
      <div style={{ fontSize: 12, color: C.sub, lineHeight: 1.6 }}>Our selling price = MRP − the dealer discount we give. Profit is what is left over the landing cost, shown both as % of landing cost and % of selling price. Vendors whose dealer price doesn't track the MRP (and items with no MRP) can instead use a fixed margin over landing cost. True profit always accounts for GST both ways: the GST inside our selling price (output) less the GST inside our purchase price (input) is paid to the government, so it counts as a cost. Changing these updates every product immediately.</div>
    </div>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}><Btn variant="secondary" onClick={onClose}>Cancel</Btn><Btn onClick={submit}>Save</Btn></div>
  </Modal>;
}

// ═════════════════════════════════════════════════════════════════════════════
// EXCEL / CSV IMPORT
// ═════════════════════════════════════════════════════════════════════════════
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const ALIASES = {
  name: ['name', 'product', 'productname', 'item', 'itemname', 'description', 'particulars', 'article', 'articlename'],
  code: ['code', 'sku', 'itemcode', 'model', 'modelno', 'articleno', 'artno', 'productcode'],
  category: ['category', 'cat', 'group', 'type', 'segment'],
  packQty: ['packqty', 'pack', 'pcsperpack', 'qtyperpack', 'stdpack', 'packsize', 'pcspack', 'innerqty', 'inner', 'masterqty', 'pcsbox', 'pcsperbox', 'qtybox'],
  mrp: ['mrp', 'maxretailprice', 'mrpincl', 'mrpinclgst'],
  dealer: ['dealer', 'dp', 'dealerprice', 'dealerrate', 'trade', 'tradeprice', 'rate', 'price', 'netrate', 'basicrate', 'distributorprice'],
  per: ['per', 'unit', 'priceper', 'uom', 'rateper'],
};
function mapHeaders(headers) {
  const map = {}; const used = new Set();
  for (const key of Object.keys(ALIASES)) {
    const hit = headers.find(h => !used.has(h) && ALIASES[key].includes(norm(h))) || headers.find(h => !used.has(h) && key !== 'per' && ALIASES[key].some(a => a.length > 3 && norm(h).includes(a)));
    if (hit) { map[key] = hit; used.add(hit); }
  }
  return map;
}

function ImportModal({ S, bump, toast, onClose }) {
  const [vendorId, setVendorId] = useState(state.sourcingVendors[0]?.id || '');
  const [parsed, setParsed] = useState(null);      // Excel: {map, items, total}
  const [bundle, setBundle] = useState(null);      // JSON: {vendors, products, notes} filtered to what is new
  const [photoB, setPhotoB] = useState(null);      // JSON photo bundle: {photos:{key:dataUrl}, targets:[[productId,key]], skipped}
  const [busy, setBusy] = useState('');
  const fileRef = useRef(null);

  const template = () => {
    const ws = XLSX.utils.json_to_sheet([{ Name: 'Steel Tiffin 3 Tier', Code: 'ST-3', Category: 'Tiffin', 'Pcs per pack': 12, MRP: 450, 'Dealer price': 240, 'Price per': 'pc' }]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Products'); XLSX.writeFile(wb, 'sourcing-import-template.xlsx');
  };
  const onFile = async file => {
    if (!file) return;
    setParsed(null); setBundle(null); setPhotoB(null);
    try {
      if (/\.json$/i.test(file.name)) {
        const b = JSON.parse(await file.text());
        if (b.photos && b.map && typeof b.photos === 'object') {          // a photo bundle: product id → picture
          const have = new Map(state.sourcingProducts.map(p => [p.id, p]));
          const targets = [], skipped = { has: 0, unknown: 0 };
          for (const [pid, key] of Object.entries(b.map)) {
            const p = have.get(pid);
            if (!p) skipped.unknown++; else if ((p.photos || []).length) skipped.has++; else if (b.photos[key]) targets.push([pid, key]);
          }
          setPhotoB({ photos: b.photos, targets, skipped, source: b.source, keys: new Set(targets.map(t => t[1])).size });
          return;
        }
        if (!Array.isArray(b.vendors) || !Array.isArray(b.products)) { toast('This JSON is not a sourcing data bundle', 'error'); return; }
        const haveV = new Map(state.sourcingVendors.map(v => [v.id, v])), haveP = new Map(state.sourcingProducts.map(p => [p.id, p])), haveN = new Set(state.sourcingNotes.map(n => n.id));
        const upd = new Set(b.updateVendors || []);            // vendors whose lists are being refreshed
        const bundleIds = new Set(b.products.map(p => p.id));
        // Old products of a refreshed vendor that the new list no longer has — dropped, unless you have already worked on them.
        const stale = state.sourcingProducts.filter(p => upd.has(p.vendorId) && !bundleIds.has(p.id) && p.status === 'new' && !(p.orderPacks > 0) && !(p.photos || []).length);
        setBundle({
          vendors: b.vendors.filter(v => !haveV.has(v.id)),
          vendorsUpd: b.vendors.filter(v => haveV.has(v.id) && upd.has(v.id)),
          products: b.products.filter(p => !haveP.has(p.id)),
          productsUpd: b.products.filter(p => haveP.has(p.id) && upd.has(p.vendorId)),
          stale: stale.map(p => p.id),
          notes: (b.notes || []).filter(n => !haveN.has(n.id)),
          notesUpd: (b.notes || []).filter(n => n.replace && haveN.has(n.id)),     // notes this list re-words (e.g. a question that is now answered)
          forceTerms: b.forceTerms || {},
          total: { vendors: b.vendors.length, products: b.products.length, notes: (b.notes || []).length }, source: b.source,
        });
        return;
      }
      const wb = XLSX.read(await file.arrayBuffer());
      const json = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      if (!json.length) { toast('The sheet is empty', 'error'); return; }
      const map = mapHeaders(Object.keys(json[0]));
      if (!map.name) { toast('Could not find a product-name column (try a header called "Name")', 'error'); return; }
      const items = json.map(r => {
        const per = String(r[map.per] || '').toLowerCase();
        return { name: String(r[map.name]).trim(), code: map.code ? String(r[map.code]).trim() : '', category: map.category ? String(r[map.category]).trim() : '', packQty: Math.max(1, num(r[map.packQty]) || 1), mrp: map.mrp ? num(r[map.mrp]) : null, dealer: map.dealer ? num(r[map.dealer]) : null, quotedPer: /pack|box|doz|set|ctn|carton/.test(per) ? 'pack' : 'pc' };
      }).filter(x => x.name && (x.mrp != null || x.dealer != null));
      setParsed({ map, items, total: json.length });
    } catch (e) { toast('Could not read that file', 'error'); }
  };
  const doPhotos = async () => {
    const keys = [...new Set(photoB.targets.map(t => t[1]))], refOf = {};
    try {
      if (supabase) {                                  // upload each picture once, a few at a time; the product keeps just the URL
        let done = 0;
        const queue = [...keys];
        const worker = async () => {
          while (queue.length) {
            const k = queue.shift();
            const blob = await (await fetch(photoB.photos[k])).blob();
            refOf[k] = await addPhotoFile(new File([blob], k + '.jpg', { type: 'image/jpeg' }), k);
            setBusy(`Uploading photos… ${++done} of ${keys.length}`);
          }
        };
        await Promise.all([worker(), worker(), worker(), worker(), worker()]);
      } else {                                         // no cloud sync: small copies kept in the browser, saved in one go
        setBusy('Saving photos…');
        const before = state.sourcingPhotos, next = { ...before };
        keys.forEach(k => { refOf[k] = 'loc:' + nid('PH'); next[refOf[k]] = photoB.photos[k]; });
        state.sourcingPhotos = next;
        if (!(await save.sourcingPhotos())) { state.sourcingPhotos = before; throw new Error('Browser storage is full — sign in with cloud sync to add this many photos'); }
      }
      const tgt = new Map(photoB.targets);
      state.sourcingProducts = state.sourcingProducts.map(p => tgt.has(p.id) && !(p.photos || []).length ? { ...p, photos: [refOf[tgt.get(p.id)]] } : p);
      save.sourcingProducts(); bump(); toast(`Added photos to ${tgt.size} products`); onClose();
    } catch (e) { toast(e.message || 'Could not add the photos', 'error'); }
    setBusy('');
  };
  const doImport = () => {
    if (photoB) { doPhotos(); return; }
    if (bundle) {
      const updV = new Map(bundle.vendorsUpd.map(v => [v.id, v]));
      // a refreshed vendor keeps everything you entered (its terms win over the bundle's)
      const applyForced = (id, terms) => { const t = { ...terms }; for (const [k, val] of Object.entries(bundle.forceTerms[id] || {})) { if (val == null) delete t[k]; else t[k] = val; } return t; };
      state.sourcingVendors = [...state.sourcingVendors.map(v => updV.has(v.id) ? { ...updV.get(v.id), ...v, terms: applyForced(v.id, { ...(updV.get(v.id).terms || {}), ...(v.terms || {}) }) } : v), ...bundle.vendors.map(v => ({ ...v, terms: applyForced(v.id, v.terms || {}) }))];
      save.sourcingVendors();
      const updP = new Map(bundle.productsUpd.map(p => [p.id, p])), gone = new Set(bundle.stale);
      state.sourcingProducts = [...bundle.products, ...state.sourcingProducts.filter(p => !gone.has(p.id)).map(p => {
        const n = updP.get(p.id); if (!n) return p;
        // list data comes from the bundle; your shortlist, quantity, photos, notes and own overrides stay
        return { ...p, name: n.name, code: n.code, category: n.category, group: n.group || p.group || '', packQty: n.packQty, mrp: n.mrp, dealer: n.dealer, ov: { ...(p.ov || {}), ...(n.ov || {}) } };
      })];
      save.sourcingProducts();
      if (bundle.notes.length || bundle.notesUpd.length) {
        const nu = new Map(bundle.notesUpd.map(n => [n.id, n]));
        state.sourcingNotes = [...bundle.notes, ...state.sourcingNotes.map(n => nu.has(n.id) ? { ...n, text: nu.get(n.id).text, followUp: nu.get(n.id).followUp || '', done: n.done || !nu.get(n.id).followUp } : n)]; save.sourcingNotes();
      }
      bump(); toast(`Imported: ${bundle.products.length} new, ${bundle.productsUpd.length} updated, ${bundle.stale.length} removed`); onClose(); return;
    }
    if (!vendorId) { toast('Choose a vendor', 'error'); return; }
    const now = new Date().toISOString();
    state.sourcingProducts = [...parsed.items.map(x => ({ ...x, id: nid('P'), vendorId, notes: '', photos: [], ov: {}, status: 'new', orderPacks: 0, createdAt: now })), ...state.sourcingProducts];
    save.sourcingProducts(); bump(); toast(`Imported ${parsed.items.length} products`); onClose();
  };
  const ready = photoB ? photoB.targets.length > 0 && !busy : bundle ? (bundle.products.length + bundle.vendors.length + bundle.notes.length + bundle.notesUpd.length + bundle.productsUpd.length + bundle.vendorsUpd.length) > 0 : !!parsed?.items.length;
  return <Modal title="Import price list" onClose={onClose} width={640}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ fontSize: 12.5, color: C.sub, lineHeight: 1.6 }}>
        <b>Excel / CSV</b> — first sheet, one product per row. Recognised columns: <b>Name</b>, Code, Category, <b>Pcs per pack</b>, <b>MRP</b>, <b>Dealer price</b>, Price per (pc / pack). Rows with no price are skipped. Discounts, GST and freight come from the vendor's terms.<br />
        <b>JSON</b> — a sourcing data bundle (vendors, products and notes), or a photo bundle (pictures for products already imported). Anything already imported is skipped, so it is safe to import twice.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}><Label>File (.xlsx, .xls, .csv or .json)</Label><input ref={fileRef} type="file" accept=".xlsx,.xls,.csv,.json" onChange={e => onFile(e.target.files[0])} style={{ fontSize: 13 }} /></div>
      {!bundle && !photoB && <Grid2>
        <Sel label="Import Excel rows into vendor" value={vendorId} onChange={setVendorId} placeholder="Choose vendor" options={state.sourcingVendors.map(v => ({ value: v.id, label: v.name }))} />
        <div style={{ alignSelf: 'end' }}><Btn size="sm" variant="ghost" onClick={template}>⬇ Download Excel template</Btn></div>
      </Grid2>}
      {photoB && <div style={{ ...cardBox, background: C.bg, fontSize: 13, lineHeight: 1.7 }}>
        <div><b>{photoB.keys}</b> pictures for <b>{photoB.targets.length}</b> products that have no photo yet.</div>
        {photoB.skipped.has > 0 && <div style={{ color: C.sub }}>{photoB.skipped.has} products already have a photo — left as they are.</div>}
        {photoB.skipped.unknown > 0 && <div style={{ color: C.amber }}>{photoB.skipped.unknown} pictures belong to products that are not in your catalogue yet — import the price-list data first.</div>}
        <div style={{ color: C.sub, fontSize: 12 }}>Taken from the vendors' own catalogues. Where a catalogue shows one picture for a whole range (most of Daacchi and Breeze), every model in that range gets the same picture — replace it with the exact one whenever you like.</div>
        {busy && <div style={{ color: C.blueBright, fontWeight: 600 }}>{busy}</div>}
      </div>}
      {bundle && <div style={{ ...cardBox, background: C.bg, fontSize: 13, lineHeight: 1.7 }}>
        <div><b>{bundle.vendors.length}</b> new vendors · <b>{bundle.products.length}</b> new products · <b>{bundle.notes.length}</b> new notes</div>
        {bundle.productsUpd.length > 0 && <div style={{ color: C.blueBright }}>{bundle.productsUpd.length} products already in your catalogue are refreshed from this list (name, serial no., category, pack, prices, GST %). Your shortlist, quantities, photos and notes are kept{bundle.vendorsUpd.length ? ', and so are the vendor terms you set' : ''}.</div>}
        {bundle.vendorsUpd.some(v => bundle.forceTerms[v.id]) && <div style={{ color: C.blueBright }}>Price terms given in this list are applied to: {bundle.vendorsUpd.filter(v => bundle.forceTerms[v.id]).map(v => v.name).join(', ')} (other terms you set stay).</div>}
        {bundle.stale.length > 0 && <div style={{ color: C.amber }}>{bundle.stale.length} older entries of the refreshed vendor are replaced by the new list (none of them were shortlisted or ordered).</div>}
        {(bundle.total.products - bundle.products.length - bundle.productsUpd.length) > 0 && <div style={{ color: C.sub }}>{bundle.total.products - bundle.products.length - bundle.productsUpd.length} products already in your catalogue are skipped.</div>}
        {bundle.vendors.length > 0 && <div style={{ color: C.sub }}>Vendors: {bundle.vendors.map(v => v.name).join(', ')}</div>}
        <div style={{ color: C.sub, fontSize: 12 }}>Source: {bundle.source || 'unknown'}. Prices are used as printed in the vendor's list — check each vendor's terms (GST included/extra, freight, discount) after importing.</div>
      </div>}
      {parsed && <div style={{ ...cardBox, background: C.bg }}>
        <div style={{ fontSize: 13, marginBottom: 6 }}><b>{parsed.items.length}</b> of {parsed.total} rows ready. Columns matched: {Object.entries(parsed.map).map(([k, h]) => `${k} ← "${h}"`).join(', ')}</div>
        <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
          <thead><tr>{['Name', 'Pack', 'MRP', 'Dealer', 'Per'].map(h => <th key={h} style={{ textAlign: 'left', padding: '4px 6px', color: C.sub }}>{h}</th>)}</tr></thead>
          <tbody>{parsed.items.slice(0, 6).map((x, i) => <tr key={i} style={{ borderTop: `1px solid ${C.bdr}` }}><td style={{ padding: '4px 6px' }}>{x.name}</td><td style={{ padding: '4px 6px' }}>{x.packQty}</td><td style={{ padding: '4px 6px' }}>{x.mrp ?? '—'}</td><td style={{ padding: '4px 6px' }}>{x.dealer ?? '—'}</td><td style={{ padding: '4px 6px' }}>{x.quotedPer}</td></tr>)}</tbody>
        </table></div>
      </div>}
    </div>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}><Btn variant="secondary" onClick={onClose}>Cancel</Btn><Btn onClick={doImport} disabled={!ready}>{photoB ? 'Add photos' : bundle ? 'Import everything' : `Import ${parsed ? parsed.items.length : ''} products`}</Btn></div>
  </Modal>;
}

// ═════════════════════════════════════════════════════════════════════════════
// COMPARE — same type of product, side by side across vendors
// ═════════════════════════════════════════════════════════════════════════════
// A product's `group` (e.g. "Casserole 2000 ml (steel body)") says which items
// are like-for-like. Within a group everything is brought to one basis — our
// effective landing cost per piece — so a GST-included list, a GST-extra list,
// a carton charge or a flat discount all compare fairly.
//
// "Unpriced" = a vendor that only quotes an MRP and has no discount set yet.
// Those can't be ranked, so instead we show the discount off MRP they would
// have to give to match the cheapest priced alternative.
const hasDiscount = c => c && (c.t.distPct || c.t.addlPct || c.t.cashPct || c.t.transDiscPct);
function buildCompare(rows, S, whatIf) {
  const groups = new Map();
  // A vendor is "MRP only" when (nearly) none of its products has a net price —
  // e.g. a list with an MRP column and no dealer rate. A vendor that merely
  // lacks a price on a few items is not, and the what-if discount skips it.
  const tot = new Map(), unp = new Map();
  for (const r of rows) if (r.p.group && r.calc) { tot.set(r.p.vendorId, (tot.get(r.p.vendorId) || 0) + 1); if (r.calc.basis === 'mrp' && !hasDiscount(r.calc)) unp.set(r.p.vendorId, (unp.get(r.p.vendorId) || 0) + 1); }
  const mrpOnlyIds = new Set([...tot.keys()].filter(v => (unp.get(v) || 0) / tot.get(v) >= 0.8));
  for (const r of rows) {
    const g = (r.p.group || '').trim(); if (!g || !r.calc) continue;
    let calc = r.calc, unpriced = false, assumed = false;
    if (calc.basis === 'mrp' && !hasDiscount(calc)) {
      if (whatIf > 0 && mrpOnlyIds.has(r.p.vendorId)) { calc = computePrice({ ...r.p, ov: { ...(r.p.ov || {}), distPct: whatIf } }, r.v, S); assumed = true; }
      else unpriced = true;
    }
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ ...r, calc, unpriced, assumed });
  }
  const out = [];
  for (const [g, items] of groups) {
    const priced = items.filter(i => !i.unpriced).sort((a, b) => a.calc.landingIncl - b.calc.landingIncl);
    const best = priced[0] || null;
    const bestByVendor = new Map();
    for (const i of priced) if (!bestByVendor.has(i.p.vendorId)) bestByVendor.set(i.p.vendorId, i);
    const vendorsPriced = bestByVendor.size;
    const need = i => best && i.calc.mrpPc ? 100 * (1 - best.calc.landingIncl / i.calc.mrpPc) : null;
    const unp = items.filter(i => i.unpriced).map(i => ({ ...i, need: need(i) })).sort((a, b) => (a.need ?? 1e9) - (b.need ?? 1e9));
    const worst = [...bestByVendor.values()].pop();
    out.push({ g, items, priced, unpriced: unp, best, bestByVendor, vendorsPriced, spread: vendorsPriced > 1 ? worst.calc.landingIncl / best.calc.landingIncl - 1 : 0, vendors: new Set(items.map(i => i.p.vendorId)) });
  }
  out.mrpOnlyIds = mrpOnlyIds;
  return out;
}
const needText = n => n == null ? 'no discount set' : n <= 0 ? 'cheaper even at MRP' : `needs ${pc(n, 0)} off MRP`;

function CompareTab({ rows, S, mobile, setModal }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState('');
  const [onlyContested, setOnlyContested] = useState(true);
  const [sort, setSort] = useState('name');
  const [whatIf, setWhatIf] = useState('');
  const wi = num(whatIf) || 0;
  const all = buildCompare(rows, S, wi);
  const vendors = state.sourcingVendors.filter(v => all.some(g => g.vendors.has(v.id))).sort((a, b) => a.name.localeCompare(b.name));
  const mrpOnly = vendors.filter(v => all.mrpOnlyIds.has(v.id));

  if (!all.length) return <div style={{ ...cardBox, textAlign: 'center', padding: '40px 20px', color: C.sub, fontSize: 13, lineHeight: 1.7 }}>
    <div style={{ fontSize: 30 }}>⚖️</div>
    Nothing to compare yet. Give products the same <b>comparison group</b> (e.g. "Casserole 2000 ml") across different vendors — in the product form — or import a data bundle that already has groups.<br />
    <div style={{ marginTop: 12 }}><Btn variant="secondary" onClick={() => setModal({ type: 'import' })}>⬆ Import data</Btn></div></div>;

  // ── detail view of one group ──
  const cur = all.find(x => x.g === sel);
  if (cur) {
    const best = cur.best;
    const cols = [
      { key: 'v', label: 'Vendor', render: i => <b>{i.v?.name || '—'}</b> },
      { key: 'n', label: 'Product', render: i => <div style={{ textAlign: 'left' }}>{i.p.name}{i.p.code ? <span style={{ color: C.muted }}> · {i.p.code}</span> : ''}{i.assumed && <div style={{ fontSize: 11, color: C.amber }}>at assumed {wi}% off MRP</div>}</div> },
      { key: 'pk', label: 'Pack', align: 'right', render: i => `${i.calc.packQty} pcs` },
      { key: 'mrp', label: 'MRP', align: 'right', render: i => rs(i.calc.mrpPc) },
      { key: 'lp', label: 'Listed price', align: 'right', render: i => i.calc.dealerPc != null ? <div>{rs(i.calc.dealerPc)}<div style={{ fontSize: 11, color: C.sub }}>{i.calc.gstIncluded ? 'GST incl.' : `+${i.calc.t.gstPct}% GST`}</div></div> : '—' },
      { key: 'c', label: 'Landing /pc (incl. GST)', align: 'right', render: i => i.unpriced ? <span style={{ color: C.amber, fontSize: 12 }}>MRP only</span> : <div><b>{rs(i.calc.landingIncl)}</b><div style={{ fontSize: 11, color: C.sub }}>{pc(i.calc.pct.landingIncl)} of MRP</div></div> },
      { key: 'vs', label: 'vs cheapest', align: 'right', render: i => i.unpriced ? <span style={{ fontSize: 12, color: i.need != null && i.need > 60 ? C.red : i.need != null && i.need <= 0 ? C.green : C.amber }}>{needText(i.need)}</span>
        : i === best ? <Badge v="Cheapest" color="green" /> : <span style={{ color: C.red, fontWeight: 600 }}>+{((i.calc.landingIncl / best.calc.landingIncl - 1) * 100).toFixed(0)}%</span> },
      { key: 'm', label: 'Margin at MRP', align: 'right', render: i => i.unpriced ? '—' : <div>{pc(i.calc.marginAtMrpExPct)}<div style={{ fontSize: 11, color: C.sub }}>{rs(i.calc.marginAtMrpEx)}/pc</div></div> },
      { key: 'pp', label: 'Cost / pack', align: 'right', render: i => i.unpriced ? '—' : rs0(i.calc.landingIncl * i.calc.packQty) },
      { key: 'st', label: '', render: i => <span style={{ fontSize: 16, color: isShort(i.p) ? C.amber : C.muted }}>{isShort(i.p) ? '★' : ''}</span> },
    ];
    const list = [...cur.priced, ...cur.unpriced];
    return <div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <Btn size="sm" variant="secondary" onClick={() => setSel('')}>← All groups</Btn>
        <div style={{ fontSize: 16, fontWeight: 800 }}>{cur.g}</div>
        <span style={{ fontSize: 12, color: C.sub }}>{cur.items.length} items · {cur.vendors.size} vendors</span>
      </div>
      {best && <div style={{ ...cardBox, marginBottom: 12, background: C.greenSoft, borderColor: C.green + '55', fontSize: 13 }}>
        Cheapest here: <b>{best.v?.name}</b> — {best.p.name} at <b>{rs(best.calc.landingIncl)}</b>/pc ({pc(best.calc.pct.landingIncl)} of MRP, <b>{pc(best.calc.marginAtMrpExPct)}</b> margin if sold at MRP).
        {cur.vendorsPriced > 1 && <> Best-to-worst vendor spread: <b>{pc(cur.spread * 100, 0)}</b>.</>}
      </div>}
      <div style={{ ...cardBox, padding: mobile ? 10 : 6, overflowX: 'auto' }}>
        <CardTable mobile={mobile} rows={list} keyFn={i => i.p.id} columns={cols} onRowClick={i => setModal({ type: 'detail', id: i.p.id })}
          rowStyle={i => i === best ? { background: C.greenSoft } : i.unpriced ? { background: '#FAFAFA', opacity: .85 } : null} />
      </div>
      <div style={{ fontSize: 11.5, color: C.muted, marginTop: 8 }}>"Our landing" includes GST: our purchase price after discounts plus the transport we bear{S.itc === false ? '' : ' (GST input credit claimed)'}; "needs … off MRP" is the discount a MRP-only vendor would have to give to match the cheapest priced item. Tap a row for the full price breakup.</div>
    </div>;
  }

  // ── overview matrix ──
  let list = all.filter(g => (!onlyContested || g.vendorsPriced >= 2 || (g.vendorsPriced >= 1 && g.unpriced.length)) && (!q || g.g.toLowerCase().includes(q.toLowerCase())));
  list = [...list].sort(sort === 'spread' ? (a, b) => b.spread - a.spread : (a, b) => a.g.localeCompare(b.g));

  // vendor scorecard over contested groups (2+ priced vendors)
  const contested = all.filter(g => g.vendorsPriced >= 2);
  const score = vendors.map(v => {
    let played = 0, wins = 0, prem = 0;
    for (const g of contested) { const mine = g.bestByVendor.get(v.id); if (!mine) continue; played++; if (g.best.p.vendorId === v.id) wins++; prem += mine.calc.landingIncl / g.best.calc.landingIncl - 1; }
    const pcts = rows.filter(r => r.p.vendorId === v.id && r.calc && !(r.calc.basis === 'mrp' && !hasDiscount(r.calc)) && r.calc.pct.landingIncl != null).map(r => r.calc.pct.landingIncl).sort((a, b) => a - b);
    return { v, played, wins, prem: played ? prem / played * 100 : null, med: pcts.length ? pcts[Math.floor(pcts.length / 2)] : null, n: pcts.length };
  });

  return <div>
    <div style={{ ...cardBox, marginBottom: 14, padding: 0, overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 520 }}>
        <thead><tr>{['Vendor', 'Groups compared', 'Cheapest in', 'Avg. above cheapest', 'Median landing / MRP'].map((h, i) => <th key={h} style={{ padding: '10px', textAlign: i ? 'right' : 'left', fontSize: 11, color: C.sub, textTransform: 'uppercase', letterSpacing: .4 }}>{h}</th>)}</tr></thead>
        <tbody>{score.map(s => <tr key={s.v.id} style={{ borderTop: `1px solid ${C.bdr}` }}>
          <td style={{ padding: '8px 10px', fontWeight: 700, fontSize: 13 }}>{s.v.name}{mrpOnly.includes(s.v) && <span style={{ marginLeft: 6 }}><Badge v="MRP only" color="amber" /></span>}</td>
          <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13 }}>{s.played || '—'}</td>
          <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13, color: s.wins ? C.green : C.sub, fontWeight: s.wins ? 700 : 400 }}>{s.played ? `${s.wins} of ${s.played}` : '—'}</td>
          <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13 }}>{s.prem != null ? pc(s.prem, 0) : '—'}</td>
          <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13 }}>{s.med != null ? `${pc(s.med)} (${s.n})` : <span style={{ color: C.muted }}>no dealer price</span>}</td>
        </tr>)}</tbody>
      </table>
    </div>

    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 10 }}>
      <div style={{ flex: '1 1 200px' }}><Inp value={q} onChange={setQ} placeholder="Find a group — kettle, casserole, 750 ml…" /></div>
      <div style={{ flex: '0 1 170px' }}><Sel value={sort} onChange={setSort} options={[{ value: 'name', label: 'Sort: name' }, { value: 'spread', label: 'Sort: biggest price gap' }]} /></div>
      {mrpOnly.length > 0 && <div style={{ flex: '0 1 230px' }}><Inp label={`What if ${mrpOnly.map(v => v.name.split(' ')[0]).join(', ')} gave …% off MRP`} type="number" value={whatIf} onChange={setWhatIf} placeholder="e.g. 50" /></div>}
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: C.sub, cursor: 'pointer', paddingBottom: 9 }}><input type="checkbox" checked={onlyContested} onChange={e => setOnlyContested(e.target.checked)} /> Only groups with 2+ vendors</label>
    </div>

    <div style={{ ...cardBox, padding: 0, overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 160 + vendors.length * 130 }}>
        <thead><tr style={{ borderBottom: `1.5px solid ${C.bdr}` }}>
          <th style={{ padding: '10px', textAlign: 'left', fontSize: 11, color: C.sub, textTransform: 'uppercase', letterSpacing: .4 }}>{list.length} groups — cheapest landing /pc</th>
          {vendors.map(v => <th key={v.id} style={{ padding: '10px', textAlign: 'right', fontSize: 11, color: C.sub, textTransform: 'uppercase', letterSpacing: .4 }}>{v.name}</th>)}
          <th style={{ padding: '10px', textAlign: 'right', fontSize: 11, color: C.sub, textTransform: 'uppercase' }}>Gap</th>
        </tr></thead>
        <tbody>{list.map(g => <tr key={g.g} onClick={() => setSel(g.g)} style={{ borderBottom: `1px solid ${C.bdr}`, cursor: 'pointer' }}>
          <td style={{ padding: '8px 10px', fontSize: 13, fontWeight: 600 }}>{g.g}<div style={{ fontSize: 11, color: C.muted, fontWeight: 400 }}>{g.items.length} items</div></td>
          {vendors.map(v => {
            const mine = g.bestByVendor.get(v.id); const un = g.unpriced.find(i => i.p.vendorId === v.id);
            if (mine) { const isBest = mine === g.best; return <td key={v.id} style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13, background: isBest ? C.greenSoft : 'transparent', fontVariantNumeric: 'tabular-nums' }}>
              <b style={{ color: isBest ? C.greenBright : C.txt }}>{rs0(mine.calc.landingIncl)}</b>{mine.assumed && <span title="assumed discount" style={{ color: C.amber }}> *</span>}
              <div style={{ fontSize: 11, color: isBest ? C.green : C.red }}>{isBest ? 'cheapest' : `+${((mine.calc.landingIncl / g.best.calc.landingIncl - 1) * 100).toFixed(0)}%`}</div></td>; }
            if (un) return <td key={v.id} style={{ padding: '8px 10px', textAlign: 'right', fontSize: 12, color: C.amber }}>MRP {rs0(un.calc.mrpPc)}<div style={{ fontSize: 11, color: un.need != null && un.need <= 0 ? C.green : C.amber }}>{un.need != null && un.need <= 0 ? 'cheaper at MRP' : un.need != null ? `needs ${pc(un.need, 0)} off` : 'no discount set'}</div></td>;
            return <td key={v.id} style={{ padding: '8px 10px', textAlign: 'right', color: C.muted }}>—</td>;
          })}
          <td style={{ padding: '8px 10px', textAlign: 'right', fontSize: 13, color: g.spread > .25 ? C.red : C.sub }}>{g.vendorsPriced > 1 ? pc(g.spread * 100, 0) : '—'}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div style={{ fontSize: 11.5, color: C.muted, marginTop: 8, lineHeight: 1.6 }}>Each cell is that vendor's cheapest item in the group (landing cost per piece incl. GST, after discounts, GST treatment and freight). Cheapest is not always best — open a group to check the actual products (quality tier, brand, size). {wi > 0 && <span style={{ color: C.amber }}>* = at the assumed {wi}% off MRP.</span>}</div>
  </div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// PRICE SHEET — one vendor's whole list, category by category, with the full
// build-up from list price to landing cost to our selling price.
//
//   price before GST + GST = dealer price (incl. GST, as the vendor prints it)
//   − distributor discount − cash discount − transport discount
//   + transport charge borne by us
//   = landing cost                                   (all % shown against MRP)
//   + our profit margin = our selling price
//   − dealer discount we give = net price to our dealer
//
// The discount / transport / margin percentages are set once per vendor (the
// card above the table) and apply to every product; GST % is per product and
// is picked up from the category heading in the vendor's list.
// ═════════════════════════════════════════════════════════════════════════════
function TermInput({ label, value, onCommit, placeholder, hint, type = 'number' }) {
  const [v, setV] = useState(value == null ? '' : String(value));
  useEffect(() => { setV(value == null ? '' : String(value)); }, [value]);
  const commit = () => { if ((v === '' ? '' : String(num(v) ?? '')) !== (value == null ? '' : String(value))) onCommit(v === '' ? '' : num(v)); };
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
    <Label>{label}</Label>
    <input type="text" inputMode="decimal" value={v} placeholder={placeholder} onChange={e => setV(e.target.value)} onBlur={commit} onFocus={selectAll} onClick={e => e.target.select()} onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }}
      style={{ padding: '7px 10px', borderRadius: 7, border: `1.5px solid ${C.bdr}`, fontSize: 13, fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' }} />
    {hint && <span style={{ fontSize: 10.5, color: C.muted }}>{hint}</span>}
  </div>;
}
function MiniSel({ label, value, onChange, options, placeholder }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
    <Label>{label}</Label>
    <select value={value || ''} onChange={e => onChange(e.target.value)} style={{ padding: '7px 8px', borderRadius: 7, border: `1.5px solid ${C.bdr}`, fontSize: 13, fontFamily: 'inherit', background: C.surf, width: '100%' }}>
      {placeholder && <option value="">{placeholder}</option>}
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  </div>;
}
const codeNum = c => { const m = String(c || '').match(/\d+/); return m ? parseInt(m[0], 10) : 1e9; };

function SheetTab({ rows, S, bump, toast, mobile, setModal }) {
  const vendors = state.sourcingVendors.filter(v => rows.some(r => r.p.vendorId === v.id)).sort((a, b) => a.name.localeCompare(b.name));
  const [vid, setVid] = usePersistedTab('sourcing.sheetVendor', '');
  const [q, setQ] = useState('');
  const [catF, setCatF] = useState('');
  const [showSell, setShowSell] = usePersistedTab('sourcing.sheetSell', true);
  const [collapsed, setCollapsed] = useState({});
  const [editCat, setEditCat] = useState(null);   // category currently being renamed
  const [editName, setEditName] = useState('');
  const vendor = vendors.find(v => v.id === vid) || vendors[0];

  if (!vendor) return <div style={{ ...cardBox, textAlign: 'center', padding: '40px 20px', color: C.sub, fontSize: 13 }}>Add a vendor with products (or import data) to see its price sheet.</div>;

    const T = vendor.terms || {};
  const eff = resolveTerms({}, vendor, S);
  const setTerm = (key, val) => {
    const terms = { ...(vendor.terms || {}) };
    if (has(val)) terms[key] = ['basis', 'gstIncl', 'freightMode', 'discMode', 'landingGst', 'sellMethod', 'marginBase'].includes(key) ? val : Number(val); else delete terms[key];
    state.sourcingVendors = state.sourcingVendors.map(v => v.id === vendor.id ? { ...v, terms } : v);
    save.sourcingVendors(); bump();
  };

  const mine = rows.filter(r => r.p.vendorId === vendor.id);
  const catsAll = [...new Set(mine.map(r => r.p.category || 'Uncategorised'))];
  const shown = mine.filter(r => (!catF || (r.p.category || 'Uncategorised') === catF) &&
    (!q || `${r.p.name} ${r.p.code || ''} ${r.p.category || ''}`.toLowerCase().includes(q.toLowerCase())));
  const byCat = new Map();
  for (const r of shown) { const c = r.p.category || 'Uncategorised'; if (!byCat.has(c)) byCat.set(c, []); byCat.get(c).push(r); }
  const groups = [...byCat.entries()].map(([c, list]) => [c, list.sort((a, b) => codeNum(a.p.code) - codeNum(b.p.code) || String(a.p.code).localeCompare(String(b.p.code)))])
    .sort((a, b) => codeNum(a[1][0].p.code) - codeNum(b[1][0].p.code));

  const setGst = (ids, n) => {
    const set = new Set(ids);
    state.sourcingProducts = state.sourcingProducts.map(p => set.has(p.id) ? { ...p, ov: { ...(p.ov || {}), gstPct: n } } : p);
    save.sourcingProducts(); bump();
  };
  const renameCat = (from, to) => {
    const name = to.trim(); setEditCat(null);
    if (!name || name === from) return;
    state.sourcingProducts = state.sourcingProducts.map(p => p.vendorId === vendor.id && (p.category || 'Uncategorised') === from ? { ...p, category: name } : p);
    save.sourcingProducts(); bump(); toast(`Category renamed to "${name}"`);
  };

  // ── columns ──
  const m2 = x => x == null || isNaN(x) ? '—' : Number(x).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const p1 = x => x == null || isNaN(x) ? '—' : Number(x).toFixed(1) + '%';
  const grey = { color: C.muted };
  const marginMethod = eff.sellMethod === 'margin';
  const cols = [
    { id: 'sno', band: 0, label: 'S.No', w: 56, sticky: 0, txt: r => r.p.code || '', get: r => r.p.code || '—' },
    { id: 'item', band: 0, label: 'Item', w: 270, sticky: 56, left: true, txt: r => r.p.name, get: r => <div><div style={{ fontWeight: 600 }}>{r.p.name}</div>{!r.calc && <div style={{ fontSize: 11, color: C.red }}>No price</div>}</div> },
    { id: 'pack', band: 1, label: 'Pack (pcs)', w: 62, txt: r => r.p.packQty, get: r => r.p.packQty || 1 },
    { id: 'gstp', band: 1, label: 'GST %', w: 66, txt: r => r.calc?.t.gstPct, get: r => r.calc ? <QtyInput width={54} value={r.calc.t.gstPct} onCommit={n => setGst([r.p.id], n)} /> : '—' },
    { id: 'gsta', band: 1, label: 'GST ₹ (in dealer price)', w: 80, txt: r => r.calc?.sheet.gstOnList, get: r => m2(r.calc?.sheet.gstOnList) },
    { id: 'deal', band: 1, label: 'Dealer price (incl. GST)', w: 92, strong: true, txt: r => r.calc?.sheet.listIncl, get: r => m2(r.calc?.sheet.listIncl) },
    { id: 'dealp', band: 1, label: '% of MRP', w: 62, soft: true, txt: r => r.calc?.mrpPc ? r.calc.sheet.listIncl / r.calc.mrpPc * 100 : null, get: r => r.calc?.mrpPc ? p1(r.calc.sheet.listIncl / r.calc.mrpPc * 100) : '—' },
    { id: 'distp', band: 1, label: '− Distributor disc %', w: 76, soft: true, neg: true, txt: r => r.calc?.t.distPct, get: r => r.calc ? p1(r.calc.t.distPct) : '—' },
    { id: 'dista', band: 1, label: 'Distributor disc ₹', w: 78, neg: true, txt: r => r.calc?.sheet.dist, get: r => m2(r.calc?.sheet.dist) },
    { id: 'cashp', band: 1, label: '− Cash disc %', w: 66, soft: true, neg: true, txt: r => r.calc?.t.cashPct, get: r => r.calc ? p1(r.calc.t.cashPct) : '—' },
    { id: 'casha', band: 1, label: 'Cash disc ₹', w: 70, neg: true, txt: r => r.calc?.sheet.cash, get: r => m2(r.calc?.sheet.cash) },
    { id: 'tdp', band: 1, label: '− Transport disc %', w: 74, soft: true, neg: true, txt: r => r.calc?.t.transDiscPct, get: r => r.calc ? p1(r.calc.t.transDiscPct) : '—' },
    { id: 'tda', band: 1, label: 'Transport disc ₹', w: 76, neg: true, txt: r => r.calc?.sheet.transDisc, get: r => m2(r.calc?.sheet.transDisc) },
    { id: 'purch', band: 1, label: '= Our purchase price', w: 92, key: true, txt: r => r.calc?.sheet.purchase, get: r => m2(r.calc?.sheet.purchase) },
    { id: 'purchp', band: 1, label: '% of MRP', w: 62, soft: true, txt: r => r.calc?.mrpPc ? r.calc.sheet.purchase / r.calc.mrpPc * 100 : null, get: r => r.calc?.mrpPc ? p1(r.calc.sheet.purchase / r.calc.mrpPc * 100) : '—' },
    { id: 'tc', band: 1, label: '+ Transport charge (ours) ₹', w: 90, plus: true, txt: r => r.calc?.sheet.transportCharge, get: r => m2(r.calc?.sheet.transportCharge) },
    { id: 'land', band: 1, label: '= Landing cost', w: 90, key: true, txt: r => r.calc?.sheet.landing, get: r => m2(r.calc?.sheet.landing) },
    { id: 'landp', band: 1, label: '% of MRP', w: 62, soft: true, txt: r => r.calc?.mrpPc ? r.calc.sheet.landing / r.calc.mrpPc * 100 : null, get: r => r.calc?.mrpPc ? p1(r.calc.sheet.landing / r.calc.mrpPc * 100) : '—' },
    { id: 'mrp', band: 1, label: 'MRP', w: 74, txt: r => r.calc?.mrpPc, get: r => m2(r.calc?.mrpPc) },
    { id: 'ddp', band: 2, label: marginMethod ? 'Implied discount off MRP %' : '− Dealer discount % (on MRP)', w: 84, soft: true, neg: true, txt: r => r.calc?.sellMode === 'mrp' ? r.calc.t.dealerDiscPct : r.calc?.impliedDiscPct ?? null, get: r => r.calc?.sellMode === 'mrp' ? p1(r.calc.t.dealerDiscPct) : r.calc?.impliedDiscPct != null ? <i>{p1(r.calc.impliedDiscPct)}</i> : '—' },
    { id: 'dda', band: 2, label: marginMethod ? 'Implied discount ₹' : 'Dealer discount ₹', w: 78, neg: true, txt: r => r.calc?.dealerDiscAmt ?? null, get: r => r.calc?.dealerDiscAmt != null ? (r.calc.sellMode === 'mrp' ? m2(r.calc.dealerDiscAmt) : <i>{m2(r.calc.dealerDiscAmt)}</i>) : '—' },
    { id: 'sell', band: 2, label: '= Our selling price (incl. GST)', w: 96, key: true, txt: r => r.calc?.sellIncl, get: r => m2(r.calc?.sellIncl) },
    { id: 'gout', band: 2, label: 'GST in selling price ₹ (output)', w: 90, soft: true, txt: r => r.calc?.gstOut, get: r => m2(r.calc?.gstOut) },
    { id: 'gin', band: 2, label: '− GST in purchase price ₹ (input)', w: 92, soft: true, neg: true, txt: r => r.calc?.gstIn, get: r => m2(r.calc?.gstIn) },
    { id: 'gpay', band: 2, label: '= GST payable ₹ (our cost)', w: 90, strong: true, txt: r => r.calc?.gstPayable, get: r => m2(r.calc?.gstPayable) },
    { id: 'tcost', band: 2, label: 'True cost = landing + GST payable', w: 98, strong: true, txt: r => r.calc?.trueCost, get: r => m2(r.calc?.trueCost) },
    { id: 'ma', band: 2, label: 'True profit ₹', w: 86, key: true, txt: r => r.calc?.marginAmt, get: r => r.calc && r.calc.marginAmt != null ? <span style={{ color: r.calc.marginAmt < 0 ? C.red : undefined }}>{m2(r.calc.marginAmt)}</span> : '—' },
    { id: 'mc', band: 2, label: 'True profit % on landing cost', w: 84, strong: true, txt: r => r.calc?.markupPct, get: r => r.calc && r.calc.markupPct != null ? <span style={{ color: r.calc.marginAmt < 0 ? C.red : undefined }}>{p1(r.calc.markupPct)}</span> : '—' },
    { id: 'ms', band: 2, label: 'True profit % of selling price (ex-GST)', w: 92, soft: true, txt: r => r.calc?.marginPctOnSale, get: r => p1(r.calc?.marginPctOnSale) },
  ].filter(c => showSell || c.band < 2);
  const bandSpan = b => cols.filter(c => c.band === b).length;

  const exportSheet = () => {
    const out = [];
    for (const [cat, list] of groups) for (const r of list) {
      const o = { Category: cat };
      for (const c of cols) { const v = c.txt(r); o[c.label.replace(/^[−+=]\s*/, '')] = v == null ? '' : v; }
      out.push(o);
    }
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(out), 'Price sheet');
    XLSX.writeFile(wb, `price-sheet-${vendor.name.replace(/\W+/g, '-')}-${today()}.xlsx`);
  };

  const th = { padding: '6px 6px', fontSize: 10.5, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .3, textAlign: 'right', background: '#F9FAFB', borderBottom: `1.5px solid ${C.bdr}`, position: 'sticky', top: 26, zIndex: 2, verticalAlign: 'bottom', lineHeight: 1.25 };
  const bandStyle = [{ bg: '#F3F4F6', c: C.sub }, { bg: C.blueSoft, c: C.blueBright }, { bg: C.greenSoft, c: C.greenBright }];
  const bandName = ['Item', 'Purchase price build-up (per piece)', 'Our selling price list (per piece)'];

  return <div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
      <div style={{ flex: '0 1 220px' }}><Sel label="Vendor" value={vendor.id} onChange={setVid} options={vendors.map(v => ({ value: v.id, label: v.name }))} /></div>
      <div style={{ flex: '1 1 200px' }}><Inp value={q} onChange={setQ} placeholder="Search item or serial no…" /></div>
      <div style={{ flex: '0 1 260px' }}><Sel value={catF} onChange={setCatF} placeholder="All categories" options={catsAll} /></div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: C.sub, cursor: 'pointer', paddingBottom: 9 }}><input type="checkbox" checked={showSell} onChange={e => setShowSell(e.target.checked)} /> Selling price list</label>
      <Btn variant="secondary" onClick={exportSheet}>⬇ Export sheet</Btn>
    </div>

    <div style={{ ...cardBox, marginBottom: 14, padding: 14 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5, marginBottom: 10 }}>{vendor.name} — applies to every item below</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 12 }}>
        <TermInput label="MRP = dealer price ×" value={T.mrpMultiple} onCommit={x => setTerm('mrpMultiple', x)} placeholder="0" hint="only for items with no MRP printed" />
        <TermInput label="Dealer price = MRP less %" value={T.mrpDiscPct} onCommit={x => setTerm('mrpDiscPct', x)} placeholder="0" hint="only for items with no dealer price printed" />
        <MiniSel label="GST in the printed dealer price" value={T.gstIncl || ''} onChange={x => setTerm('gstIncl', x)} placeholder={`Auto (${eff.basis === 'mrp' ? 'MRP incl.' : 'dealer: excl.'})`} options={[{ value: 'incl', label: 'Included' }, { value: 'excl', label: 'Extra on top' }]} />
        <TermInput label="− Distributor discount %" value={T.distPct} onCommit={x => setTerm('distPct', x)} placeholder="0" />
        <TermInput label="− Cash discount %" value={T.cashPct} onCommit={x => setTerm('cashPct', x)} placeholder="0" />
        <TermInput label="− Transport discount %" value={T.transDiscPct} onCommit={x => setTerm('transDiscPct', x)} placeholder="0" />
        <MiniSel label="+ Transport charge (ours)" value={T.freightMode || ''} onChange={x => setTerm('freightMode', x)} placeholder="None" options={[{ value: 'pct', label: '% of price before GST' }, { value: 'pc', label: '₹ per piece' }, { value: 'pack', label: '₹ per carton' }]} />
        <TermInput label={`Transport value (${T.freightMode === 'pct' ? '%' : '₹'})`} value={T.freightVal} onCommit={x => setTerm('freightVal', x)} placeholder="0" />
        <MiniSel label="Discounts are taken" value={T.discMode || ''} onChange={x => setTerm('discMode', x)} placeholder="One after another" options={[{ value: 'seq', label: 'One after another' }, { value: 'flat', label: 'Each on dealer price' }]} />
        {showSell && <MiniSel label="Our selling price is worked out from" value={T.sellMethod || ''} onChange={x => setTerm('sellMethod', x)} placeholder="MRP less dealer discount" options={[{ value: 'mrp', label: 'MRP less dealer discount' }, { value: 'margin', label: 'A fixed margin over landing cost' }]} />}
        {showSell && eff.sellMethod !== 'margin' && <TermInput label="− Dealer discount % (on MRP)" value={T.dealerDiscPct} onCommit={x => setTerm('dealerDiscPct', x)} placeholder={String(S.dealerDiscPct || 0)} hint="Our selling price = MRP − this; profit is the result" />}
        {showSell && eff.sellMethod === 'margin' && <TermInput label="Fixed margin %" value={T.marginPct} onCommit={x => setTerm('marginPct', x)} placeholder={S.marginPct != null ? String(S.marginPct) : 'enter'} hint="selling price = landing cost + margin" />}
        {showSell && eff.sellMethod === 'margin' && <MiniSel label="Margin is a % of" value={T.marginBase || ''} onChange={x => setTerm('marginBase', x)} placeholder={eff.marginBase === 'sale' ? 'Selling price (ex-GST)' : 'Landing cost'} options={[{ value: 'cost', label: 'Landing cost' }, { value: 'sale', label: 'Selling price (ex-GST)' }]} />}
      </div>
      {(T.addlPct > 0) && <div style={{ marginTop: 8, fontSize: 12, color: C.amberBright }}>⚠ An additional discount of {T.addlPct}% is also applied (set in the vendor form) but has no column here.</div>}
      {showSell && marginMethod && !eff.marginSet && <div style={{ marginTop: 8, fontSize: 12.5, fontWeight: 600, color: C.amberBright, background: C.amberSoft, padding: '7px 10px', borderRadius: 7 }}>Enter the fixed margin % above to see selling prices and profit — nothing is assumed.</div>}
      <div style={{ marginTop: 8, fontSize: 12, color: C.sub }}>Purchase price and landing cost include GST. Our selling price includes GST too; the GST collected on it, less the GST credit on our purchase, is GST payable and is counted as part of our cost — so the profit shown is the true profit.</div>
    </div>

    <div style={{ ...cardBox, padding: 0, overflow: 'auto', maxHeight: '72vh' }}>
      <table style={{ borderCollapse: 'separate', borderSpacing: 0, fontSize: 12.5, minWidth: '100%' }}>
        <thead>
          <tr>{[0, 1, 2].filter(b => bandSpan(b)).map(b => <th key={b} colSpan={bandSpan(b)} style={{ position: 'sticky', top: 0, zIndex: 3, height: 26, padding: '0 10px', textAlign: 'left', fontSize: 11, fontWeight: 800, letterSpacing: .4, textTransform: 'uppercase', background: bandStyle[b].bg, color: bandStyle[b].c, borderLeft: b ? `2px solid ${C.surf}` : 'none' }}>{bandName[b]}</th>)}</tr>
          <tr>{cols.map(c => <th key={c.id} style={{ ...th, minWidth: c.w, width: c.w, textAlign: c.left ? 'left' : 'right', ...(c.sticky != null ? { left: c.sticky, zIndex: 4 } : {}) }}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {groups.length === 0 && <tr><td colSpan={cols.length} style={{ padding: 30, textAlign: 'center', color: C.sub }}>No items match.</td></tr>}
          {groups.map(([cat, list]) => {
            const open = !collapsed[cat];
            const gsts = [...new Set(list.map(r => r.calc?.t.gstPct).filter(x => x != null))];
            return <Fragment key={cat}>
              <tr><td colSpan={cols.length} style={{ padding: 0, background: '#EEF2FF', borderTop: `1px solid ${C.bdr}`, position: 'sticky', left: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 10px', flexWrap: 'wrap', position: 'sticky', left: 0, width: 'max-content', maxWidth: '100vw' }}>
                  <button onClick={() => setCollapsed(x => ({ ...x, [cat]: open }))} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, color: C.sub, padding: 0 }}>{open ? '▾' : '▸'}</button>
                  {editCat === cat
                    ? <input autoFocus onFocus={selectAll} onClick={e => e.target.select()} value={editName} onChange={e => setEditName(e.target.value)} onBlur={() => renameCat(cat, editName)} onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') setEditCat(null); }}
                        style={{ padding: '4px 8px', borderRadius: 6, border: `1.5px solid ${C.blue}`, fontSize: 13, fontWeight: 700, minWidth: 280 }} />
                    : <span style={{ fontSize: 13, fontWeight: 800, color: C.txt }}>{cat}</span>}
                  {editCat !== cat && <button title="Rename category" onClick={() => { setEditCat(cat); setEditName(cat); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.blue, fontSize: 13, padding: 0 }}>✎</button>}
                  <span style={{ fontSize: 11.5, color: C.sub }}>{list.length} item{list.length > 1 ? 's' : ''}</span>
                  <span style={{ fontSize: 11.5, color: C.sub, display: 'inline-flex', alignItems: 'center', gap: 4 }}>GST % for all here:
                    <QtyInput width={52} value={gsts.length === 1 ? gsts[0] : 0} onCommit={n => setGst(list.map(r => r.p.id), n)} />{gsts.length > 1 && <span style={{ color: C.amber }}>mixed ({gsts.join(' / ')})</span>}</span>
                </div>
              </td></tr>
              {open && list.map(r => <tr key={r.p.id} onDoubleClick={() => setModal({ type: 'detail', id: r.p.id })} style={{ borderBottom: `1px solid ${C.bdr}` }}>
                {cols.map(c => <td key={c.id} style={{ padding: '6px 6px', textAlign: c.left ? 'left' : 'right', whiteSpace: c.left ? 'normal' : 'nowrap', fontVariantNumeric: 'tabular-nums', borderBottom: `1px solid ${C.bdr}`,
                  background: c.key ? C.blueSoft : c.strong ? '#FAFAFA' : C.surf, fontWeight: c.key || c.strong ? 700 : 400,
                  color: c.soft ? C.muted : c.neg ? C.red : c.plus ? C.greenBright : C.txt,
                  ...(c.sticky != null ? { position: 'sticky', left: c.sticky, zIndex: 1, background: C.surf, borderRight: c.id === 'item' ? `1px solid ${C.bdr}` : 'none' } : {}) }}>{c.get(r)}</td>)}
              </tr>)}
            </Fragment>;
          })}
        </tbody>
      </table>
    </div>
    <div style={{ fontSize: 11.5, color: C.muted, marginTop: 8, lineHeight: 1.6 }}>Our selling price is {marginMethod ? 'landing cost plus the fixed margin (the discount off MRP shown in italics is only what that price amounts to)' : 'MRP less the dealer discount'}; profit is what is left over the landing cost. Items with no MRP use the fallback margin (see Defaults). Percentages are set once above and applied to every item; GST % is per item (picked up from the category heading — change it per item or for a whole category). Double-click a row for the full breakup, shortlisting and order quantity.</div>
  </div>;
}

// ═════════════════════════════════════════════════════════════════════════════
// MATCH & COMPARE — you choose which vendor categories (or one series within a
// category) go side by side, and items are lined up by size.
// ═════════════════════════════════════════════════════════════════════════════
// Capacity in ml, from the item's own "Size" if set, else read from its name: "(1500 ml)", "1.8 Ltr",
// or a trailing number such as "Festive 1000" / "Casserole 1500" (those are ml).
function sizeOf(p, fam) {
  if (has(p.size)) return Number(p.size);
  const n = p.name || '';
  const m = n.match(/\((\d+(?:[.,]\d+)?)\s*(ml|ltr|lt|l)\b\.?\)/i) || n.match(/(\d+(?:[.,]\d+)?)\s*(ml|ltr|lt|l)\b/i);
  if (m) { const v = parseFloat(m[1].replace(',', '.')); return /^m/i.test(m[2]) ? v : v * 1000; }
  const t = n.match(/\s(\d{3,5})$/);
  if (t) return parseInt(t[1], 10);
  const j = fam === 'Water jugs' ? n.match(/\s(\d{1,2})$/) : null;   // "Aqua 3", "Ocean 10" — litres
  return j ? parseInt(j[1], 10) * 1000 : null;
}

// ── automatic suggestions ────────────────────────────────────────────────────
// Each item is sorted into a product family from its name (then its category). Within a family, every vendor's
// categories — split into series when large — become candidate sets; candidates are lined up by price tier
// (₹ per litre, or landing cost when sizes aren't known) so like is compared with like.
const FAMILIES = [
  ['Gift sets & combos', /gift|combo|twin set|family set|jumbo set|little set|beauty set|party set/i],
  ['Electric lunch boxes', /electric lunch|e-munch|electric tiffin|electro ?(bite|meal)|electroline/i],
  ['Electric kettles', /electric.*kettle|kettle.*electric/i],
  ['Single-wall bottles', /single wall/i],
  ['Coffee pots & airpots', /coffee pot|airpot/i],
  ['Vacuum bottles & flasks', /vacuum(?!\s*cleaner)|flask|double wall|thermo|carafe/i],
  ['Water jugs', /water ?jug|\bjug\b/i],
  ['Casseroles & hotpots', /casserole|cassrole|hotpot|food keeper/i],
  ['Tiffins & lunch boxes', /tiffin|lunch/i],
  ['Juicers & juicer mixer grinders', /juic|j\.m\.g/i],
  ['Mixer grinders', /mixer grinder|\bm\.g\.|\bgrinder/i],
  ['Blenders & choppers', /blender|chopper|food processor|nutri|hand mixer/i],
  ['Rice cookers', /rice cooker/i],
  ['Induction cookers & hot plates', /induction|hot ?plate/i],
  ['Sandwich makers & grills', /sandwich|toaster|grill/i],
  ['Air fryers & ovens', /air fryer|\botg\b|oven/i],
  ['Irons', /\biron\b/i],
  ['Heaters & immersion rods', /heater|immersion/i],
  ['Garment steamers', /steamer/i],
  ['Pressure cookers', /pressure cooker/i],
  ['Cookware (tawa, kadahi, pans)', /tawa|kadahi|karahi|fry ?pan|sauce ?pan|enamel|cookware|handi|chintoo|tadka/i],
  ['Containers & jars', /container|dabbi|ezy lock|krystal|solitaire|storage|canister/i],
  ['Glassware & dinnerware', /glass|dinner|plate|bowl|tray/i],
];
function familyOf(p) {
  const byName = FAMILIES.find(([, re]) => re.test(p.name || ''));
  if (byName) return byName[0];
  const byCat = FAMILIES.find(([, re]) => re.test(p.category || ''));
  return byCat ? byCat[0] : null;
}
const median = a => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
const SERIES_SKIP = new Set(['stainless', 'steel', 's.s.', 's.s', 'ss', 'electric', 'double', 'single', 'microwave', 'non', 'glass', 'the', 'with']);

// items of one set (vendor + category + optional series text + optional family)
function slotItems(rows, sl) {
  if (!sl.vendorId || !sl.category) return [];
  return rows.filter(r => r.p.vendorId === sl.vendorId && (r.p.category || 'Uncategorised') === sl.category
      && (!sl.filter || (r.p.name || '').toLowerCase().includes(sl.filter.toLowerCase())) && (!sl.family || familyOf(r.p) === sl.family))
    .map(r => ({ ...r, size: sizeOf(r.p, familyOf(r.p)) })).filter(i => i.calc);
}
// how many size rows have at least two of the given sets present
function sizeOverlap(setsItems) {
  const sizes = [...new Set(setsItems.flatMap((items, k) => items.filter(i => i.size).map(i => i.size)))].sort((a, b) => a - b);
  const clusters = []; for (const z of sizes) { const c = clusters[clusters.length - 1]; if (c && z <= c.min * 1.1) c.sizes.push(z); else clusters.push({ min: z, sizes: [z] }); }
  return clusters.filter(c => setsItems.filter(items => items.some(i => i.size && c.sizes.includes(i.size))).length >= 2).length;
}
function buildSuggestions(rows) {
  const byFam = new Map();
  for (const r of rows) { if (!r.calc) continue; const f = familyOf(r.p); if (!f) continue; const k = `${f}|${r.p.vendorId}|${r.p.category || 'Uncategorised'}`; if (!byFam.has(k)) byFam.set(k, { f, vendorId: r.p.vendorId, category: r.p.category || 'Uncategorised', items: [] }); byFam.get(k).items.push(r); }
  const cands = new Map();   // family -> candidate sets
  for (const g of byFam.values()) {
    const add = (filter, items) => {
      if (items.length < 3) return;
      const sized = items.map(r => ({ ...r, size: sizeOf(r.p, g.f) }));
      const withSize = sized.filter(i => i.size);
      const val = withSize.length >= items.length * 0.6 ? median(withSize.map(i => i.calc.landingIncl / i.size * 1000)) : median(sized.map(i => i.calc.landingIncl));
      if (val == null) return;
      if (!cands.has(g.f)) cands.set(g.f, []);
      cands.get(g.f).push({ sl: { vendorId: g.vendorId, category: g.category, filter, family: g.f }, n: items.length, val, sizedShare: withSize.length / items.length });
    };
    if (g.items.length >= 8) {      // big category: split into series (first word), where a series has at least 3 items
      const ser = new Map(); g.items.forEach(r => { const w = (r.p.name || '').trim().split(/[\s(]+/)[0]; const k = w.toLowerCase(); if (!w || w.length < 3 || /^\d/.test(w) || SERIES_SKIP.has(k)) return; if (!ser.has(k)) ser.set(k, { w, items: [] }); ser.get(k).items.push(r); });
      const ok = [...ser.values()].filter(x => x.items.length >= 3);
      if (ok.length >= 2) ok.forEach(x => add(x.w, x.items)); else add('', g.items);
    } else add('', g.items);
  }
  const out = [];
  const keyOf = c => `${c.sl.vendorId}|${c.sl.category}|${c.sl.filter}`;
  for (const [fam, list] of cands) {
    if (new Set(list.map(c => c.sl.vendorId)).size < 2) continue;
    const used = new Set();
    const sorted = [...list].sort((a, b) => a.val - b.val);
    const tiers = sorted.length >= 6 ? 3 : sorted.length >= 4 ? 2 : 1;
    const names = tiers === 3 ? ['Budget end', 'Middle', 'Premium end'] : tiers === 2 ? ['Lower-priced', 'Higher-priced'] : ['All'];
    for (let t = 0; t < tiers; t++) {
      const slice = sorted.slice(Math.floor(sorted.length * t / tiers), Math.floor(sorted.length * (t + 1) / tiers));
      const mid = median(slice.map(c => c.val));
      const best = new Map();   // one set per vendor: the one with most items (closest to the tier's middle on a tie)
      for (const c of slice) { const cur = best.get(c.sl.vendorId); if (!cur || c.n > cur.n || (c.n === cur.n && Math.abs(c.val - mid) < Math.abs(cur.val - mid))) best.set(c.sl.vendorId, c); }
      const chosen = [...best.values()].sort((a, b) => b.n - a.n).slice(0, 5);
      if (chosen.length < 2) continue;
      chosen.forEach(c => used.add(keyOf(c)));
      const overlap = sizeOverlap(chosen.map(c => slotItems(rows, c.sl)));
      const sizedOk = chosen.every(c => c.sizedShare >= 0.6);
      out.push({ id: `${fam}|${t}|${chosen.map(c => c.sl.vendorId + c.sl.category + c.sl.filter).join('~')}`, family: fam, tier: names[t], slots: chosen.map(c => c.sl), counts: chosen.map(c => c.n), overlap, view: sizedOk ? 'size' : 'lists', sizedOk });
    }
    // sets that were alone in their tier: pair each (if it has a few items) with the closest-priced set of each other vendor
    const seen = new Set(out.filter(z => z.family === fam).map(z => z.slots.map(sl => sl.vendorId + sl.category + sl.filter).sort().join('~')));
    // keep it to the two biggest left-out sets per family so the list stays useful rather than repetitive
    for (const c of list.filter(c => !used.has(keyOf(c)) && c.n >= 4).sort((a, b) => b.n - a.n).slice(0, 2)) {
      const near = new Map();
      for (const o of list) { if (o.sl.vendorId === c.sl.vendorId || o.n < 3) continue; const d = Math.abs(Math.log(o.val / c.val)); const cur = near.get(o.sl.vendorId); if (!cur || d < cur.d) near.set(o.sl.vendorId, { o, d }); }
      const chosen = [c, ...[...near.values()].sort((a, b) => a.d - b.d).slice(0, 4).map(x => x.o)];
      if (chosen.length < 2) continue;
      const sig = chosen.map(x => x.sl.vendorId + x.sl.category + x.sl.filter).sort().join('~'); if (seen.has(sig)) continue; seen.add(sig);
      const overlap = sizeOverlap(chosen.map(x => slotItems(rows, x.sl)));
      const sizedOk = chosen.every(x => x.sizedShare >= 0.6);
      out.push({ id: `${fam}|near|${sig}`, family: fam, tier: 'Closest match', slots: chosen.map(x => x.sl), counts: chosen.map(x => x.n), overlap, view: sizedOk ? 'size' : 'lists', sizedOk });
    }
  }
  return out.sort((a, b) => b.slots.length - a.slots.length || b.overlap - a.overlap || a.family.localeCompare(b.family));
}
const SET_COLORS = ['#2563EB', '#7C3AED', '#D97706', '#059669', '#DC2626'];
const fmtSize = ml => ml == null ? '—' : ml >= 1000 && ml % 100 === 0 ? `${ml / 1000} L` : `${Math.round(ml)} ml`;
const METRICS = {
  land: { label: 'Landing cost (incl. GST)', better: 'low', val: i => i.calc.landingIncl },
  purch: { label: 'Purchase price (incl. GST, before transport)', better: 'low', val: i => i.calc.sheet.purchase },
  perl: { label: 'Landing cost per litre (incl. GST)', better: 'low', val: i => i.size ? i.calc.landingIncl / i.size * 1000 : null },
  profit: { label: 'True profit ₹', better: 'high', val: i => i.calc.marginAmt },
  profitp: { label: 'True profit % on landing cost', better: 'high', val: i => i.calc.markupPct },
};

function MatchCompareTab({ rows, S, bump, toast, mobile, setModal }) {
  const blankSlot = () => ({ vendorId: '', category: '', filter: '', family: '' });
  const [showSug, setShowSug] = usePersistedTab('sourcing.matchSug2', false);
  const [sugFam, setSugFam] = useState('');
  const [sugAll, setSugAll] = useState(false);
  const [slots, setSlots] = usePersistedTab('sourcing.matchSlots', [blankSlot(), blankSlot(), blankSlot()]);
  const [metric, setMetric] = usePersistedTab('sourcing.matchMetric', 'land');
  const [view, setView] = usePersistedTab('sourcing.matchView', 'size');
  const [saveName, setSaveName] = useState('');
  const vendors = state.sourcingVendors.filter(v => rows.some(r => r.p.vendorId === v.id)).sort((a, b) => a.name.localeCompare(b.name));

  const setSlot = (i, patch) => setSlots(ss => ss.map((s, k) => k === i ? { ...s, ...patch } : s));
  const catsOf = vid => [...new Set(rows.filter(r => r.p.vendorId === vid).map(r => r.p.category || 'Uncategorised'))].sort();
  const seriesOf = (vid, cat) => {         // first words that several items share — handy "series" filters
    const cnt = new Map();
    rows.filter(r => r.p.vendorId === vid && (r.p.category || 'Uncategorised') === cat).forEach(r => { const w = (r.p.name || '').trim().split(/[\s(]+/)[0]; if (w) cnt.set(w, (cnt.get(w) || 0) + 1); });
    return [...cnt.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 8);
  };
  const itemsOf = sl => slotItems(rows, sl);
  const sets = slots.map((sl, i) => ({ i, sl, items: itemsOf(sl), vendor: vendorById(sl.vendorId), color: SET_COLORS[i % SET_COLORS.length] }));
  const active = sets.filter(x => x.items.length);
  const label = x => `${x.vendor?.name || ''} — ${x.sl.category}${x.sl.filter ? ` · "${x.sl.filter}"` : ''}`;
  const suggestions = showSug ? buildSuggestions(rows) : [];
  const sugFamilies = [...new Set(suggestions.map(z => z.family))];
  const sugShown = suggestions.filter(z => !sugFam || z.family === sugFam);
  const openSug = z => { const ss = z.slots.map(s => ({ ...s })); while (ss.length < 3) ss.push(blankSlot()); setSlots(ss); setView(z.view); toast('Opened — scroll down for the comparison'); };
  const saveSug = z => { const name = `${z.family} — ${z.tier}`; state.sourcingComparisons = [...state.sourcingComparisons.filter(c => c.name !== name), { id: nid('CMP'), name, slots: z.slots }]; save.sourcingComparisons(); bump(); toast('Saved'); };
  const M = METRICS[metric];

  // ── size rows: sizes within 10% of each other share a row ──
  const sized = active.flatMap(x => x.items.filter(i => i.size).map(i => ({ ...i, set: x.i })));
  const sizes = [...new Set(sized.map(i => i.size))].sort((a, b) => a - b);
  const clusters = []; for (const z of sizes) { const c = clusters[clusters.length - 1]; if (c && z <= c.min * 1.1) c.sizes.push(z); else clusters.push({ min: z, sizes: [z] }); }
  const rowsBySize = clusters.map(c => {
    const label2 = c.sizes.length === 1 ? c.sizes[0] : c.sizes.sort((a, b) => a - b)[Math.floor(c.sizes.length / 2)];
    const cells = active.map(x => {
      const mine = sized.filter(i => i.set === x.i && c.sizes.includes(i.size));
      const ranked = mine.map(i => ({ i, v: M.val(i) })).filter(z => z.v != null).sort((a, b) => M.better === 'low' ? a.v - b.v : b.v - a.v);
      return { set: x, best: ranked[0]?.i || null, v: ranked[0]?.v ?? null, more: Math.max(0, mine.length - 1) };
    });
    const have = cells.filter(c2 => c2.best);
    const bestV = have.length > 1 ? (M.better === 'low' ? Math.min(...have.map(c2 => c2.v)) : Math.max(...have.map(c2 => c2.v))) : null;
    return { size: label2, cells, bestV };
  });
  const unsized = active.flatMap(x => x.items.filter(i => !i.size).map(i => ({ ...i, set: x.i })));

  // ── summary per set ──
  const summary = active.map(x => {
    const mine = x.items.filter(i => i.size);
    const perl = mine.map(i => i.calc.landingIncl / i.size * 1000);
    const wins = rowsBySize.filter(r => r.bestV != null && r.cells.find(c2 => c2.set.i === x.i && c2.best && c2.v === r.bestV)).length;
    const contested = rowsBySize.filter(r => r.bestV != null).length;
    const pcts = x.items.map(i => i.calc.pct.landingIncl).filter(v => v != null);
    const prof = x.items.map(i => i.calc.markupPct).filter(v => v != null);
    const avg = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
    return { x, n: x.items.length, perl: avg(perl), pctMrp: avg(pcts), profit: avg(prof), wins, contested };
  });

  const setSizeMl = (id, ml) => { state.sourcingProducts = state.sourcingProducts.map(p => p.id === id ? { ...p, size: ml || undefined } : p); save.sourcingProducts(); bump(); };
  const saveCmp = () => {
    const name = saveName.trim(); if (!name) { toast('Give the comparison a name', 'error'); return; }
    const entry = { id: nid('CMP'), name, slots: slots.filter(s => s.vendorId && s.category) };
    state.sourcingComparisons = [...state.sourcingComparisons.filter(c => c.name !== name), entry]; save.sourcingComparisons(); setSaveName(''); bump(); toast('Comparison saved');
  };
  const loadCmp = c => { const ss = c.slots.map(s => ({ filter: '', family: '', ...s })); while (ss.length < 3) ss.push(blankSlot()); setSlots(ss); };
  const delCmp = id => { state.sourcingComparisons = state.sourcingComparisons.filter(c => c.id !== id); save.sourcingComparisons(); bump(); };

  const th = { padding: '8px 10px', fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .4, textAlign: 'left', background: '#F9FAFB', borderBottom: `1.5px solid ${C.bdr}` };
  const cardCell = (c2, isBest) => {
    if (!c2.best) return <td style={{ padding: '8px 10px', color: C.muted, borderBottom: `1px solid ${C.bdr}`, textAlign: 'center' }}>—</td>;
    const i = c2.best, c = i.calc;
    return <td onClick={() => setModal({ type: 'detail', id: i.p.id })} style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, background: isBest ? C.greenSoft : 'transparent', cursor: 'pointer', verticalAlign: 'top', minWidth: 230 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <Thumb refs={i.p.photos} size={64} />
      <div style={{ minWidth: 0, flex: 1 }}>
      <div style={{ fontSize: 12, color: C.sub, lineHeight: 1.3 }}>{i.p.name}{c2.more > 0 && <span style={{ color: C.amber }}> · +{c2.more} more</span>}</div>
      <div style={{ fontSize: 15, fontWeight: 800, color: isBest ? C.greenBright : C.txt }}>{metric === 'perl' ? rs(M.val(i)) + ' /L' : metric === 'land' ? rs(c.landingIncl) : metric === 'purch' ? rs(c.sheet.purchase) : metric === 'profit' ? rs(c.marginAmt) : pc(c.markupPct)}{isBest && <span style={{ fontSize: 10, marginLeft: 6 }}>BEST</span>}</div>
      <div style={{ fontSize: 11, color: C.sub, lineHeight: 1.5 }}>
        {metric !== 'land' && <div>landing {rs(c.landingIncl)} · purchase {rs(c.sheet.purchase)} (incl. GST)</div>}
        {metric === 'land' && <div>purchase {rs(c.sheet.purchase)} + transport {rs(c.freight)}{i.size ? ' · ' + rs(c.landingIncl / i.size * 1000) + ' /L' : ''}</div>}
        <div>MRP {rs(c.mrpPc)} · {c.packQty} pcs/pack</div>
        {c.marginAmt != null ? <div style={{ color: c.marginAmt < 0 ? C.red : C.sub }}>profit {rs(c.marginAmt)} ({pc(c.markupPct)} on cost)</div> : <div style={{ color: C.amber }}>no selling price yet</div>}
        {i.size && Math.abs(i.size - 0) > 0 && <div style={{ color: C.muted }}>size {fmtSize(i.size)}</div>}
      </div>
      </div>
      </div>
    </td>;
  };

  return <div>
    {/* saved comparisons */}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
      <span style={{ fontSize: 12, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .4 }}>Saved</span>
      {state.sourcingComparisons.length === 0 && <span style={{ fontSize: 12, color: C.muted }}>none yet — set up a comparison below and save it</span>}
      {state.sourcingComparisons.map(c => <span key={c.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: C.blueSoft, borderRadius: 16, padding: '3px 4px 3px 12px', fontSize: 12.5, fontWeight: 600, color: C.blueBright }}>
        <span style={{ cursor: 'pointer' }} onClick={() => loadCmp(c)}>{c.name}</span>
        <button title="Delete" onClick={() => delCmp(c.id)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: C.sub, fontSize: 14, padding: '0 6px' }}>×</button></span>)}
    </div>


    {/* automatic suggestions */}
    <div style={{ ...cardBox, padding: showSug ? 12 : '8px 12px', marginBottom: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: showSug ? C.txt : C.sub }}>✨ Suggested comparisons {showSug && <span style={{ fontWeight: 500, color: C.sub, fontSize: 12 }}>— {suggestions.length} found across your vendors, by product family and price tier</span>}</div>
        <Btn size="sm" variant="ghost" onClick={() => setShowSug(!showSug)}>{showSug ? 'Hide' : 'Show ▾'}</Btn>
      </div>
      {showSug && suggestions.length > 0 && <>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '10px 0' }}>
          <Chip v={`All (${suggestions.length})`} active={!sugFam} onClick={() => setSugFam('')} />
          {sugFamilies.map(f => <Chip key={f} v={`${f} (${suggestions.filter(z => z.family === f).length})`} active={sugFam === f} onClick={() => setSugFam(f)} />)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : 'repeat(auto-fill,minmax(300px,1fr))', gap: 10, maxHeight: 340, overflowY: 'auto', paddingRight: 4 }}>
          {(sugAll ? sugShown : sugShown.slice(0, 12)).map(z => <div key={z.id} style={{ border: `1px solid ${C.bdr}`, borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{z.family} <span style={{ fontWeight: 500, color: C.sub }}>· {z.tier}</span></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>{z.slots.map((sl, k) => <div key={k} style={{ fontSize: 12, color: C.sub, lineHeight: 1.35 }}>
              <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: SET_COLORS[k % 5], marginRight: 6 }} />
              <b style={{ color: C.txt }}>{vendorById(sl.vendorId)?.name}</b> — {sl.category}{sl.filter ? ` · “${sl.filter}”` : ''} <span style={{ color: C.muted }}>({z.counts[k]}{!sl.filter && z.counts[k] < rows.filter(r => r.p.vendorId === sl.vendorId && (r.p.category || 'Uncategorised') === sl.category).length ? ` — only the ${z.family.toLowerCase()} in it` : ''})</span></div>)}</div>
            <div style={{ fontSize: 11.5, color: C.muted }}>{z.slots.length} vendors · {z.overlap > 0 ? `${z.overlap} size${z.overlap > 1 ? 's' : ''} in common` : z.sizedOk ? 'similar sizes, none identical — compare ₹ per litre' : 'sizes not available — shown as lists'}</div>
            <div style={{ display: 'flex', gap: 6 }}><Btn size="sm" onClick={() => openSug(z)}>Open</Btn><Btn size="sm" variant="secondary" onClick={() => saveSug(z)}>Save</Btn></div>
          </div>)}
        </div>
        {sugShown.length > 12 && <div style={{ textAlign: 'center', marginTop: 10 }}><Btn variant="secondary" size="sm" onClick={() => setSugAll(!sugAll)}>{sugAll ? 'Show fewer' : `Show all ${sugShown.length}`}</Btn></div>}
      </>}
      {showSug && suggestions.length === 0 && <div style={{ fontSize: 12.5, color: C.sub, marginTop: 8 }}>Nothing to suggest yet — suggestions need similar products from at least two vendors.</div>}
    </div>

    {/* slots */}
    <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : 'repeat(auto-fit,minmax(250px,1fr))', gap: 12, marginBottom: 12 }}>
      {sets.map(x => {
        const cats = x.sl.vendorId ? catsOf(x.sl.vendorId) : [];
        const series = x.sl.vendorId && x.sl.category ? seriesOf(x.sl.vendorId, x.sl.category) : [];
        return <div key={x.i} style={{ ...cardBox, padding: 12, borderTop: `4px solid ${x.color}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <b style={{ fontSize: 12, color: x.color }}>SET {x.i + 1}</b>
            {slots.length > 2 && <button title="Remove this set" onClick={() => setSlots(ss => ss.filter((_, k) => k !== x.i))} style={{ border: 'none', background: 'none', cursor: 'pointer', color: C.muted, fontSize: 16 }}>×</button>}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Sel value={x.sl.vendorId} onChange={v => setSlot(x.i, { vendorId: v, category: '', filter: '', family: '' })} placeholder="Vendor…" options={vendors.map(v => ({ value: v.id, label: v.name }))} />
            <Sel value={x.sl.category} onChange={v => setSlot(x.i, { category: v, filter: '', family: '' })} placeholder={x.sl.vendorId ? 'Category…' : 'Pick a vendor first'} options={cats} />
            <Inp value={x.sl.filter} onChange={v => setSlot(x.i, { filter: v })} placeholder='Only items containing… (e.g. "Festive")' />
            {x.sl.family && <div style={{ fontSize: 11.5, color: C.sub }}>Only <b>{x.sl.family}</b> items <button onClick={() => setSlot(x.i, { family: '' })} style={{ border: 'none', background: 'none', color: C.blue, cursor: 'pointer', fontSize: 11.5, padding: 0 }}>(show all)</button></div>}
            {series.length > 0 && <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>{series.map(([w, n]) => <button key={w} onClick={() => setSlot(x.i, { filter: x.sl.filter === w ? '' : w })}
              style={{ border: `1px solid ${x.sl.filter === w ? x.color : C.bdr}`, background: x.sl.filter === w ? x.color + '18' : C.surf, color: x.sl.filter === w ? x.color : C.sub, borderRadius: 14, padding: '2px 9px', fontSize: 11.5, cursor: 'pointer', fontFamily: 'inherit' }}>{w} <span style={{ color: C.muted }}>{n}</span></button>)}</div>}
            <div style={{ fontSize: 11.5, color: x.items.length ? C.sub : C.muted }}>{x.sl.category ? `${x.items.length} item${x.items.length === 1 ? '' : 's'} selected` : ''}</div>
          </div>
        </div>;
      })}
      {slots.length < 5 && <button onClick={() => setSlots(ss => [...ss, blankSlot()])} style={{ border: `2px dashed ${C.bdr}`, background: 'transparent', borderRadius: 8, color: C.sub, cursor: 'pointer', fontSize: 13, fontWeight: 600, minHeight: 90, fontFamily: 'inherit' }}>+ Add a set (up to 5)</button>}
    </div>

    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 12 }}>
      <div style={{ flex: '0 1 280px' }}><Sel label="Judge by" value={metric} onChange={setMetric} options={Object.entries(METRICS).map(([k, m]) => ({ value: k, label: m.label + (m.better === 'low' ? ' — lower is better' : ' — higher is better') }))} /></div>
      <Chip v="Line up by size" active={view === 'size'} onClick={() => setView('size')} />
      <Chip v="Side by side lists" active={view === 'lists'} onClick={() => setView('lists')} />
      <div style={{ flex: 1 }} />
      <div style={{ flex: '0 1 200px' }}><Inp value={saveName} onChange={setSaveName} placeholder="Name to save this comparison" /></div>
      <Btn variant="secondary" onClick={saveCmp}>Save</Btn>
    </div>

    {active.length < 2 ? <div style={{ ...cardBox, textAlign: 'center', padding: '36px 20px', color: C.sub, fontSize: 13, lineHeight: 1.7 }}>
      <div style={{ fontSize: 28 }}>⚖️</div>Pick a vendor and category in at least two sets. You can narrow a set to one series with the chips or the filter box —
      for example Breeze › Casseroles › Festive, against Daacchi › Steel Casseroles (Daily), against HMT › Casserole.</div> : <>

      {/* summary */}
      <div style={{ ...cardBox, padding: 0, overflowX: 'auto', marginBottom: 12 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
          <thead><tr>{['Set', 'Items', 'Best at', 'Avg ₹ per litre (incl. GST)', 'Avg landing % of MRP', 'Avg true profit % on cost'].map((h, k) => <th key={h} style={{ ...th, textAlign: k ? 'right' : 'left' }}>{h}</th>)}</tr></thead>
          <tbody>{summary.map(({ x, n, perl, pctMrp, profit, wins, contested }) => <tr key={x.i}>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, fontWeight: 700, fontSize: 13 }}><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 3, background: x.color, marginRight: 8 }} />{label(x)}</td>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, textAlign: 'right' }}>{n}</td>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, textAlign: 'right', color: wins ? C.green : C.sub, fontWeight: wins ? 700 : 400 }}>{contested ? `${wins} of ${contested} sizes` : '—'}</td>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, textAlign: 'right' }}>{perl != null ? rs(perl) : '—'}</td>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, textAlign: 'right' }}>{pc(pctMrp)}</td>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, textAlign: 'right', color: profit != null && profit < 0 ? C.red : C.txt }}>{profit != null ? pc(profit) : <span style={{ color: C.muted }}>no selling price</span>}</td>
          </tr>)}</tbody>
        </table>
      </div>

      {view === 'size' ? <div style={{ ...cardBox, padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 120 + active.length * 190 }}>
          <thead><tr><th style={th}>Size</th>{active.map(x => <th key={x.i} style={{ ...th, borderTop: `4px solid ${x.color}`, textTransform: 'none', letterSpacing: 0, fontSize: 12 }}>{label(x)}</th>)}</tr></thead>
          <tbody>{rowsBySize.map(r => <tr key={r.size}>
            <td style={{ padding: '8px 10px', borderBottom: `1px solid ${C.bdr}`, fontWeight: 800, whiteSpace: 'nowrap', verticalAlign: 'top' }}>{fmtSize(r.size)}</td>
            {r.cells.map(c2 => cardCell(c2, r.bestV != null && c2.best && c2.v === r.bestV))}
          </tr>)}</tbody>
        </table>
      </div> : <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : `repeat(${active.length}, minmax(240px, 1fr))`, gap: 12, overflowX: 'auto' }}>
        {active.map(x => <div key={x.i} style={{ ...cardBox, padding: 0, borderTop: `4px solid ${x.color}` }}>
          <div style={{ padding: '8px 10px', fontSize: 12.5, fontWeight: 700 }}>{label(x)}</div>
          {[...x.items].sort((a, b) => (a.size ?? 1e9) - (b.size ?? 1e9) || a.calc.landingIncl - b.calc.landingIncl).map(i => <div key={i.p.id} onClick={() => setModal({ type: 'detail', id: i.p.id })} style={{ padding: '7px 10px', borderTop: `1px solid ${C.bdr}`, cursor: 'pointer', fontSize: 12.5, display: 'flex', gap: 10, alignItems: 'center' }}>
            <Thumb refs={i.p.photos} size={44} /><div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{i.p.name}</div>
            <div style={{ color: C.sub, fontSize: 11.5 }}>{fmtSize(i.size)} · landing {rs(i.calc.landingIncl)} incl. GST{i.size ? ` · ${rs(i.calc.landingIncl / i.size * 1000)}/L` : ''}{i.calc.marginAmt != null ? ` · profit ${rs(i.calc.marginAmt)} (${pc(i.calc.markupPct)})` : ''}</div>
          </div></div>)}
        </div>)}
      </div>}

      {unsized.length > 0 && view === 'size' && <div style={{ ...cardBox, marginTop: 12 }}>
        <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>{unsized.length} item{unsized.length > 1 ? 's' : ''} without a detectable size — not lined up above. Enter the size in ml to include them:</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>{unsized.slice(0, 12).map(i => <div key={i.p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
          <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: sets.find(x => x.i === i.set)?.color }} /><span style={{ flex: 1 }}>{i.p.name} <span style={{ color: C.muted }}>· {i.v?.name}</span></span>
          <QtyInput width={90} value={null} onCommit={n => setSizeMl(i.p.id, n)} /><span style={{ color: C.muted }}>ml</span></div>)}</div>
      </div>}
      <div style={{ fontSize: 11.5, color: C.muted, marginTop: 10, lineHeight: 1.6 }}>Items within 10% of each other in size share a row. If a set has several items in a row, the best one by the chosen measure is shown (“+n more”). Costs include GST: our purchase price after the vendor's discounts, plus the transport we bear. Tap a cell for the full breakup.</div>
    </>}
  </div>;
}
