// Shared by the app's Agent screen (to edit and test) and the agent on the Mac (to obey):
// keyword rules for customers' replies, and the limits you can change from the app. No dependencies.

import { sanitizeSales } from './salesKit.mjs';
export const ACTIONS = {
  reply: 'Reply with my text',
  promise: 'Note the promised date',
  escalate: 'Send to me only',
  stop: 'Stop messaging this customer',
  ignore: 'Ignore (no reply)',
  sendQr: 'Send my QR code',
  sendAccount: 'Send my bank account details',
  sendPayInfo: 'Send QR code + account details',
  sendBills: 'Send their unpaid bills (PDF)',
  wrongNumber: 'Possibly a wrong number: stop and ask me',
};
// These send something extra; they also work alongside another rule ("kal karunga, QR bhejo" → promise noted + QR sent).
export const ATTACH_ACTIONS = ['sendQr', 'sendAccount', 'sendPayInfo', 'sendBills'];

// Starting rules (editable). {name} {balance} {overdue} {date} are filled in from your data.
export const STARTER_RULES = [
  { id: 'r-wrong', name: 'Not my bill / wrong number', enabled: true, action: 'wrongNumber', notify: true,
    keywords: ['mera nahi', 'mera nhi', 'hamara nahi', 'humara nahi', 'maine nahi mangaya', 'maine nahi manga', 'nahi mangaya', 'nhi mangaya', 'maine order nahi', 'wrong number', 'galat number', 'not mine', 'aap kaun', 'kaun ho', 'who are you', 'who is this', 'kiska bill', 'pehchana nahi', 'dusre ka', 'dusre ka hai', 'dusre ka bill', 'kisi aur ka', 'mujhe kyo', 'mujhe kyu', 'mujhe kyon', 'kyo bhejte', 'kyu bhejte', 'kyon bhejte', 'मेरा नहीं', 'हमारा नहीं', 'दूसरे का', 'गलत नंबर', 'आप कौन'],
    reply: 'Ji, hum apni list check kar rahe hain 🙏 Asuvidha ke liye maafi.' },
  { id: 'r-dispute', name: 'Dispute / complaint', enabled: true, action: 'escalate', notify: true,
    keywords: ['galat', 'wrong', 'mismatch', 'difference', 'rate galat', 'rate zyada', 'rate jyada', 'rate kam', 'discount', 'return', 'damage', 'damaged', 'kharab', 'defect', 'complaint', 'shikayat', 'not received', 'nahi mila', 'nahi aaya', 'baar ho gaya', 'baar ho gya', 'baar aa gaya', 'baar baar', 'do baar', '2 baar', 'दो बार', 'बार बार', 'खराब', 'गलत', 'शिकायत', 'kam aaya', 'kam mila', 'kam hai', 'tuta', 'toota', 'tut gaya', 'toot gaya', 'tuta hua', 'phuta', 'broken', 'missing', 'galat maal', 'टूटा', 'कम आया', 'नहीं मिला'],
    reply: '' },
  { id: 'r-where', name: 'Where to pay (kisme karna hai)', enabled: true, action: 'sendPayInfo', notify: false,
    keywords: ['kisme', 'kis me', 'kisme karna', 'kahan karna', 'kaha karna', 'kahan bheju', 'kaha bheju', 'kaise karna', 'kaise bheju', 'kidhar', 'payment detail*', 'details bhej*', 'detail bhej*'],
    reply: 'Ji bhaiya 🙏 Payment in mein se kisi par bhi kar sakte hain. Payment ke baad screenshot bhej dijiyega.' },
  { id: 'r-qr', name: 'Asks for QR code', enabled: true, action: 'sendQr', notify: false,
    keywords: ['qr', 'qr code', 'scanner', 'scan*', 'barcode', 'upi', 'phonepe', 'phone pe', 'gpay', 'google pay', 'paytm', 'bhim'],
    reply: 'Ye raha hamara QR code 🙏 Payment ke baad screenshot bhej dijiyega.' },
  { id: 'r-account', name: 'Asks for account number', enabled: true, action: 'sendAccount', notify: false,
    keywords: ['account', 'account number', 'acc no', 'ac no', 'a c', 'khata number', 'bank detail*', 'bank', 'ifsc', 'neft', 'rtgs', 'imps'],
    reply: 'Ji bhaiya 🙏 Hamare account ki details:' },
  { id: 'r-statement', name: 'Wants bills (bill bhejiye)', enabled: true, action: 'sendBills', notify: false,
    keywords: ['bill bhej*', 'bil bhej*', 'bill chahiye', 'bill dikha*', 'bill send', 'bills', 'invoice*', 'statement', 'ledger', 'hisab*', 'hisaab*'],
    reply: 'Ji bhaiya 🙏 Aapke baaki bills ki list bhej rahe hain. Kul baaki: {balance}' },
  { id: 'r-paid', name: 'Says already paid', enabled: true, action: 'reply', notify: true,
    keywords: ['already paid', 'paid already', 'pay kar diya', 'payment kar diya', 'kar diya', 'bhej diya', 'transfer kar diya', 'bhej di', 'paid', 'done', 'de diya', 'de diye', 'de di', 'de hu', 'de hun', 'de chuka', 'de chuke', 'diya hu', 'diya hun', 'jama kar diya', 'jama kiya', 'cash diya', 'cash de diya', 'payment ho gaya', 'payment ho gya', 'pay ho gaya', 'transfer ho gaya', 'kar diye', 'bhej diye', 'दे दिया', 'दे दिए', 'कर दिया', 'भेज दिया', 'जमा कर दिया', 'पेमेंट हो गया'],
    reply: '' },
  { id: 'r-promise', name: 'Will pay on a date', enabled: true, action: 'promise', notify: false,
    keywords: ['kal', 'parso', 'aaj', 'tomorrow', 'din mein', 'din me', 'days', 'tarikh', 'somvar', 'mangalvar', 'budhvar', 'guruvar', 'shukravar', 'shanivar', 'ravivar', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'agle hafte', 'next week'],
    reply: 'Dhanyawad bhaiya 🙏 {date} ko payment ka intezaar rahega.' },
  { id: 'r-order', name: 'Wants to order', enabled: true, action: 'reply', notify: true,
    keywords: ['order', 'refill'],
    reply: '' },
  { id: 'r-thanks', name: 'Thanks / OK', enabled: true, action: 'ignore', notify: false,
    keywords: ['ok', 'okay', 'thik hai', 'theek hai', 'thanks', 'thank you', 'dhanyawad', 'shukriya', 'ठीक है', 'धन्यवाद'], reply: '' },
];

export const DEFAULT_LIMITS = {
  hoursStart: 10, hoursEnd: 18, daysOn: [1, 2, 3, 4, 5, 6],
  maxNewPerDay: 10, rampStart: 3, rampStep: 1, rampHoldDays: 1, maxPerHour: 4, gapSecondsMin: 90, gapSecondsMax: 240,
  paymentGapDays: 15, salesGapDays: 21, salesCycleDays: 30, salesEvery: 4, salesSharePct: 40, minBalance: 500, smallLeftover: 2000, maxUnansweredPayment: 6,
  payWeeklyFromDays: 30, payWeeklyGapDays: 7, payFrequentFromDays: 90, payFrequentGapDays: 2, afterPaymentDays: 15, chatQuietDays: 3,
  thankYou: 1, noteReplies: 1, standingOn: 1, thankOfferPct: 50, readScreenshots: 1, dispatchMsg: 1, receivedCheckDays: 2, polls: 1, albums: 1, waLabels: 1, catalog: 0, goodPayerSlow: 1, monthlyStatement: 0,
  lighterGapDays: 15, introGapDays: 30, cycleNudge: 1, leadReplies: 0, maxCards: 4, slowDays: 60,
  maxPostsPerDay: 10, statusGapMinutes: 30, statusAnyTime: 1, pauseStopsStatus: 0, pauseStopsReplies: 1, listReadyHour: 18, autoApproveNext: 0, sendRefreshMinutes: 15,
};
// Hard ceilings: whatever is typed in the app, the agent never goes outside these.
export const LIMIT_RANGES = {
  hoursStart: [8, 20], hoursEnd: [9, 21], maxNewPerDay: [1, 60], rampStart: [1, 60], rampStep: [0, 10], rampHoldDays: [0, 30], maxPerHour: [1, 12],
  gapSecondsMin: [45, 600], gapSecondsMax: [60, 1200], paymentGapDays: [1, 30], salesGapDays: [3, 90], salesEvery: [0, 20], salesSharePct: [0, 80],
  minBalance: [0, 1000000], smallLeftover: [0, 100000], maxUnansweredPayment: [1, 20], pauseStopsStatus: [0, 1], pauseStopsReplies: [0, 1],
  payWeeklyFromDays: [30, 365], payWeeklyGapDays: [3, 30], payFrequentFromDays: [45, 365], payFrequentGapDays: [1, 7], afterPaymentDays: [0, 45], chatQuietDays: [0, 14], thankYou: [0, 1], noteReplies: [0, 1], standingOn: [0, 1], thankOfferPct: [0, 100], readScreenshots: [0, 1], dispatchMsg: [0, 1], polls: [0, 1], albums: [0, 1], waLabels: [0, 1], catalog: [0, 1], receivedCheckDays: [0, 7], goodPayerSlow: [0, 1], monthlyStatement: [0, 1], lighterGapDays: [5, 60], introGapDays: [0, 120], cycleNudge: [0, 1], leadReplies: [0, 1], maxCards: [1, 8], slowDays: [30, 365], maxPostsPerDay: [0, 100], statusGapMinutes: [0, 240], salesCycleDays: [7, 180], statusAnyTime: [0, 1], listReadyHour: [12, 23], autoApproveNext: [0, 1], sendRefreshMinutes: [3, 120],
};

// ── Status stickers: a label stamped on the photo of a Status post when the product matches (words of the product's
// name / group / category, or of the caption — all the words must be there). Edited in Posts → Stickers.
export const DEFAULT_STICKERS = [
  { match: 'lighter', text: 'Huge Demand', color: '#d32f2f' },
  { match: '2b mini body 1.8kg', text: 'Best Seller', color: '#ef6c00' },
  { match: 'vs2', text: 'Most Popular', color: '#6a1b9a' },
  { match: 'lava', text: 'Premium Quality', color: '#1a237e' },
];
export function sanitizeStickers(raw) {
  const list = Array.isArray(raw) ? raw : DEFAULT_STICKERS;
  return list.slice(0, 30).map(x => ({ match: String(x && x.match || '').trim().slice(0, 60), text: String(x && x.text || '').trim().slice(0, 24), color: /^#[0-9a-f]{6}$/i.test(x && x.color) ? x.color : '#d32f2f' })).filter(x => x.match && x.text);
}
const stickerTokens = s => String(s || '').toLowerCase().replace(/(\d)\s*(kg|gm|g|ltr|l|w|watt)\b/g, '$1$2').replace(/(\d)\.(\d)/g, '$1_$2').split(/[^a-z0-9_\u0900-\u097f]+/).filter(Boolean);
// the first rule whose words are all found in `hay` (a list of texts) → { text, color } or null
export function stickerFor(rules, hay) {
  const have = new Set((hay || []).flatMap(stickerTokens));
  for (const r of rules || []) { const need = stickerTokens(r.match); if (need.length && need.every(w => have.has(w))) return { text: r.text, color: r.color }; }
  return null;
}

export const normText = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

// Whole-word match on normalised text. A trailing * means "starts with" (order* matches orders, ordering).
export function keywordMatches(norm, kw) {
  const raw = String(kw || '').trim().toLowerCase(); if (!raw) return false;
  const prefix = raw.endsWith('*'), k = normText(raw.replace(/\*$/, '')); if (!k) return false;
  const hay = ' ' + norm + ' ';
  return prefix ? (' ' + norm).includes(' ' + k) : hay.includes(' ' + k + ' ');
}
export function matchRule(text, rules) {
  const norm = normText(text);
  for (const rule of rules || []) {
    if (!rule || rule.enabled === false) continue;
    const kw = (rule.keywords || []).find(k => keywordMatches(norm, k));
    if (kw) return { rule, keyword: kw };
  }
  return null;
}

// Every rule that matches, in order (for rules that send something extra alongside the main one).
export function matchAllRules(text, rules) {
  const norm = normText(text), out = [];
  for (const rule of rules || []) {
    if (!rule || rule.enabled === false) continue;
    const kw = (rule.keywords || []).find(k => keywordMatches(norm, k));
    if (kw) out.push({ rule, keyword: kw });
  }
  return out;
}

const inr = v => '₹' + Math.round(v || 0).toLocaleString('en-IN');
export function fillTemplate(tpl, v = {}) {
  return String(tpl || '').replaceAll('{name}', v.name || '').replaceAll('{balance}', inr(v.balance)).replaceAll('{overdue}', inr(v.overdue)).replaceAll('{date}', v.date || '').trim();
}

const clampNum = (v, [lo, hi], d) => { const n = Number(v); return isNaN(n) ? d : Math.min(hi, Math.max(lo, Math.round(n))); };
export function sanitizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const L = { ...DEFAULT_LIMITS, ...(r.limits || {}) }, out = {};
  for (const k of Object.keys(LIMIT_RANGES)) out[k] = clampNum(L[k], LIMIT_RANGES[k], DEFAULT_LIMITS[k]);
  if (out.hoursEnd <= out.hoursStart) out.hoursEnd = Math.min(21, out.hoursStart + 1);
  if (out.gapSecondsMax < out.gapSecondsMin) out.gapSecondsMax = out.gapSecondsMin;
  if (out.rampStart > out.maxNewPerDay) out.rampStart = out.maxNewPerDay;
  if (out.payFrequentFromDays <= out.payWeeklyFromDays) out.payFrequentFromDays = out.payWeeklyFromDays + 1;
  const days = Array.isArray(L.daysOn) ? [...new Set(L.daysOn.map(Number).filter(d => d >= 0 && d <= 6))] : DEFAULT_LIMITS.daysOn;
  out.daysOn = days.length ? days : DEFAULT_LIMITS.daysOn;
  const rules = (Array.isArray(r.rules) ? r.rules : STARTER_RULES).slice(0, 40).map((x, i) => ({
    id: String(x.id || 'r' + i).slice(0, 40), name: String(x.name || 'Rule ' + (i + 1)).slice(0, 60), enabled: x.enabled !== false,
    action: Object.keys(ACTIONS).includes(x.action) ? x.action : 'escalate', notify: !!x.notify,
    keywords: (Array.isArray(x.keywords) ? x.keywords : String(x.keywords || '').split(',')).map(k => String(k).trim().slice(0, 40)).filter(Boolean).slice(0, 60),
    reply: String(x.reply || '').slice(0, 700),
  }));
  const pi = r.payInfo && typeof r.payInfo === 'object' ? r.payInfo : {};
  const payInfo = { account: String(pi.account || '').trim().slice(0, 600), qrUrl: /^https:\/\/\S+$/.test(String(pi.qrUrl || '')) ? String(pi.qrUrl) : '' };
  // where the agent's alerts and the evening summary go (your own WhatsApp); empty = the agent's own number
  const alertPhone = normPhone(r.alertPhone) || '';
  // every new Sales Order goes to these WhatsApp groups (by name; the linked number must be in them) and numbers
  const oa = r.orderAlerts && typeof r.orderAlerts === 'object' ? r.orderAlerts : {};
  const list = v => (Array.isArray(v) ? v : String(v || '').split(/[,\n]/)).map(x => String(x).trim()).filter(Boolean);
  const orderAlerts = { on: oa.on !== false, groups: [...new Set(list(oa.groups).map(g => g.slice(0, 80)))].slice(0, 5), phones: [...new Set(list(oa.phones).map(normPhone).filter(Boolean))].slice(0, 5), photoCheck: oa.photoCheck !== false, fromGroup: oa.fromGroup !== false };
  return { limits: out, rules, instructions: String(r.instructions || '').slice(0, 3000), payInfo, alertPhone, orderAlerts, sales: sanitizeSales(r.sales), statusAudiences: sanitizeAudiences(r.statusAudiences), stickers: sanitizeStickers(r.stickers) };
}

// ── Status posts: who can see them ──────────────────────────────────────────────────────────────────────
// Indian mobile numbers only: returns "91XXXXXXXXXX" or null.
export function normPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10 && /^[6-9]/.test(d)) return '91' + d;
  if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d[2])) return d;
  if (d.length === 11 && d.startsWith('0') && /^[6-9]/.test(d[1])) return '91' + d.slice(1);
  return null;
}
export const ROLE_LABELS = { customer: 'Customers', both: 'Customers who are also suppliers', supplier: 'Suppliers', transporter: 'Transporters' };
export const DEFAULT_AUDIENCE = { mode: 'erp', roles: ['customer', 'both'] };
// ── Two Status audiences: lighter buyers, and everyone else (other products) — each with people you took out and
//    numbers you added (Settings → statusAudiences). A post (or a daily set) picks one: audience.set = 'lighter' | 'main'.
export const STATUS_SETS = { lighter: 'Lighter buyers', main: 'Other products' };
// who buys lighters: bought from the Lighter category in the last year, marked as a lighter customer, or on 3-day (lighter) credit;
// `other` = bought anything else in the last year
export function buyerGroups({ parties, sales, items } = {}, { lighterIds = [], todayYmd = null, days = 365 } = {}) {
  const cat = new Map(), byName = new Map();
  for (const it of items || []) { cat.set(it.id, it.cat); for (const n of [it.customer, it.internal, it.name]) if (n) byName.set(String(n).toLowerCase().trim(), it.cat); }
  const from = todayYmd ? new Date(Date.parse(todayYmd + 'T00:00:00Z') - days * 864e5).toISOString().slice(0, 10) : '0000';
  const lighter = new Set(lighterIds), other = new Set();
  for (const s of sales || []) {
    if (s.type === 'return' || !s.partyId || String(s.date || '') < from) continue;
    for (const l of s.items || []) { const c = cat.get(l.itemId) || byName.get(String(l.itemName || '').toLowerCase().trim()); if (c === 'Lighter') lighter.add(s.partyId); else if (c) other.add(s.partyId); }
  }
  for (const p of parties || []) if (p.credit === 3) lighter.add(p.id);
  return { lighter, other };
}
// 'lighter' → the lighter buyers; 'main' → every customer except those who buy nothing but lighters
export const inSet = (set, p, g) => set === 'lighter' ? g.lighter.has(p.id) : !(g.lighter.has(p.id) && !g.other.has(p.id));
export function sanitizeAudiences(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}, out = {};
  for (const k of Object.keys(STATUS_SETS)) {
    const a = r[k] && typeof r[k] === 'object' ? r[k] : {};
    const exclude = [...new Set((Array.isArray(a.exclude) ? a.exclude : []).map(normPhone).filter(Boolean))].slice(0, 3000);
    const seen = new Set(), extra = [];
    for (const x of Array.isArray(a.extra) ? a.extra : []) { const phone = normPhone(x && x.phone); if (!phone || seen.has(phone)) continue; seen.add(phone); extra.push({ phone, name: String((x && x.name) || '').trim().slice(0, 60) }); }
    out[k] = { exclude, extra: extra.slice(0, 1000) };
  }
  return out;
}
// The people who may see a post: right role (or the chosen audience list), a valid mobile number, not opted out, each number once.
// ctx (needed for audience.set): { groups: buyerGroups(...), audiences: sanitizeAudiences(settings.statusAudiences) }
export function audienceParties(parties, audience, optouts = [], ctx = {}) {
  const roles = audience && Array.isArray(audience.roles) && audience.roles.length ? audience.roles : DEFAULT_AUDIENCE.roles;
  const set = audience && STATUS_SETS[audience.set] && ctx.groups ? audience.set : null;
  const A = set ? (ctx.audiences || sanitizeAudiences(null))[set] : null, out_ = new Set(A ? A.exclude : []);
  const seen = new Set(), out = [];
  for (const p of parties || []) {
    if (!(set ? ['customer', 'both'].includes(p.type) && inSet(set, p, ctx.groups) : roles.includes(p.type))) continue;
    const phone = normPhone(p.phone);
    if (!phone || seen.has(phone) || optouts.includes(phone) || out_.has(phone)) continue;
    seen.add(phone); out.push({ id: p.id, name: p.name, city: p.city || '', phone });
  }
  if (A) for (const x of A.extra) if (!seen.has(x.phone) && !optouts.includes(x.phone) && !out_.has(x.phone)) { seen.add(x.phone); out.push({ id: null, name: x.name || '+' + x.phone, city: '', phone: x.phone, added: true }); }
  return out;
}
// Everyone a set could include (before your choices): for the tick list in the app
export function setCandidates(set, parties, groups) {
  const seen = new Set(), out = [];
  for (const p of parties || []) {
    if (!['customer', 'both'].includes(p.type) || !inSet(set, p, groups)) continue;
    const phone = normPhone(p.phone); if (!phone || seen.has(phone)) continue;
    seen.add(phone); out.push({ id: p.id, name: p.name, city: p.city || '', phone });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
// A caption without its prices: "💰 Rate: ₹725/-" lines go, "⚙️ Plating Top : ₹500/-" keeps "⚙️ Plating Top", "2L – 💰 ₹475/-" keeps "2L"
export function stripRates(caption) {
  const PRICE = /\s*[–—:|-]?\s*(?:💰\s*)?(?:rate\s*[:-]?\s*)?\+?\s*(?:₹|rs\.?\s*)\s*\d[\d,]*(?:\.\d+)?\s*(?:\/-)?|\s*[–—:|-]?\s*(?:💰\s*)?\+?\s*\d[\d,]*\s*\/-/gi;
  const lines = String(caption || '').split('\n').map(l => {
    if (!/₹|\d\s*\/-|💰|\brate\b/i.test(l)) return l;
    let x = l.replace(PRICE, '').replace(/💰\s*(rate)?\s*:?/gi, '').replace(/\brate\b\s*:?/gi, '').replace(/[\s:–—|+-]+$/, '').replace(/^\s*[|:–—-]*\s*/, l.match(/^\s*/)[0]);
    return /[\p{L}\p{N}]/u.test(x) ? x.trimEnd() : null;
  }).filter(l => l !== null);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
