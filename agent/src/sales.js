// What the agent knows for sales follow-ups, rebuilt after every ERP refresh:
//   per customer — last purchase (old bills included), what they buy (items, categories, their last rate per item),
//                  lighter customer or not, their own buying cycle, regular buyer or not;
//   catalogue    — product cards ready for WhatsApp (photo + your approved description), new arrivals, slow stock,
//                  in-stock categories in season order.
// It also writes the sales messages from your templates (salesKit.mjs).
import { displayName, itemNames, activeSeasons, categoriesBlock, categoryWords, fillT, cardUnits, variantLabel, variantLines, DEFAULT_SALES_TEMPLATES, noRateCats } from '../../src/salesKit.mjs';
import { inr } from './plan.js';
import { daysBetween } from './time.js';

const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

// the imported pre-ERP sales of a party, shaped like ERP sales
export function oldSales(erp, p) {
  return [p.name, ...(p.mergedNames || [])].flatMap(n => (erp.PARTY_HISTORY?.[n]?.s || [])).filter(s => s[1] > 0)
    .map(([date, total, items]) => ({ date, total, items: (items || []).map(x => Array.isArray(x) ? { itemName: x[0], qty: x[1], rate: x[2], amount: x[1] * x[2] } : { itemName: String(x) }) }));
}

export function createSalesBook({ erp, cfg, sales, todayYmd, enquiries = [] }) {
  const S = erp.state, T = { ...DEFAULT_SALES_TEMPLATES, ...(sales?.templates || {}) };
  const catCfg = sales?.categories || [], seasons = sales?.seasons || [], lighterIds = new Set(sales?.lighterIds || []);
  const hotCats = (sales && sales.hotCats) || ['Lighter', 'Lakdi Chulha'];
  const pushCats = (sales && sales.pushCats) || ['Lakdi Chulha'];     // pushed to everyone: first in every category list and suggestion, tagged "demand zyada"
  const items = (S.items || []).filter(it => it.active !== false);
  const byId = new Map(items.map(it => [it.id, it]));
  const byName = new Map(); for (const it of S.items || []) for (const n of itemNames(it)) byName.set(String(n).toLowerCase().trim(), it);
  const lineItem = l => (l.itemId && byId.get(l.itemId)) || byName.get(String(l.itemName || '').toLowerCase().trim()) || byName.get(String(l.customerName || '').toLowerCase().trim()) || null;

  // ── catalogue
  const lastSold = {}, sold180 = {};
  const from180 = addDays(todayYmd, -180);
  for (const s of S.sales || []) {
    if (s.type === 'return') continue;
    for (const l of s.items || []) { const it = lineItem(l); if (!it) continue;
      if (!lastSold[it.id] || s.date > lastSold[it.id]) lastSold[it.id] = s.date;
      if (s.date >= from180) sold180[it.id] = (sold180[it.id] || 0) + (+l.qty || 1); }
  }
  // product cards: single items, and variant groups (one card for e.g. all Sunrise cookers)
  const cards = cardUnits(items);
  for (const c of cards) if (c.group) byId.set(c.id, c);
  const ready = it => !!(it.waOn && (it.photos || []).length && (it.group ? it.variants.length > 0 : (it.stock || 0) > 0));
  const isNew = it => !!(it.waNewUntil && it.waNewUntil >= todayYmd);
  const slowItem = it => (it.stock || 0) >= Math.max(5, it.peti || 0) && !(lastSold[it.id] && daysBetween(lastSold[it.id], todayYmd) < cfg.slowDays)
    && !(it.lastPurchDate && daysBetween(it.lastPurchDate, todayYmd) < cfg.slowDays);
  const isSlow = it => it.group ? it.members.some(slowItem) : slowItem(it);
  const soldOf = it => it.group ? it.memberIds.reduce((a, id) => a + (sold180[id] || 0), 0) : sold180[it.id] || 0;
  const rank = it => (isNew(it) ? 2000 : 0) + (isSlow(it) ? 1000 : 0) + Math.min(999, soldOf(it));
  const readyItems = cards.filter(ready);
  // photos go cheapest first (a variant card counts at its cheapest variant); suggestions to regular buyers go by rank
  const priceOf = it => { const r = (it.group ? it.variants : [it]).map(v => +v.sale || 0).filter(x => x > 0); return r.length ? Math.min(...r) : Infinity; };
  const cardsIn = cat => readyItems.filter(it => it.cat === cat).sort((a, b) => priceOf(a) - priceOf(b) || displayName(a).localeCompare(displayName(b)));
  const rankedIn = cat => readyItems.filter(it => it.cat === cat).sort((a, b) => rank(b) - rank(a) || displayName(a).localeCompare(displayName(b)));

  // categories we can show photos of (a ready product card in stock), the season's first (on a given day) — a category
  // with stock but no ready card (e.g. Spares) is not offered, since writing its name would get no photos back.
  // (With no ready cards at all yet, categories with stock are listed, as before cards existed.)
  const readyCats = new Set(readyItems.map(it => it.cat));
  const stockCats = readyCats.size ? readyCats : new Set(items.filter(it => (it.stock || 0) > 0).map(it => it.cat));
  const catsOn = ymd => {
    const sc = new Set(activeSeasons(ymd, seasons).flatMap(s => s.cats));
    const list = catCfg.filter(c => stockCats.has(c.cat)), pushed = list.filter(c => pushCats.includes(c.cat)), rest = list.filter(c => !pushCats.includes(c.cat));
    return [...pushed, ...rest.filter(c => sc.has(c.cat)), ...rest.filter(c => !sc.has(c.cat))];
  };
  // only: a message about one product (lighter, lakdi chulha) takes only a season line about that product, never another product's
  const seasonLine = (ymd, only = null) => { const s = activeSeasons(ymd, seasons).find(x => x.line && (only ? x.cats.includes(only) : x.cats.some(c => stockCats.has(c)))); return s ? s.line : ''; };

  // ── customers
  // a category is sold when it is in Settings → Sales messages (take one out, e.g. Tower Fan, and the agent stops mentioning it)
  const sellingCats = new Set(catCfg.map(c => c.cat)), selling = cat => !sellingCats.size || sellingCats.has(cat);
  const oldBillItem = (bills, last) => {                     // old bills keep names only: the first one we still sell
    if (!last) return '';
    for (const part of String(bills.find(b => b.date === last)?.items || '').split(',')) {
      const name = part.replace(/[×x]\s*\d+\s*$/i, '').trim(); if (!name) continue;
      const it = byName.get(name.toLowerCase()); if (!it || selling(it.cat)) return it ? displayName(it) || name : name;
    }
    return '';
  };
  // sales from before the ERP (the imported history): the same purchases, so an old customer is never "new"
  const loose = n => String(n || '').toLowerCase().replace(/\baj\b|brass top/g, ' ').replace(/[^a-z0-9.]+/g, '');
  const byLoose = new Map(); for (const [n, it] of byName) if (!byLoose.has(loose(n))) byLoose.set(loose(n), it);
  const guessCat = n => /lighter/i.test(n) ? 'Lighter' : /lakdi/i.test(n) ? 'Lakdi Chulha' : /infrared/i.test(n) ? 'Infrared' : /^\s*\d\s*b\b/i.test(n) ? 'Gas Stove' : null;
  const profiles = new Map();
  function profile(p) {
    if (profiles.has(p.id)) return profiles.get(p.id);
    const bills = erp.getPartyBills(p).filter(b => b.date >= '2000');
    const billDates = bills.map(b => b.date);
    const catValue = {}, catLast = {}, bought = new Set(), lastRate = {}, itemDates = {};
    let lastItem = '', lastDate = '';
    const own = (S.sales || []).filter(s => s.partyId === p.id && s.type !== 'return');
    const seen = new Set(own.map(s => s.date + '|' + Math.round(s.total)));                 // the first ERP days overlap the import
    const old = oldSales(erp, p).filter(s => !seen.has(s.date + '|' + Math.round(s.total)));
    for (const s of [...old, ...own]) {
      for (const l of s.items || []) {
        const it = lineItem(l) || byLoose.get(loose(l.itemName));
        if (!it) { const c = guessCat(l.itemName || ''); if (c) { catValue[c] = (catValue[c] || 0) + (+l.amount || 1); if (!catLast[c] || s.date > catLast[c]) catLast[c] = s.date; } continue; }
        bought.add(it.id); catValue[it.cat] = (catValue[it.cat] || 0) + (+l.amount || (+l.qty || 1) * (+l.rate || 0));
        if (!catLast[it.cat] || s.date > catLast[it.cat]) catLast[it.cat] = s.date;
        (itemDates[it.id] ||= new Set()).add(s.date);
        if (s.date >= lastDate) { if (+l.rate > 0) lastRate[it.id] = +l.rate; if (selling(it.cat)) { lastDate = s.date; lastItem = displayName(it) || l.customerName || l.itemName; } }   // "last item" = the latest one we still sell
        else if (+l.rate > 0 && lastRate[it.id] === undefined) lastRate[it.id] = +l.rate;
      }
    }
    for (const b of bills) if (typeof b.items === 'string') for (const part of b.items.split(',')) {     // old bills: names only
      const it = byName.get(part.replace(/[×x]\s*\d+\s*$/i, '').trim().toLowerCase()); if (it) { bought.add(it.id); catValue[it.cat] = (catValue[it.cat] || 0) + 1; }
    }
    const total = Object.values(catValue).reduce((a, b) => a + b, 0);
    const dates = [...new Set([...billDates, ...old.map(s => s.date), ...own.map(s => s.date)])].sort();
    const recent = dates.filter(d => d >= addDays(todayYmd, -365)), gaps = recent.slice(1).map((d, i) => daysBetween(recent[i], d)).filter(g => g > 0);
    const last = dates.at(-1) || null, yearAgo = addDays(todayYmd, -365);
    const pr = {
      value365: [...old, ...own].filter(s => s.date >= yearAgo).reduce((a, s) => a + (+s.total || 0), 0),
      last, count: dates.length, lastItem: lastItem || oldBillItem(bills, last),
      cats: Object.entries(catValue).sort((a, b) => b[1] - a[1]).map(([c]) => c), bought, lastRate,
      lighter: lighterIds.has(p.id) || (total > 0 && (catValue.Lighter || 0) / total > 0.5),
      // Lakdi Chulha buyers (a third of what they buy, or one in the last 6 months): same 15-day rhythm as lighter customers
      lakdi: total > 0 && ((catValue['Lakdi Chulha'] || 0) / total > 0.3 || (catLast['Lakdi Chulha'] || '') >= addDays(todayYmd, -180)),
      // anyone who bought a high-demand category in the last year goes first in the queue (Settings → hotCats)
      hot: hotCats.some(c => (catLast[c] || '') >= addDays(todayYmd, -365)) || lighterIds.has(p.id),
      // what they keep re-ordering: items bought on 2+ different days that we still sell, most often first
      repeat: Object.entries(itemDates).filter(([, d]) => d.size >= 2).map(([id, d]) => ({ it: S.items.find(x => x.id === id), n: d.size })).filter(x => x.it && selling(x.it.cat) && (x.it.stock || 0) > 0).sort((a, b) => b.n - a.n).slice(0, 3).map(x => displayName(x.it) || x.it.name),
      // what they asked about in the last 60 days and have not bought: suggested first
      asked: enquiries.filter(e => e.partyId === p.id && e.ymd >= addDays(todayYmd, -60)).sort((a, b) => b.ts - a.ts),
      cycle: gaps.length >= 2 ? median(gaps) : null,
      regular: dates.length >= 3 && !!last && daysBetween(last, todayYmd) <= 90,
      // worth showing new products to: buys often or buys a lot (the last year)
      good: recent.length >= 3 || [...old, ...own].filter(s => s.date >= yearAgo).reduce((a, s) => a + (+s.total || 0), 0) >= 26000,
    };
    profiles.set(p.id, pr); return pr;
  }

  // a single item: one rate (the customer's last, else the list rate); a variant group: [{name, rate}] for each variant in stock
  const noRates = noRateCats(sales && sales.categories);
  const rate1 = (pr, it) => (pr && pr.lastRate[it.id]) || (+it.sale > 0 ? +it.sale : null);
  const rateFor = (pr, it) => {
    if (it.waRate === false || noRates.has(it.cat)) return null;
    if (!it.group) return rate1(pr, it);
    // every variant in stock is listed; one without a rate shows its name only
    const list = it.variants.map(v => ({ name: variantLabel(v, it.name), rate: rate1(pr, v) }));
    return list.some(x => x.rate) ? list : null;
  };
  const ratesOf = r => Array.isArray(r) ? r.map(x => x.rate) : r ? [r] : [];
  const bought = (pr, it) => it.group ? it.memberIds.some(id => pr.bought.has(id)) : pr.bought.has(it.id);
  // what to show a regular buyer next: something in the categories they buy that they haven't bought, not shown lately;
  // new arrivals and slow stock first; a gas stove buyer is offered spares every other time
  function recommendFor(pr, avoid = new Set(), round = 0) {
    for (const e of pr.asked || []) {                         // something they asked about and did not order: first
      const ids = e.itemIds && e.itemIds.length ? e.itemIds : null;
      const it = ids ? ids.map(id => byId.get(id)).find(x => x && ready(x) && !bought(pr, x) && !avoid.has(x.id)) : e.cat ? rankedIn(e.cat).find(x => !bought(pr, x) && !avoid.has(x.id)) : null;
      if (it) return it;
    }
    const cats = [...new Set([...pushCats, ...pr.cats])];     // the pushed category first, even for someone who never bought it
    if (cats.includes('Gas Stove') && round % 2 === 1 && !cats.includes('Spares')) cats.unshift('Spares');
    for (const c of cats) { const it = rankedIn(c).find(x => !bought(pr, x) && !avoid.has(x.id)); if (it) return it; }
    return null;
  }
  const newArrivals = () => readyItems.filter(isNew);

  // ── message text
  const cardVars = (it, rate) => ({ itemName: displayName(it), desc: String(it.waDesc || '').trim(),
    rateLine: it.group ? '\n' + variantLines(Array.isArray(rate) ? rate : null, it) : rate ? `\nRate: ${inr(rate)}` : '' });
  const cardText = (it, rate) => fillT(T.card, cardVars(it, rate)).trim();
  const commonVars = (ymd, extra = {}) => {
    const cs = catsOn(ymd), sl = seasonLine(ymd);
    return { categories: cs.map(c => `${c.emoji ? c.emoji + ' ' : '• '}${c.cat}${pushCats.includes(c.cat) ? ' — abhi demand zyada hai 🔥' : ''}`).join('\n'), categoryWords: categoryWords(cs.slice(0, 6)), example: (cs[0] || {}).word || 'gas stove', seasonLine: sl ? sl + '\n' : '', ...extra };
  };
  // cand: a sales item of the calendar — { tpl, round, day, daysSince, lastItem, itemId, rate }
  function render(cand) {
    const ymd = cand.day || todayYmd;
    const v = commonVars(ymd, { days: cand.daysSince ?? '', lastItem: cand.lastItem || 'pichhla maal' });
    if (cand.tpl === 'lighter' || cand.tpl === 'lakdi') { const sl = seasonLine(ymd, cand.tpl === 'lighter' ? 'Lighter' : 'Lakdi Chulha'); v.seasonLine = sl ? sl + '\n' : ''; }
    if (cand.itemId && byId.get(cand.itemId)) Object.assign(v, cardVars(byId.get(cand.itemId), cand.rate));
    let key = cand.tpl || 'lapsed';
    if (key === 'recommend' && cand.more && cand.more.length && T.recommendMany) {       // 2–3 products: one album, this text under it
      const all = [{ itemId: cand.itemId, rate: cand.rate }, ...cand.more].map(x => ({ it: byId.get(x.itemId), rate: x.rate })).filter(x => x.it);
      const nums = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];
      v.itemsList = all.map((x, i) => { const rs = ratesOf(x.rate); return `${nums[i] || '•'} *${displayName(x.it)}*${rs.length ? ' — ' + rs.map(inr).join(' / ') : ''}`; }).join('\n');
      key = 'recommendMany';
    }
    if (key === 'lapsed') key = ['lapsed', 'lapsed2', 'lapsed3'][Math.min(2, cand.round || 0)];
    else if (key === 'lighter') key = ['lighter', 'lighter2', 'lighter3'][(cand.round || 0) % 3];      // not the same words every time
    else if (key === 'lakdi') key = ['lakdi', 'lakdi2'][(cand.round || 0) % 2];
    return fillT(T[key] || T.lapsed, v).trim();
  }
  // after a thank-you for a payment of half or more: what they re-order regularly, and the way to explore more
  const offerText = (pr, ymd) => {
    const v = commonVars(ymd, {}), rep = pr && pr.repeat && pr.repeat.length ? pr.repeat : [];
    return fillT(rep.length ? T.thanksOffer : T.thanksOffer2, { ...v, repeatList: rep.map(n => `*${n}*`).join(', ') }).trim();
  };
  const orderLine = ymd => {
    const sl = seasonLine(ymd), cs = catsOn(ymd).slice(0, 3).map(c => c.cat.toLowerCase());
    return T.orderLine ? fillT(T.orderLine, { featured: sl || (cs.length ? cs.join(', ') + ' sab available hai.' : '') }).trim() : '';
  };
  // the last line of payment reminders: the words to write back to see our products (categories in stock)
  const exploreLine = ymd => { const cs = catsOn(ymd); return T.exploreLine && cs.length ? fillT(T.exploreLine, { categoryWords: categoryWords(cs.slice(0, 6)) }).trim() : ''; };

  return { profile, rateFor, ratesOf, bought, cards, recommendFor, newArrivals, cardsIn, priceOf, catsOn, readyItems, byId, isNew, isSlow, render, offerText, cardText, orderLine, exploreLine, commonVars, T, catCfg,
    slowItems: () => items.filter(isSlow), sold180, lastSold };
}
