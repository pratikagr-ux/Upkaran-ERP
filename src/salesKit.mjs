// Sales follow-ups: the wording, the product categories and the words customers use for them, the seasons, and the
// keyword "understanding" of replies. Shared by the app (Settings, test box) and the WhatsApp agent. No AI: what the
// agent does not understand goes to you, and you teach it new words from the app.

// ── Message templates (you review and edit these in WhatsApp Agent → Settings → Sales messages) ──────────────────
// {categories} = in-stock categories, one per line with emoji · {categoryWords} = *gas stove*, *cooker*, …
// {example} = a category word · {seasonLine} = the season's line (or nothing) · {days} = days since their last purchase
// {lastItem} = what they last bought · {itemName} {desc} {rateLine} = a product card · {category} {n} = cards just sent
export const DEFAULT_SALES_TEMPLATES = {
  lapsed: 'Namaste Bhaiya 🙏\nKaafi din ho gaye, apna koi kaam nahi hua hai. Abhi kya requirement hai, bataiye.\n{seasonLine}\nHamare paas abhi available hai:\n{categories}\n\nJo dekhna ho uska naam likh dijiye (jaise *{example}*), photo bhej denge 📸',
  lapsed2: 'Namaste Bhaiya 🙏\nKaise hain? Dukaan ke liye kuch maal chahiye to bataiye.\n{seasonLine}\nAbhi stock mein hai:\n{categories}\n\nKisi bhi cheez ka naam likhiye, photo aur details bhej denge.',
  lapsed3: 'Namaste Bhaiya 🙏\nBas yaad dilane ke liye — Upkaran se kuch bhi chahiye to ek message kar dijiye.\n{seasonLine}\n{categories}\n\nNaam likhiye (jaise *{example}*), hum photo bhej denge 🙏',
  lighter: 'Namaste Bhaiya 🙏\nLighter mein koi requirement?\nRates badh rahe hain, demand achhi hai abhi.\n{seasonLine}Kitni peti bhej dein?',
  lighter2: 'Namaste Bhaiya 🙏\nLighter ka stock kaisa hai? Abhi demand achhi chal rahi hai aur rates badh rahe hain — time pe order kar lijiye to faayda rahega.',
  lighter3: 'Bhaiya namaste 🙏\nLighter ki koi zarurat ho to bataiye, rates badhne wale hain. Kitni peti bhej dein?',
  lakdi: 'Namaste Bhaiya 🙏\nLakdi chulha mein koi requirement?\nAbhi demand bahut achhi hai, rates bhi badh rahe hain.\n{seasonLine}Kitne bhej dein?',
  lakdi2: 'Bhaiya namaste 🙏\nThand mein lakdi chulha ki demand tez hai. Stock kar lijiye — bataiye kitne bhej dein?',
  thanksOffer: 'Namaste Bhaiya 🙏\nAapke regular items — {repeatList} — ka stock ready hai. Naya order bhejna ho to bata dijiye, kitna bhej dein?\nKuch aur dekhna ho to naam likhiye: {categoryWords}',
  thanksOffer2: 'Namaste Bhaiya 🙏\nAgla order bhi bata dijiye, naya stock aaya hua hai.\nKuch dekhna ho to naam likhiye: {categoryWords}',
  cycle: 'Namaste Bhaiya 🙏\nAapka agla order aane ka time ho gaya hai — {lastItem} ka stock kaisa hai? Bataiye kya bhej dein.\n{seasonLine}Kuch aur dekhna ho to naam likhiye: {categoryWords}',
  intro: 'Namaste 🙏 Main Pratik, Upkaran (Raipur) se.\nHum {categoryWords} ke wholesale supplier hain.\nKuch bhi dekhna ho to bas category ka naam likh dijiye, photo aur details bhej denge.\n-Pratik Agrawal, Upkaran- Raipur',
  winback: 'Namaste Bhaiya 🙏\nBahut din ho gaye aapse kaam nahi hua. Agar humse koi dikkat hui ho to zaroor bataiye, hum theek karenge.\nAbhi kuch chahiye to bataiye — {categoryWords} sab available hai.',
  recommend: 'Namaste Bhaiya 🙏 Hamare kuchh popular models jo aap order kar sakte hain 👇\n*{itemName}*\n{desc}{rateLine}\n\n👉 *more* likhiye — is tarah ke aur models\n👉 Dusri cheezein dekhni ho to naam likhiye: {categoryWords}\n👉 *order* likhiye — order dena ho to',
  recommendMany: 'Namaste Bhaiya 🙏 Hamare kuchh popular models jo aap order kar sakte hain 👇\n{itemsList}\n\n👉 *more* likhiye — is tarah ke aur models\n👉 Dusri cheezein dekhni ho to naam likhiye: {categoryWords}\n👉 *order* likhiye — model aur quantity ke saath',
  newArrival: 'Namaste Bhaiya 🙏 *Naya model aaya hai!*\n*{itemName}*\n{desc}{rateLine}\n\n👉 *more* likhiye — is tarah ke aur models\n👉 Dusri cheezein dekhni ho to naam likhiye: {categoryWords}\n👉 *order* likhiye — order dena ho to',
  card: '*{itemName}*\n{desc}{rateLine}',
  catalogDesc: '{desc}{modelsLine}\n\nRate aur order ke liye WhatsApp par message kijiye 🙏',
  afterCards: 'Yeh {category} ke {n} model hain 👆\n{moreLine}Order ke liye model aur quantity likh dijiye (jaise *{example} 10 pc*).{sparesLine}',
  sparesLine: '\n\nGas stove ke spares bhi milte hain (burner, knob, pipe…) — *spares* likhiye.',
  categoryList: 'Ji bhaiya 🙏 Hamare paas yeh sab hai:\n{categories}\n\nJo dekhna ho uska naam likh dijiye.',
  noMore: 'Ji bhaiya, {category} ke abhi itne hi model hain 🙏 Dusri category dekhni ho to naam likhiye:\n{categoryWords}',
  notNow: 'Theek hai bhaiya 🙏 Jab bhi zarurat ho, bas ek message kar dijiye.',
  orderAck: 'Ji bhaiya 🙏 Order note kar liya hai. Pratik confirm karke batayenge.',
  leadGreet: 'Namaste 🙏 Upkaran (Raipur) se Pratik. Bataiye, aap kahan se bol rahe hain aur kya requirement hai?',
  leadRange: 'Hamare paas {categoryWords} bhi hai. Rate aur order ke liye apna naam, dukaan aur shehar bata dijiye 🙏\n-Pratik Agrawal, Upkaran- Raipur',
  orderLine: 'Naya order ho to bhi bata dijiye 🙏 {featured}',
  exploreLine: 'Hamare products dekhne ke liye inme se koi naam likhiye: {categoryWords}',
  dispatch: 'Namaste Bhaiya 🙏 Aapka maal dispatch ho gaya hai:\n{items}\n{transportLine}Bill: *{total}*',
  received: 'Namaste Bhaiya 🙏 {date} ko bheja maal mil gaya?\n{items}\nSab sahi salamat hai na? Kuch kam ya toota ho to bata dijiye.',
};
export const SALES_TEMPLATE_LABELS = {
  lapsed: 'No purchase in 30+ days (1st message)', lapsed2: '… 2nd message', lapsed3: '… 3rd message onwards',
  lighter: 'Lighter customers (every 15 days) — 1st message', lighter2: '… 2nd message', lighter3: '… 3rd message onwards', lakdi: 'Lakdi chulha customers (every 15 days) — 1st message', lakdi2: '… 2nd message onwards',
  thanksOffer: 'After a thank-you (paid half or more): their regular items + explore', thanksOffer2: '… when they have no regular item yet', cycle: 'Regular customer: their usual order time', intro: 'Never bought (introduction, once a month)',
  winback: 'Win-back (90+ days; you pick it case by case)', recommend: 'Recommendation (photo caption, regular buyers)', recommendMany: 'Recommendation of 2–3 products (caption under the photo album)', newArrival: 'New arrival (photo caption)',
  card: 'Product photo caption', catalogDesc: 'WhatsApp catalogue: product description (no rates; {modelsLine} = the models of a variant group)', afterCards: 'After the photos', sparesLine: 'Gas stove spares line', categoryList: 'Reply to "2" / "kya kya hai"',
  noMore: 'No more models in that category', notNow: 'Reply to "abhi nahi chahiye" (after a sales message)', orderAck: 'Order received (you are told)',
  leadGreet: 'New number: first reply', leadRange: 'New number: after photos', orderLine: 'Line added to payment reminders', dispatch: 'Dispatch message (sent when a sale is entered in the ERP)', received: 'A few days after dispatch: "maal mil gaya?"',
  exploreLine: 'Last line of every payment reminder (product words to write back)',
};

// ── Categories: the words customers use for each (longest match wins, so "lakdi chulha" beats "chulha") ────────────
// categories whose rates are never shown on WhatsApp
export const noRateCats = categories => new Set((categories || []).filter(c => c.noRates).map(c => c.cat));
export const DEFAULT_SALES_CATEGORIES = [
  { cat: 'Gas Stove', emoji: '🔥', word: 'gas stove', keywords: ['gas stove', 'gas', 'stove', 'chulha', 'gas chulha', 'burner wala', '2 burner', '3 burner', '4 burner', 'glass top', 'steel top', 'brass'] },
  { cat: 'Pressure Cooker', emoji: '🍲', word: 'cooker', keywords: ['cooker', 'pressure cooker', 'kukar', 'cookar', 'coocker'] },
  { cat: 'Induction Cooker', emoji: '⚡', word: 'induction', keywords: ['induction', 'induction cooker', 'induksan'] },
  { cat: 'Infrared', emoji: '♨️', word: 'infrared', keywords: ['infrared', 'infra red', 'ir cooker'], noRates: true },
  { cat: 'Lakdi Chulha', emoji: '🪵', word: 'lakdi chulha', keywords: ['lakdi', 'lakdi chulha', 'lakdi ka chulha', 'wood stove', 'lakdi wala'], noRates: true },
  { cat: 'Lighter', emoji: '🔦', word: 'lighter', keywords: ['lighter', 'laiter', 'lightar', 'gas lighter'], noRates: true },
  { cat: 'Tower Fan', emoji: '🌀', word: 'fan', keywords: ['fan', 'tower fan', 'pankha'] },
  { cat: 'Spares', emoji: '🔧', word: 'spares', keywords: ['spare', 'spares', 'parts', 'part', 'knob', 'nozzle', 'pipe', 'regulator', 'gasket', 'whistle', 'seeti', 'burner', 'pan support'] },
];

// ── Seasons and occasions (MM-DD, every year): their categories come first and their line is added ──────────────
export const DEFAULT_SEASONS = [
  { name: 'Garmi', from: '02-15', to: '04-30', cats: ['Tower Fan'], line: 'Garmi aa rahi hai — tower fan ka stock kar lijiye 🌀' },
  { name: 'Thand', from: '10-15', to: '12-31', cats: ['Lakdi Chulha', 'Infrared'], line: 'Thand ka season hai — lakdi chulha ki demand badh rahi hai 🪵' },
  { name: 'Diwali', from: '09-25', to: '10-25', cats: ['Gas Stove', 'Pressure Cooker'], line: 'Diwali aa rahi hai — gas stove aur cooker ka stock pehle se kar lijiye 🪔' },
  { name: 'Shaadi', from: '11-01', to: '02-28', cats: ['Gas Stove', 'Pressure Cooker'], line: 'Shaadi ka season hai — gift ke liye gas stove aur cooker khoob chal rahe hain 🎁' },
  { name: 'Shaadi (garmi)', from: '04-15', to: '05-31', cats: ['Gas Stove', 'Pressure Cooker'], line: 'Shaadi ka season hai — gift ke liye gas stove aur cooker khoob chal rahe hain 🎁' },
];

const str = (v, max) => String(v ?? '').slice(0, max);
const MMDD = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export function sanitizeSales(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const templates = {};
  for (const k of Object.keys(DEFAULT_SALES_TEMPLATES)) {
    const v = r.templates && typeof r.templates[k] === 'string' ? r.templates[k].slice(0, 900) : null;
    templates[k] = v !== null && (v.trim() || k === 'sparesLine' || k === 'orderLine' || k === 'exploreLine') ? v : DEFAULT_SALES_TEMPLATES[k];
  }
  const categories = (Array.isArray(r.categories) ? r.categories : DEFAULT_SALES_CATEGORIES).slice(0, 30).map(c => ({
    cat: str(c.cat, 40).trim(), emoji: str(c.emoji, 8), word: str(c.word || c.cat, 30).trim().toLowerCase(),
    keywords: (Array.isArray(c.keywords) ? c.keywords : String(c.keywords || '').split(',')).map(k => String(k).trim().toLowerCase().slice(0, 40)).filter(Boolean).slice(0, 60),
    ...(c.noRates ? { noRates: true } : {}),                                       // rates keep changing: photos and messages never show one
  })).filter(c => c.cat);
  const seasons = (Array.isArray(r.seasons) ? r.seasons : DEFAULT_SEASONS).slice(0, 20).map(s => ({
    name: str(s.name, 40), from: MMDD.test(s.from) ? s.from : '01-01', to: MMDD.test(s.to) ? s.to : '12-31',
    cats: (Array.isArray(s.cats) ? s.cats : []).map(c => str(c, 40)).filter(Boolean).slice(0, 10), line: str(s.line, 200),
  }));
  const lighterIds = (Array.isArray(r.lighterIds) ? r.lighterIds : []).map(x => str(x, 60)).filter(Boolean).slice(0, 500);
  return { templates, categories, seasons, lighterIds };
}

export const fillT = (tpl, v) => String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m))
  .replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');

// Seasons running on this date (a season may wrap the year end, e.g. 11-01 → 02-28)
export function activeSeasons(ymd, seasons) {
  const md = String(ymd).slice(5);
  return (seasons || []).filter(s => s.from <= s.to ? md >= s.from && md <= s.to : md >= s.from || md <= s.to);
}

const normText = s => ' ' + String(s || '').toLowerCase().replace(/(\d)\s+(kg|ltr|l|w)\b/g, '$1$2').replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
const hasWord = (t, kw) => { const k = normText(kw).trim(); return !!k && t.includes(' ' + k + ' '); };

// The best category for a message (longest keyword found), or null.
export function matchCategory(text, categories) {
  const t = normText(text); let best = null;
  for (const c of categories || []) for (const kw of c.keywords) if (hasWord(t, kw) && (!best || kw.length > best.kw.length)) best = { cat: c.cat, kw };
  return best;
}

// Product words: the item's names minus words that only say the category ("gas", "stove", …)
const STOP = new Set(['the', 'and', 'with', 'wala', 'wali', 'ka', 'ki', 'ke', 'hai', 'kya', 'rate', 'price', 'bhejo', 'bhej', 'do', 'dijiye', 'chahiye', 'photo', 'pic', 'dikhao', 'bataiye', 'batao', 'mein', 'me', 'pc', 'pcs', 'piece', 'peti', 'nag', 'box']);
const tokensOf = s => normText(s).trim().split(' ').filter(w => w && !STOP.has(w) && (w.length >= 2 || /\d/.test(w)));
export const itemNames = it => [it.customer, it.internal, it.name, it.waAlias, ...(it.mergedNames || [])].filter(Boolean);
export const displayName = it => String(it.customer || it.internal || it.name || '').trim();

// ── Variant groups: items with the same `waGroup` (e.g. all 12 Sunrise cookers: 2/3/5 ltr, Chiku/Handi, induction)
// make ONE product card — the photo, description, "show rate" and "ready" of the group's main item (the one with a
// photo) — and the caption lists every variant in stock (with each one's rate when rates are shown).
export const groupKey = it => String(it.waGroup || '').trim().toLowerCase();
const sizeOf = s => { const m = String(s).match(/(\d+(?:\.\d+)?)/); return m ? +m[1] : 0; };
// the variant's own words: its name without the group's words ("2ltr Sunrise Chiku Induction" in "Sunrise" → "2 ltr Chiku Induction")
export function variantLabel(it, group) {
  const g = new Set(normText(group).split(' ').filter(Boolean));
  // a word goes when all its parts are in the group's name ("2.4kg" in "… 2.4kg"); "3B" goes in a "3 Burner …" group
  const inGroup = w => { const parts = normText(w).trim().split(' ').filter(Boolean); const b = parts.length === 1 && parts[0].match(/^(\d+)b$/);
    return b ? g.has('burner') && (g.has(b[1]) || (b[1] === '1' && g.has('single'))) : parts.length > 0 && parts.every(p => g.has(p)); };
  const words = displayName(it).split(/\s+/).filter(w => w && !inGroup(w));
  return (words.join(' ') || displayName(it)).replace(/^(\d+(?:\.\d+)?)(ltr|l|kg|b)\b/i, '$1 $2');
}
function groupCard(members) {
  const photo = m => (m.photos || []).length > 0;
  const lead = members.find(m => m.waOn && photo(m)) || members.find(photo) || members[0];
  const name = String(lead.waGroup || '').trim() || displayName(lead);
  const order = (a, b) => sizeOf(displayName(a)) - sizeOf(displayName(b)) || displayName(a).localeCompare(displayName(b));
  const variants = members.filter(m => (m.stock || 0) > 0).sort(order);
  const maxOf = k => members.map(m => m[k]).filter(Boolean).sort().at(-1);
  return { id: 'g:' + groupKey(lead).replace(/\s+/g, '-'), group: true, name, customer: name, cat: lead.cat, lead, members: [...members].sort(order), variants, memberIds: members.map(m => m.id),
    photos: lead.photos || [], waDesc: lead.waDesc, waRate: lead.waRate, waOn: lead.waOn, waNewUntil: maxOf('waNewUntil'), lastPurchDate: maxOf('lastPurchDate'),
    waAlias: [lead.waAlias, ...members.map(displayName)].filter(Boolean).join(', '), stock: variants.reduce((a, m) => a + (m.stock || 0), 0), peti: lead.peti,
    sale: variants.length ? Math.min(...variants.map(m => +m.sale || Infinity)) : +lead.sale || 0 };
}
// items → product cards: a variant group becomes one card (in the place of its first item), the rest stay as they are
export function cardUnits(items) {
  const groups = new Map(), out = [];
  for (const it of items || []) { const k = groupKey(it); if (!k) { out.push(it); continue; } if (!groups.has(k)) { groups.set(k, []); out.push(k); } groups.get(k).push(it); }
  return out.map(x => typeof x === 'string' ? groupCard(groups.get(x)) : x);
}
// the variant lines of a group card: with rates [{name, rate}] or names only
export const variantLines = (rates, card) => Array.isArray(rates) && rates.length ? rates.map(r => `• ${r.name}${r.rate ? ' – ₹' + Math.round(r.rate).toLocaleString('en-IN') : ''}`).join('\n')
  : card && card.group ? card.variants.map(v => '• ' + variantLabel(v, card.name)).join('\n') : '';

// Products that match the words of a message. Returns [{item, score}] best first; only items you made ready for WhatsApp.
export function matchProducts(text, items, categories) {
  const words = tokensOf(text);
  const catWords = new Set((categories || []).flatMap(c => c.keywords.flatMap(k => tokensOf(k))));
  const specific = words.filter(w => !catWords.has(w) || /\d/.test(w));
  if (!specific.length) return [];
  const out = [];
  for (const it of items || []) {
    const toks = new Set(itemNames(it).flatMap(tokensOf));
    let score = 0, hits = 0, wordHit = false;          // a bare number ("2") never picks a product on its own: "2 baar" is not "2 Burner"
    for (const w of specific) {
      if (toks.has(w)) { score += /\d/.test(w) ? 2 : Math.min(4, w.length / 2); hits++; if (!PURE_NUM.test(w)) wordHit = true; }
      else if (w.length >= 4 && !PURE_NUM.test(w) && [...toks].some(x => x.length >= 4 && (x.startsWith(w) || w.startsWith(x)))) { score += 1; hits++; wordHit = true; }
    }
    for (const w of words) if (catWords.has(w) && toks.has(w)) { score += 0.5; if (!PURE_NUM.test(w)) wordHit = true; }
    if (hits && wordHit) out.push({ item: it, score });
  }
  return out.filter(x => x.score >= 2).sort((a, b) => b.score - a.score);
}
const PURE_NUM = /^\d+(\.\d+)?$/;
// "rate kya hai?", "iska price batao": nothing but a rate question
const RATE_FILLER = / (rate|price|kitne|kitna|ka|ki|ke|kimat|keemat|daam|dam|kya|hai|he|batao|bataiye|bata|dijiye|do|bhai|bhaiya|ji|sir|iska|iski|iske|is|ye|yeh|wala|wali|रेट|कीमत|दाम|क्या|है|का|की)(?= )/g;

// Menu words at the end of every sales message
export const MENU = {
  // "1" / "2" are menu words only right after we sent photos or a sales message (ctx.menuOpen); otherwise a number is a quantity
  more: /^\s*(more|mor|aur|aur dikhao|aur bhejo|aur model|aur models|next|aage)\s*[.!]*\s*$/i,
  categories: /^\s*(category|categories|list|dusri|dusri category|aur kya hai|kya kya hai|kya kya milta hai|range)\s*[.!?]*\s*$/i,
  order: /\b(order|ordr|odar|booking)\b|ऑर्डर|आर्डर/i,
  qty: /\b(\d{1,4})\s*(pc|pcs|piece|pieces|peti|pety|nag|box|dozen|darjan|set|sets|carton|kart[oa]n)\b|(\d{1,4})\s*(नग|पेटी|पीस)/i,
  rate: /\b(rate|price|kitne ka|kitna ka|kimat|keemat|daam|dam)\b|रेट|कीमत|दाम/i,
  notNow: /\b(abhi nahi|abhi nhi|abhi nai|nahi chahiye|nhi chahiye|nahi chaiye|nhi chaiye|zarurat nahi|jarurat nahi|zaroorat nahi|jarurat nhi|zarurat nhi|baad me|baad mein|bad me|stock hai|maal hai abhi|abhi to hai|abhi toh hai|abhi hai|abhi rakha hai|pada hai|padi hai|pade hai|nahi lagega|nahi lagegi|nhi lagega|nhi lagegi|bata denge|bata dunga|bata deta|batate hai|batayenge|batata hu|batata hun|filhal nahi|filhaal nahi|not now|later|abhi bas|abhi rehne do|rehne do)\b|अभी नहीं|अभी है|अभी तो है|बाद में|जरूरत नहीं|ज़रूरत नहीं|नहीं चाहिए|बता देंगे|बता दूंगा/i,
};
// "abhi to hai ji", "baad mein": not now — but "stock hai kya?" is a question, not a no
export const isNotNow = t => MENU.notNow.test(String(t || '')) && !/\b(kya|kyaa|kitna|kitne)\b|\?|क्या/i.test(String(t || ''));
// "bhej dijiye 2", "4 ko 2 karke bhej dijiye": an order verb with a quantity
const ORDER_VERB = /\b(bhej dijiye|bhej dijie|bhej dijiyega|bhej dena|bhej do|bhejo|bhejiye|bhejna|bhijwa dijiye|bhijwa do|de dijiye|de dena|chahiye|chaiye|chahie|lagega|lagegi|lagenge|rakh dijiye|rakh dena|pack kar|packing kar|dispatch)\b|भेज दीजिए|भेज दो|भेजिए|चाहिए|लगेगा|लगेंगे/i;
// numbers that can be a quantity: 1–999, not part of a size, weight, burner count, amount or date
function qtyNumbers(t) {
  const out = [], re = /(^|[^\d.₹/-])(\d{1,3})(?![\d.,/:-])(\s*([a-z\u0900-\u097f]+))?/gi;
  let m;
  while ((m = re.exec(t))) {
    const unit = String(m[4] || '').toLowerCase();
    if (/^(b|burner|burners|ltr|lt|l|litre|liter|kg|g|gm|w|watt|mm|cm|inch|rs|rupay|rupaye|rupee|rupees|din|days|day|tarikh|baje|bje|baar|bar|time|times|saal|mahina|mahine|hafte|ka|ki|ke|%|ltr\w*|बर्नर|लीटर|किलो|रुपये|दिन|बार)$/.test(unit)) continue;
    if (/₹|rs\.?\s*$/i.test(t.slice(0, m.index + m[1].length))) continue;
    out.push(+m[2]);
  }
  return out;
}

// What a sales reply means. ctx: { categories, items (ready ones), lastCat, menuOpen, item (the product being talked about:
// a Status they replied to, a photo we just sent), variantRates [{item, rate}] (that product's variants with their rates) }
// → { kind: 'more'|'categories'|'order'|'product'|'category'|'notNow', cat?, items?, qty?, variant? } or null
export function understandSales(text, ctx) {
  const t = String(text || '').trim();
  if (!t) return null;
  const bare = t.match(/^\s*(\d{1,3})\s*[.!]*\s*$/);
  if (ctx.menuOpen && bare && bare[1] === '1') return { kind: 'more', cat: ctx.lastCat || null };
  if (ctx.menuOpen && bare && bare[1] === '2') return { kind: 'categories' };
  if (MENU.more.test(t)) return { kind: 'more', cat: ctx.lastCat || null };
  if (MENU.categories.test(t)) return { kind: 'categories' };
  const prods = matchProducts(t, ctx.items, ctx.categories), c = matchCategory(t, ctx.categories);
  const unitQty = t.match(MENU.qty), nums = qtyNumbers(t);
  // "1700 wala": the variant of the product being talked about whose rate is 1700
  const variant = ctx.item && (ctx.variantRates || []).length ? (t.match(/\d{3,6}/g) || []).map(Number).map(n => ctx.variantRates.find(v => v.rate && Math.abs(v.rate - n) <= 1)).find(Boolean) || null : null;
  const qtyList = nums.filter(n => !variant || Math.abs(n - variant.rate) > 1);
  const qty = unitQty ? +(unitQty[1] || unitQty[3]) : qtyList.length === 1 ? qtyList[0] : null;
  const ctxItems = prods.length ? prods.slice(0, 3).map(x => x.item) : variant ? [variant.item] : ctx.item ? [ctx.item] : [];
  const order = (extra = {}) => ({ kind: 'order', items: ctxItems, cat: c ? c.cat : ctx.item ? ctx.item.cat : ctx.lastCat || null, qty, ...(variant ? { variant: variant.item } : {}), ...extra });
  if (MENU.order.test(t) || unitQty) return order();
  if (ORDER_VERB.test(t) && qtyList.length && !MENU.rate.test(t)) return order();
  if ((ctx.item || ctx.askQty) && (bare || variant)) return order();   // "2" on a Status of a product = 2 pcs of it; "1700 wala" = that variant; "5" to "kitni peti?"
  if (ctx.item && MENU.rate.test(t) && !prods.length && !c && !normText(t).replace(RATE_FILLER, ' ').trim()) return { kind: 'product', items: [ctx.item], cat: ctx.item.cat, rate: true };
  if (isNotNow(t)) return null;                                      // "abhi to hai": handled by the caller (only after a sales message)
  if (prods.length) {
    const top = prods[0].score, best = prods.filter(x => x.score >= top - 0.01);
    return { kind: 'product', items: (best.length > 1 ? best : prods).slice(0, 4).map(x => x.item), cat: c ? c.cat : prods[0].item.cat, rate: MENU.rate.test(t) };
  }
  if (c) return { kind: 'category', cat: c.cat, rate: MENU.rate.test(t) };
  return null;
}

// Lines used inside the templates
export const categoriesBlock = cats => cats.map(c => `${c.emoji ? c.emoji + ' ' : '• '}${c.cat}`).join('\n');
export const categoryWords = cats => cats.map(c => `*${c.word || c.cat.toLowerCase()}*`).join(', ');
