// Reads an order typed free-style — in the app's "Type the order" box or in WhatsApp "Message yourself":
//
//     Mahaveer Balod
//     TNT plating 4
//     commander brass 2 peti @1025
//     sunrise 3l chiku x6, lighter 5p
//     transport: Shree Roadlines
//
// First line = the party (name and/or city). Every other line (or comma-separated part) = one item, with its
// quantity ("4", "x6", "6 pc", "2 peti" / "2p" = 2 × the item's peti) and, optionally, a rate ("@1025",
// "rate 1025", "₹1025", "1025/-"). No rate → the rate the ERP would fill in (their last rate). No dependencies.

const norm = s => ' ' + String(s || '').toLowerCase()
  .replace(/single\s+burner/g, '1b').replace(/(\d)\s*(?:burners?|b)\b/g, '$1b')          // "3 burner", "3 B" → 3b
  .replace(/(\d)\s+(kg|ltr|lt|l|w)\b/g, '$1$2').replace(/(\d)(?:litre|liter)\b/g, '$1ltr').replace(/(\d)l\b/g, '$1ltr').replace(/(\d)lt\b/g, '$1ltr')
  .replace(/[^a-z0-9.ऀ-ॿ]+/g, ' ').replace(/(^|\s)\.+|\.+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
const toks = s => norm(s).trim().split(' ').filter(Boolean);
const STOP = new Set(['ka', 'ki', 'ke', 'wala', 'wali', 'aur', 'and', 'the', 'pc', 'pcs', 'piece', 'pieces', 'nag', 'peti', 'p', 'box', 'x', 'rate', 'rs', 'order', 'bhejo', 'bhejna', 'dena', 'de', 'do', 'chahiye']);
const isNum = w => /^\d+(\.\d+)?$/.test(w);
const nameOf = it => String(it.customer || it.internal || it.name || '').trim();
const namesOf = it => [it.customer, it.internal, it.name, it.dispatchName, it.waAlias, ...(it.mergedNames || [])].filter(Boolean).join(' ');

// ── party: name words + city words; a clear best only
export function matchParty(text, parties) {
  const w = toks(text).filter(x => !STOP.has(x) && !isNum(x) && x.length >= 2);
  if (!w.length) return { party: null, alts: [] };
  const scored = [];
  for (const p of parties || []) {
    const nt = new Set(toks(p.name)), ct = new Set(toks(p.city));
    let s = 0, hit = 0;
    for (const x of w) {
      if (nt.has(x)) { s += x.length >= 4 ? 3 : 1.5; hit++; }
      else if (ct.has(x)) { s += 2; hit++; }
      else if (x.length >= 4 && [...nt].some(y => y.length >= 4 && (y.startsWith(x) || x.startsWith(y)))) { s += 1.5; hit++; }
    }
    if (hit) scored.push({ p, s: s + hit / w.length });
  }
  scored.sort((a, b) => b.s - a.s);
  const best = scored[0];
  const clear = best && best.s >= 3 && (!scored[1] || best.s - scored[1].s >= 1);
  return { party: clear ? best.p : null, alts: scored.slice(0, 5).map(x => x.p), score: best ? best.s : 0 };
}

// ── item: the item whose names share the most words with the line (numbers that are part of a name count too)
export function matchItem(line, items, { prefer = new Set(), freq = {} } = {}) {
  const w = toks(line).filter(x => !STOP.has(x));
  const words = w.filter(x => !isNum(x));
  if (!words.length) return { item: null, alts: [], used: new Set() };
  const scored = [];
  for (const it of items || []) {
    if (it.active === false) continue;
    const t = new Set(toks(namesOf(it))), used = new Set();
    let s = 0, wordHit = 0;
    for (const x of w) {
      if (t.has(x)) { s += isNum(x) ? 1 : /\d/.test(x) ? 3 : Math.min(4, x.length / 1.5); used.add(x); if (!isNum(x)) wordHit++; }
      else if (!isNum(x) && x.length >= 3 && [...t].some(y => y.length >= 3 && (y.startsWith(x) || x.startsWith(y)))) { s += 1; used.add(x); wordHit++; }
    }
    if (!wordHit) continue;
    const extra = toks(nameOf(it)).filter(y => !used.has(y) && !STOP.has(y)).length;   // "Sunrise 3ltr Chiku" beats "… Chiku Induction" for "sunrise 3l chiku"
    s += wordHit / words.length * 2 - extra * 0.4 + (prefer.has(it.id) ? 1.5 : 0) + Math.min(1, (freq[it.id] || 0) / 200) + ((it.stock || 0) > 0 ? 0.5 : 0);
    scored.push({ it, s, used });
  }
  scored.sort((a, b) => b.s - a.s);
  const best = scored[0];
  const clear = best && best.s >= 3 && (!scored[1] || best.s - scored[1].s >= 0.75);
  return { item: clear ? best.it : null, alts: scored.slice(0, 5).map(x => x.it), used: best ? best.used : new Set(), score: best ? best.s : 0 };
}

// qty and rate from what is left of the line once the item's own words are taken out
export function qtyRate(line, used = new Set(), peti = 1) {
  let t = ' ' + String(line).toLowerCase() + ' ', rate = null, qty = null, unit = 'pc';
  const r = t.match(/(?:@|₹|rs\.?|rate|rat|r\s*=)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*\/-/);
  if (r) { rate = +(r[1] || r[2]); t = t.replace(r[0], ' '); }
  const q = t.match(/(?:x|×|\*)\s*(\d+(?:\.\d+)?)\s*(peti|p|pcs?|nag)?(?![a-z0-9])/) || t.match(/(?<![\d.])(\d+(?:\.\d+)?)\s*(peti|p|box|pcs?|piece|pieces|nag)(?![a-z])/);
  if (q) { qty = +q[1]; if (/^(peti|p|box)$/.test(q[2] || '')) { unit = 'peti'; qty *= peti || 1; } t = t.replace(q[0], ' '); }
  const nums = (norm(t).trim().split(' ').filter(x => isNum(x) && !used.has(x))).map(Number);
  if (qty === null && nums.length) qty = nums.shift();
  if (rate === null && nums.length && nums[0] >= 20) rate = nums.shift();
  return { qty, rate, unit };
}

// ctx: { parties, items, rateFor(party, item) → number, prevItemIds(party) → Set, freq: {itemId: sold}, petiOf(item) }
// → { party, partyAlts, partyText, lines: [{ raw, item, alts, qty, rate, rateGiven }], unmatched: [raw], transport, bilty }
export function parseOrderText(text, ctx) {
  const all = String(text || '').split(/\n|;/).map(s => s.trim()).filter(Boolean);
  const out = { party: null, partyAlts: [], partyText: '', lines: [], unmatched: [], transport: '', bilty: '' };
  if (!all.length) return out;
  const rest = [];
  const knownT = new Set((ctx.transports || []).map(x => norm(x).trim()).filter(Boolean));
  // a line after the party that names a transport with no label ("Mahamaya transport", "Samta Roadways"): no digits, and either a
  // transport word or a transport already used in the ERP
  const isTransport = l => !/\d/.test(l) && (/\b(transport|transporter|tpt|roadways|roadlines|road\s+lines|logistics|cargo|carriers?|travels|garage)\b/i.test(l) || knownT.has(norm(l).trim()));
  for (const l of all) {
    const tr = l.match(/^(?:transport|tpt|trans|by)\s*[:\-]?\s*(.+)$/i); if (tr) { out.transport = tr[1].trim(); continue; }
    const lr = l.match(/^(?:lr|bilty|builty|gr)\s*(?:no\.?|number)?\s*[:\-]?\s*(\S+)$/i); if (lr) { out.bilty = lr[1].trim(); continue; }
    if (rest.length && !out.transport && isTransport(l)) { out.transport = l.trim(); continue; }
    rest.push(l);
  }
  // the party: the first line (without "order", "party:"), unless it reads like an item
  let first = (rest[0] || '').replace(/^(?:sales\s+order|order|so|party)\s*[:\-]?\s*/i, '').trim();
  const pm = matchParty(first, ctx.parties);
  const looksLikeItem = /\d/.test(first) && matchItem(first, ctx.items).item;
  if (rest.length && (pm.party || !looksLikeItem)) { out.party = pm.party; out.partyAlts = pm.alts; out.partyText = first; rest.shift(); }
  const prefer = out.party && ctx.prevItemIds ? ctx.prevItemIds(out.party) : new Set();
  for (const l of rest) for (const part of l.split(/,(?!\d)|\s\+\s/).map(s => s.trim()).filter(Boolean)) {
    const m = matchItem(part, ctx.items, { prefer, freq: ctx.freq || {} });
    if (!m.item) { out.unmatched.push({ raw: part, alts: m.alts }); continue; }
    const peti = ctx.petiOf ? ctx.petiOf(m.item) : m.item.peti || 1;
    const qr = qtyRate(part, m.used, peti);
    const rate = qr.rate ?? (ctx.rateFor ? ctx.rateFor(out.party, m.item) : +m.item.sale || 0);
    out.lines.push({ raw: part, item: m.item, alts: m.alts.filter(x => x !== m.item), qty: qr.qty, rate, rateGiven: qr.rate !== null, unit: qr.unit });
  }
  return out;
}

// A short read-back of what was understood (WhatsApp)
export function describeParsed(p, inr = v => '₹' + Math.round(v || 0).toLocaleString('en-IN')) {
  const L = [];
  L.push(p.party ? `Party: *${p.party.name}*${p.party.city ? ', ' + p.party.city : ''}` : `Party: ❓ "${p.partyText || ''}"${p.partyAlts.length ? ' — did you mean: ' + p.partyAlts.slice(0, 3).map(x => x.name).join(' / ') : ''}`);
  let total = 0;
  for (const l of p.lines) { const amt = (l.qty || 0) * (l.rate || 0); total += amt; L.push(`• ${nameOf(l.item)} × ${l.qty ?? '❓'} @ ${l.rate ? inr(l.rate) : '❓'}${l.qty && l.rate ? ' = ' + inr(amt) : ''}`); }
  for (const u of p.unmatched) L.push(`• ❓ "${u.raw}"${u.alts.length ? ' — maybe ' + u.alts.slice(0, 2).map(nameOf).join(' / ') : ''}`);
  if (p.transport) L.push('Transport: ' + p.transport);
  L.push(`Total: *${inr(total)}*`);
  return L.join('\n');
}
// qty / rate of a line for an item picked by hand (one of the "did you mean" choices)
export const qtyRateFor = (raw, item) => qtyRate(raw, new Set(toks(namesOf(item))), item.peti || 1);
export const orderReady = p => !!(p.party && p.lines.length && !p.unmatched.length && p.lines.every(l => l.qty > 0));
