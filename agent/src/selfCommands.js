// What you type in WhatsApp "message yourself", read into one command — fixed words, no AI. Pure: no ERP, no WhatsApp.
//
//   follow up Mahaveer 10 dec            sales follow up Dev Emporium monday: new cooker range
//   send gas stove photos to Mahaveer    Mahaveer ko cooker ki photo bhejo
//   mm 5000   (after a screenshot)       upkaran 12000 Shiv Shakti kal
//   note Mahaveer: diwali ke baad dega
//   balance Mahaveer                     hold Mahaveer 7 din / till 15 dec · stop Mahaveer · unhold Mahaveer
import { ist } from './time.js';

const DAY = 86400000;
const ymdAdd = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEK = [['sunday', 'sun', 'ravivar', 'itvar', 'raviwar'], ['monday', 'mon', 'somvar', 'somwar'], ['tuesday', 'tue', 'tues', 'mangalvar', 'mangalwar', 'mangal'],
  ['wednesday', 'wed', 'budhvar', 'budhwar', 'budh'], ['thursday', 'thu', 'thur', 'thurs', 'guruvar', 'guruwar', 'guru'], ['friday', 'fri', 'shukravar', 'shukrawar', 'shukra'], ['saturday', 'sat', 'shanivar', 'shaniwar', 'shani']];
const pad = n => String(n).padStart(2, '0');
const valid = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;

// A date in the text → { ymd, raw } (raw = the words to take out), or null. Past dates of the year roll to next year.
export function parseWhen(text, todayYmd, { past = false } = {}) {   // past: for money already received — "kal" = yesterday, "5 dec" = the last 5 Dec
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  const [Y, M, D] = todayYmd.split('-').map(Number);
  const out = (ymd, raw) => ({ ymd, raw: raw.trim() });
  const dm = (d, m, y, raw) => { y = y ? (y < 100 ? 2000 + y : y) : Y; if (!valid(y, m, d)) return null; let ymd = `${y}-${pad(m)}-${pad(d)}`; const yearGiven = !!raw.match(/\d{4}|[\/.-]\d{1,2}[\/.-]\d{2}/);
    if (!yearGiven && !past && ymd < todayYmd) ymd = `${y + 1}-${pad(m)}-${pad(d)}`;
    if (!yearGiven && past && ymd > todayYmd) ymd = `${y - 1}-${pad(m)}-${pad(d)}`;
    return out(ymd, raw); };
  let m;
  if ((m = t.match(/(?:on\s+|till\s+)?\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) return valid(+m[1], +m[2], +m[3]) ? out(`${m[1]}-${pad(+m[2])}-${pad(+m[3])}`, m[0]) : null;
  if ((m = t.match(new RegExp(`(?:on\\s+|till\\s+|until\\s+|tak\\s+)?\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*${MONTH_RE}\\b(?:\\s*(\\d{2,4}))?(?:\\s+(?:ko|tak|on))?`)))) return dm(+m[1], MONTHS[m[2].slice(0, m[2].startsWith('sept') ? 4 : 3)], m[3] && +m[3], m[0]);
  if ((m = t.match(new RegExp(`(?:on\\s+|till\\s+)?\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`)))) return dm(+m[2], MONTHS[m[1].slice(0, m[1].startsWith('sept') ? 4 : 3)], null, m[0]);
  if ((m = t.match(/(?:on\s+|till\s+)?\b(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?\b(?:\s+(?:ko|tak))?/))) return dm(+m[1], +m[2], m[3] && +m[3], m[0]);
  if ((m = t.match(/\b(aaj|aj|today)\b(?:\s+(?:ko|hi))?/))) return out(todayYmd, m[0]);
  if ((m = t.match(/\b(parso|parson|day after tomorrow)\b/))) return out(ymdAdd(todayYmd, past ? -2 : 2), m[0]);
  if ((m = t.match(/\b(kal|tomorrow|tmrw|tmr)\b(?:\s+(?:ko|tak))?/))) return out(ymdAdd(todayYmd, past ? -1 : 1), m[0]);
  if ((m = t.match(/\b(?:in\s+|after\s+)?(\d{1,3})\s*(?:days?|din|dino)\b(?:\s*(?:baad|bad|me|mein|later|ke baad))?/))) return out(ymdAdd(todayYmd, +m[1]), m[0]);
  if ((m = t.match(/\b(?:in\s+)?(\d{1,2})\s*(?:weeks?|hafte|hafta|saptah)\b(?:\s*(?:baad|bad|me|mein|later))?/))) return out(ymdAdd(todayYmd, 7 * m[1]), m[0]);
  if ((m = t.match(/\b(next week|agle hafte|agla hafta|agle week)\b/))) return out(ymdAdd(todayYmd, 7), m[0]);
  if ((m = t.match(/\b(next month|agle mahine|agla mahina|agle month)\b/))) { const y = M === 12 ? Y + 1 : Y, mo = M === 12 ? 1 : M + 1; let d = D; while (!valid(y, mo, d)) d--; return out(`${y}-${pad(mo)}-${pad(d)}`, m[0]); }
  for (let i = 0; i < 7; i++) for (const w of WEEK[i]) {
    const r = t.match(new RegExp(`(?:on\\s+|next\\s+|agle\\s+)?\\b${w}\\b(?:\\s+(?:ko|tak))?`));
    if (r) { const cur = new Date(todayYmd + 'T00:00:00Z').getUTCDay(); return out(ymdAdd(todayYmd, past ? -(((cur - i + 7) % 7) || 7) : ((i - cur + 7) % 7) || 7), r[0]); }
  }
  if ((m = t.match(/\b(\d{1,2})(?:st|nd|rd|th|\s*tarikh|\s*tareekh|\s*date)\b(?:\s+(?:ko|tak))?/))) {   // "15th", "15 tarikh" = this month, or next if gone
    let y = Y, mo = M;
    if (!past && +m[1] < D) { mo = M === 12 ? 1 : M + 1; y = M === 12 ? Y + 1 : Y; }
    if (past && +m[1] > D) { mo = M === 1 ? 12 : M - 1; y = M === 1 ? Y - 1 : Y; }
    return valid(y, mo, +m[1]) ? out(`${y}-${pad(mo)}-${pad(+m[1])}`, m[0]) : null;
  }
  return null;
}

export const ACCOUNT_WORDS = { upkaran: /\b(upkaran|upk)\b/, mm: /\b(mm|mahamaya(?:\s+minerals)?)\b/, cash: /\b(cash|nakad|nagad)\b/, ashi: /\b(ashi|icici)\b/ };
const accountIn = t => Object.keys(ACCOUNT_WORDS).find(k => ACCOUNT_WORDS[k].test(t)) || null;

// "5000", "5,000", "₹5000", "5k", "1.5 lakh" → number (the first such), with the words to take out
export function amountIn(text) {
  const m = String(text).toLowerCase().match(/(?:₹|rs\.?\s*)?\b(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(k|thousand|hazaar|hazar|lakh|lac|l)?\b(?:\s*\/-)?/);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, '')) * (m[2] ? (/^(k|thousand|hazaar|hazar)$/.test(m[2]) ? 1000 : 100000) : 1);
  return n >= 1 ? { amount: Math.round(n * 100) / 100, raw: m[0] } : null;
}

const strip = (t, ...raws) => { let s = ' ' + t + ' '; for (const r of raws) if (r) s = s.replace(r, ' '); return s.replace(/\s+/g, ' ').trim(); };
const FILLER = /\b(ka|ki|ke|ko|on|pe|par|for|to|the|please|pls|plz|karo|karna|kar|do|dena|set|me|mein|from|se|by|in|at|of|aur|and)\b/gi;
const clean = s => String(s || '').replace(FILLER, ' ').replace(/[,.;:!?\-–—()[\]]+/g, ' ').replace(/\s+/g, ' ').trim();

// → { cmd, ... } or null (not a command: your own note, left alone)
export function parseCommand(text, { todayYmd = ist(Date.now()).ymd } = {}) {
  const raw = String(text || '').trim(), lo = raw.toLowerCase();
  if (!raw) return null;
  const [head, ...restParts] = raw.split(/:|\n/); const after = restParts.join(' ').trim();

  // note Mahaveer: text   ·   Mahaveer note: text
  if (/^(note|notes|nota)\b/i.test(lo) || /\bnote\s*$/i.test(head)) {
    const partyText = clean(head.replace(/\b(note|notes)\b/i, ''));
    if (!partyText || /^(self|me|myself|khud|mere liye|apne liye|personal)$/i.test(partyText)) return null;   // "note to self: …" is yours
    return { cmd: 'note', partyText, note: after };
  }
  // follow up … (date) … : note
  if (/\b(follow\s*-?\s*up|followup|f\/u|yaad dila\w*|remind(?:er)?)\b/i.test(head)) {
    const type = /\b(sales|sale|order|maal|products?)\b/i.test(head) ? 'sales' : 'payment';
    const w = parseWhen(head, todayYmd);
    const partyText = clean(strip(head, w && w.raw).replace(/\b(follow\s*-?\s*up|followup|f\/u|yaad dila\w*|remind(?:er)?|sales|sale|payment|order|maal|products?|whatsapp|msg|message)\b/gi, ' '));
    return { cmd: 'followup', type, ymd: w ? w.ymd : null, partyText, note: after };
  }
  // photos: "send <what> photos to <party>" / "<party> ko <what> photo bhejo"
  if (/\b(photos?|pics?|pictures?|images?|fotos?|catalog(?:ue)?|cards?)\b/i.test(lo) && /\b(send|bhejo|bhej|bhejna|bhejiye|share|dikhao)\b|\s(to|ko)\s/i.test(lo)) {
    const body = lo.replace(/\b(please|pls|plz|send|bhejo|bhej|bhejna|bhejiye|share|dikhao|kar|do|de|dena|photos?|pics?|pictures?|images?|fotos?|catalog(?:ue)?|cards?|ki|ka|ke|of|wali|wale|wala|sabhi|all|saari|sari)\b/g, ' ').replace(/\s+/g, ' ').trim();
    let m = body.match(/^(.*?)\s+to\s+(.+)$/);                         // "<what> to <party>"
    if (m) return { cmd: 'photos', whatText: m[1].trim(), partyText: clean(m[2]) };
    m = body.match(/^(.+?)\s+ko\s+(.*)$/);                             // "<party> ko <what>"
    if (m) return { cmd: 'photos', whatText: m[2].trim(), partyText: clean(m[1]) };
    return { cmd: 'photos', whatText: '', partyText: '', unclear: true };
  }
  // a payment: an account word + an amount ("mm 5000", "received 5000 from X in upkaran")
  const acc = accountIn(lo);
  if (acc && /\d/.test(lo)) {
    const w = parseWhen(lo, todayYmd, { past: true });
    const rest = strip(lo, w && w.raw);
    const accRe = new RegExp(ACCOUNT_WORDS[acc].source, 'g'), a = amountIn(rest.replace(accRe, ' '));
    if (a) {
      const partyText = clean(strip(rest, a.raw).replace(accRe, ' ').replace(/\b(received|recd|rcvd|recvd|recv|recieved|rec'd|got|from|payment|pay|paid|aaya|aya|mila|jama|credit|credited|bank|account|a\/c|ac|rs|record|entry|daalo|dalo|add|upi|neft|rtgs|imps|cheque|chq)\b/g, ' '));
      return { cmd: 'pay', account: acc, amount: a.amount, ymd: w ? w.ymd : null, partyText };
    }
  }
  // balance Mahaveer · Mahaveer kitna baaki
  if (/^(balance|bal|baaki|baki|outstanding|hisab|hisaab|due|dues|kitna)\b/i.test(lo) || /\b(kitna baaki|kitna baki|balance kitna|ka balance|ka hisab|ka hisaab|outstanding)\s*\??$/i.test(lo)) {
    return { cmd: 'balance', partyText: clean(lo.replace(/\b(balance|bal|baaki|baki|outstanding|hisab|hisaab|dues?|kitna|hai|kya)\b|\?/g, ' ')) };
  }
  // hold Mahaveer 7 din / till 15 dec · stop Mahaveer · unhold Mahaveer
  if (/^(unhold|release|un-hold|chalu karo|start)\s+\S/i.test(lo)) return { cmd: 'unhold', partyText: clean(lo.replace(/^(unhold|release|un-hold|chalu karo|start)\b/i, '').replace(/\b(reminders?|messages?|msgs?|all)\b/g, ' ')) };
  if (/^(hold|rok|roko|ruko)\s+\S/i.test(lo)) {
    const w = parseWhen(lo, todayYmd);
    return { cmd: 'hold', ymd: w ? w.ymd : null, partyText: clean(strip(lo, w && w.raw).replace(/^(hold|rok|roko|ruko)\b/i, '').replace(/\b(reminders?|messages?|msgs?|till|until|tak|for)\b/g, ' ')) };
  }
  if (/^stop\s+(?!agent\b)\S/i.test(lo)) return { cmd: 'stopParty', partyText: clean(lo.replace(/^stop\b/i, '').replace(/\b(reminders?|messages?|msgs?|all|ko|ke)\b/g, ' ')) };
  return null;
}
