// Sales desk: what the sales side knows — which products earn well, what customers are asking about right now, enquiries that
// did not turn into an order, and which regular customers are about to re-order what. Pure: reads the ERP and the agent's
// enquiry log (st.enquiries), sends nothing.
import { daysBetween } from './time.js';
import { displayName, itemNames } from '../../src/salesKit.mjs';

const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
export const ENQUIRY_WINDOW_DAYS = 21;                  // an enquiry counts as converted if they order within this many days

// One enquiry record: who asked for what. Repeats of the same thing by the same customer on the same day are one.
export function recordEnquiry(st, { ts, ymd, phone, partyId, name, kind, itemIds = [], cat = null, text = '' }) {
  const list = (st.enquiries ||= []), key = [partyId || phone, kind, cat || '', itemIds.join(',')].join('|');
  const dup = list.find(e => e.key === key && e.ymd === ymd);
  if (dup) { dup.n = (dup.n || 1) + 1; return dup; }
  const e = { ts, ymd, key, phone, partyId: partyId || null, name: name || '+' + phone, kind, itemIds, cat, text: String(text).slice(0, 120), n: 1 };
  list.push(e); if (list.length > 600) list.splice(0, list.length - 600);
  return e;
}

export function createSalesDesk({ erp, st, book, cfg, todayYmd }) {
  const S = erp.state, items = S.items || [], byId = new Map(items.map(it => [it.id, it]));
  const byName = new Map(); for (const it of items) for (const n of itemNames(it)) byName.set(String(n).toLowerCase().trim(), it);
  const lineItem = l => (l.itemId && byId.get(l.itemId)) || byName.get(String(l.itemName || '').toLowerCase().trim()) || byName.get(String(l.customerName || '').toLowerCase().trim()) || null;
  const nm = it => displayName(it) || it.name;
  const sales = (S.sales || []).filter(s => s.type !== 'return' && s.partyId && s.date);
  const year = addDays(todayYmd, -365);

  // ── margins: FIFO margin per piece × what was sold in the last 12 months
  function margins() {
    let fm = {}; try { fm = erp.getFifoSaleMarginMap ? erp.getFifoSaleMarginMap() : {}; } catch { fm = {}; }
    const qty = {}, buyers = {};
    for (const s of sales) if (s.date >= year) for (const l of s.items || []) { const it = lineItem(l); if (!it) continue; qty[it.id] = (qty[it.id] || 0) + (+l.qty || 0); (buyers[it.id] ||= new Set()).add(s.partyId); }
    const rows = [];
    for (const it of items) {
      if (it.active === false) continue;
      const m = fm[it.id], q = qty[it.id] || 0;
      if (!m || m.marginPerPc == null || q <= 0) continue;
      rows.push({ id: it.id, name: nm(it), cat: it.cat || '', qty12: Math.round(q), perPc: Math.round(m.marginPerPc), pct: m.marginPct, costMissing: m.marginPct != null && m.marginPct >= 60, profit12: Math.round(q * m.marginPerPc), stock: Math.round(it.stock || 0), buyers: buyers[it.id].size, card: !!(it.waOn && (it.photos || []).length) });
    }
    const byProfit = rows.slice().sort((a, b) => b.profit12 - a.profit12);
    // push: earns well per piece, in stock, sells to several customers — and has (or could get) a card
    const med = median(rows.map(r => r.pct).filter(x => x != null)) || 0;
    const push = rows.filter(r => r.stock > 0 && r.pct != null && r.pct >= Math.max(med, 8) && r.pct < 60 && r.buyers >= 2).sort((a, b) => b.perPc * Math.min(b.qty12, 200) - a.perPc * Math.min(a.qty12, 200)).slice(0, 10);
    const lowMargin = byProfit.filter(r => r.qty12 >= 20 && r.pct != null && r.pct < Math.max(med / 2, 3)).slice(0, 8);
    return { top: byProfit.slice(0, 12), push, lowMargin, medianPct: Math.round(med * 10) / 10 };
  }

  // ── enquiries: converted when they bought that product (or anything in that category) within the window
  function enquiryState(e) {
    const day = e.ymd, end = addDays(day, ENQUIRY_WINDOW_DAYS), ids = new Set();
    for (const id of e.itemIds || []) { ids.add(id); const c = book && book.byId.get(id); if (c && c.memberIds) for (const m of c.memberIds) ids.add(m); }     // a variant card = all its models
    const hit = sales.find(s => s.partyId === e.partyId && s.date >= day && s.date <= end && (e.kind === 'order' && !ids.size && !e.cat
      || (s.items || []).some(l => { const it = lineItem(l); return it && (ids.size ? ids.has(it.id) : e.cat ? it.cat === e.cat : true); })));
    if (hit) return 'converted';
    return todayYmd > end ? 'lost' : 'open';
  }
  const what = e => e.itemIds && e.itemIds.length ? e.itemIds.map(id => { const it = book && book.byId.get(id) || byId.get(id); return it ? nm(it) : id; }).slice(0, 3).join(' / ') : e.cat || e.text;
  function enquiries() {
    const list = (st.enquiries || []).filter(e => e.ymd >= addDays(todayYmd, -90)).map(e => ({ ...e, state: e.partyId ? enquiryState(e) : 'unknown', what: what(e) }));
    const recent = list.filter(e => e.ymd >= addDays(todayYmd, -30));
    const hot = {};                                          // what customers are asking about now
    for (const e of recent) { const k = e.itemIds && e.itemIds.length ? e.itemIds[0] : e.cat || e.what; const h = (hot[k] ||= { what: e.what, cat: e.cat, asks: 0, people: new Set(), converted: 0 }); h.asks += e.n || 1; h.people.add(e.partyId || e.phone); if (e.state === 'converted') h.converted++; }
    const interest = Object.values(hot).map(h => ({ what: h.what, cat: h.cat, asks: h.asks, people: h.people.size, converted: h.converted })).sort((a, b) => b.people - a.people || b.asks - a.asks).slice(0, 12);
    const row = e => ({ ts: e.ts, ymd: e.ymd, partyId: e.partyId, name: e.name, what: e.what, text: e.text, state: e.state, age: daysBetween(e.ymd, todayYmd) });
    return {
      interest, total: recent.length, converted: recent.filter(e => e.state === 'converted').length,
      open: list.filter(e => e.state === 'open' && e.partyId).sort((a, b) => b.ts - a.ts).slice(0, 30).map(row),
      lost: list.filter(e => e.state === 'lost').sort((a, b) => b.ts - a.ts).slice(0, 30).map(row),
    };
  }

  // ── customers: what each asks about (not yet bought) and, for regulars, what they re-order and when
  function customers() {
    const open = {}; for (const e of st.enquiries || []) if (e.partyId && e.ymd >= addDays(todayYmd, -60) && enquiryState(e) !== 'converted') (open[e.partyId] ||= []).push(e);
    const interested = Object.entries(open).map(([pid, es]) => { const p = S.parties.find(x => x.id === pid); return p ? { partyId: pid, name: p.name, interests: [...new Set(es.map(what))].slice(0, 4), last: es.reduce((a, e) => Math.max(a, e.ts), 0) } : null; }).filter(Boolean).sort((a, b) => b.last - a.last).slice(0, 30);
    const next = [];
    for (const p of S.parties) {
      if (p.test || p.type === 'supplier' || p.type === 'transporter') continue;
      const pr = book ? book.profile(p) : null; if (!pr || !pr.regular || !pr.cycle || !pr.last) continue;
      const cycle = Math.max(7, Math.round(pr.cycle)), dueOn = addDays(pr.last, cycle), inDays = daysBetween(todayYmd, dueOn);
      next.push({ partyId: p.id, name: p.name, last: pr.last, cycle, dueOn, inDays, quiet: daysBetween(pr.last, todayYmd), slipping: inDays < -Math.max(14, cycle), usual: (pr.repeat || []).filter(Boolean).slice(0, 3), value365: Math.round(pr.value365 || 0) });
    }
    const ordered = next.sort((a, b) => b.value365 - a.value365);
    return { interested, due: ordered.filter(x => !x.slipping && x.inDays <= 10).sort((a, b) => a.inDays - b.inDays).slice(0, 30), slipping: ordered.filter(x => x.slipping).slice(0, 20) };
  }

  return { view: () => ({ margins: margins(), enquiries: enquiries(), customers: customers() }) };
}
