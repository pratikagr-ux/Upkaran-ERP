// Shared by the app's Agent screen (to edit and test) and the agent on the Mac (to obey):
// keyword rules for customers' replies, and the limits you can change from the app. No dependencies.

export const ACTIONS = {
  reply: 'Reply with my text',
  promise: 'Note the promised date',
  escalate: 'Send to me only',
  stop: 'Stop messaging this customer',
  ignore: 'Ignore (no reply)',
};

// Starting rules (editable). {name} {balance} {overdue} {date} are filled in from your data.
export const STARTER_RULES = [
  { id: 'r-promise', name: 'Will pay on a date', enabled: true, action: 'promise', notify: false,
    keywords: ['kal', 'parso', 'aaj', 'tomorrow', 'din mein', 'din me', 'days', 'tarikh', 'somvar', 'mangalvar', 'budhvar', 'guruvar', 'shukravar', 'shanivar', 'ravivar', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'agle hafte', 'next week'],
    reply: 'Dhanyawad bhaiya 🙏 {date} ko payment ka intezaar rahega.\n— Pratik, Upkaran' },
  { id: 'r-dispute', name: 'Dispute / complaint', enabled: true, action: 'escalate', notify: true,
    keywords: ['galat', 'wrong', 'mismatch', 'difference', 'rate', 'discount', 'return', 'damage', 'damaged', 'kharab', 'defect', 'complaint', 'shikayat', 'not received', 'nahi mila', 'nahi aaya'],
    reply: 'Dhanyawad bhaiya 🙏 Hum check karke aapko batate hain.\n— Pratik, Upkaran' },
  { id: 'r-paid', name: 'Says already paid', enabled: true, action: 'reply', notify: true,
    keywords: ['already paid', 'paid already', 'pay kar diya', 'payment kar diya', 'kar diya', 'bhej diya', 'transfer kar diya', 'bhej di', 'paid', 'done'],
    reply: 'Dhanyawad bhaiya 🙏 Hum check karke aapko confirm karte hain.\n— Pratik, Upkaran' },
  { id: 'r-statement', name: 'Wants bill / statement', enabled: true, action: 'escalate', notify: true,
    keywords: ['bill bhej', 'statement', 'ledger', 'hisab', 'invoice', 'bill chahiye'], reply: '' },
  { id: 'r-order', name: 'Wants to order', enabled: true, action: 'reply', notify: true,
    keywords: ['order', 'chahiye', 'maal', 'stock', 'bhejo', 'bhej do', 'refill'],
    reply: 'Ji bhaiya 🙏 Bataiye kya chahiye, hum abhi check karke batate hain.\n— Pratik, Upkaran' },
  { id: 'r-thanks', name: 'Thanks / OK', enabled: true, action: 'ignore', notify: false,
    keywords: ['ok', 'okay', 'thik hai', 'theek hai', 'thanks', 'thank you', 'dhanyawad', 'shukriya'], reply: '' },
];

export const DEFAULT_LIMITS = {
  hoursStart: 10, hoursEnd: 18, daysOn: [1, 2, 3, 4, 5, 6],
  maxNewPerDay: 10, rampStart: 3, rampStep: 1, maxPerHour: 4, gapSecondsMin: 90, gapSecondsMax: 240,
  paymentGapDays: 4, salesGapDays: 21, salesEvery: 4, minBalance: 500, maxUnansweredPayment: 3,
  maxPostsPerDay: 2, statusGapMinutes: 30, statusAnyTime: 1, listReadyHour: 18, autoApproveNext: 1, sendRefreshMinutes: 15,
};
// Hard ceilings: whatever is typed in the app, the agent never goes outside these.
export const LIMIT_RANGES = {
  hoursStart: [8, 20], hoursEnd: [9, 21], maxNewPerDay: [1, 40], rampStart: [1, 40], rampStep: [0, 10], maxPerHour: [1, 12],
  gapSecondsMin: [45, 600], gapSecondsMax: [60, 1200], paymentGapDays: [1, 30], salesGapDays: [3, 90], salesEvery: [0, 20],
  minBalance: [0, 1000000], maxUnansweredPayment: [1, 10], maxPostsPerDay: [0, 5], statusGapMinutes: [10, 240], statusAnyTime: [0, 1], listReadyHour: [12, 23], autoApproveNext: [0, 1], sendRefreshMinutes: [3, 120],
};

export const normText = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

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
  const days = Array.isArray(L.daysOn) ? [...new Set(L.daysOn.map(Number).filter(d => d >= 0 && d <= 6))] : DEFAULT_LIMITS.daysOn;
  out.daysOn = days.length ? days : DEFAULT_LIMITS.daysOn;
  const rules = (Array.isArray(r.rules) ? r.rules : STARTER_RULES).slice(0, 40).map((x, i) => ({
    id: String(x.id || 'r' + i).slice(0, 40), name: String(x.name || 'Rule ' + (i + 1)).slice(0, 60), enabled: x.enabled !== false,
    action: Object.keys(ACTIONS).includes(x.action) ? x.action : 'escalate', notify: !!x.notify,
    keywords: (Array.isArray(x.keywords) ? x.keywords : String(x.keywords || '').split(',')).map(k => String(k).trim().slice(0, 40)).filter(Boolean).slice(0, 60),
    reply: String(x.reply || '').slice(0, 700),
  }));
  return { limits: out, rules, instructions: String(r.instructions || '').slice(0, 3000) };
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
// The people in your Parties list who may see a post: right role, a valid mobile number, not opted out, each number once.
export function audienceParties(parties, audience, optouts = []) {
  const roles = audience && Array.isArray(audience.roles) && audience.roles.length ? audience.roles : DEFAULT_AUDIENCE.roles;
  const seen = new Set(), out = [];
  for (const p of parties || []) {
    if (!roles.includes(p.type)) continue;
    const phone = normPhone(p.phone);
    if (!phone || seen.has(phone) || optouts.includes(phone)) continue;
    seen.add(phone); out.push({ id: p.id, name: p.name, phone });
  }
  return out;
}
