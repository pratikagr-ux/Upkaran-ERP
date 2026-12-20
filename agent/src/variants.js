// Slightly different wording for each follow-up, so a customer never gets the same message twice in a row.
// The first reminder uses your own template from the ERP (Settings → WhatsApp templates); later ones rotate through these.
// All polite and natural; the tone gets a little more direct as the bill gets older, never rude, never a threat.
// {partyName} {amount} {bills} {oldest} {ageText} {lastItem} are filled in; {payHint} becomes a line about QR / account (if saved).
// A payment reminder is put together line by line for this customer and this moment (composePayment below), in the
// wording you use when you edit messages. Always gentle; where it has to be firm it is firm politely: no "last
// reminder", no threat about stopping goods.
export const PAY_LINES = {
  amount: {
    gentle: ['Apna *{amount}* balance hai.', 'Abhi *{amount}* baaki hai.', 'Aapka *{amount}* ka hisaab baaki hai.', '*{amount}* ka payment baaki hai.'],
    normal: ['Apka *{amount}* outstanding balance hai.', '*{amount}* ka payment kaafi din se pending hai.', 'Abhi *{amount}* baaki hai.', 'Apna *{amount}* balance hai.'],
    firm: ['*{amount}* ka payment {age} se pending hai.', 'Abhi *{amount}* baaki hai, {age} ho gaye hain.', 'Apna *{amount}* ka payment {age} se ruka hua hai.', 'Apka *{amount}* outstanding balance hai.'],
  },
  ask: {
    gentle: ['Samay mile to ek baar dekh lijiyega.', 'Jab suvidha ho, payment karwa dijiyega bhaiya.', 'Please thoda payment ka dekhiyega.', 'Ek baar dekh lijiyega, jitna ho sake.', 'Kripya payment ka dekhiyega.'],
    normal: ['Please payment ka dekhiyega.', 'Please thoda dekh ke clear kar dijiye.', 'Jitni jaldi ho sake karwa dijiye, badi meherbani hogi.', 'Is hafte ho sake to bahut accha rahega.', 'Please payment kara ke nakki kijiye bhaiya.', 'Kab tak ho payega, ek baar bata dijiye to hum note kar lein.'],
    firm: ['Please is hafte payment karwa dijiye bhaiya, badi madad ho jayegi.', 'Please aaj payment karke screenshot bhej dijiye.', 'Kaafi samay ho gaya hai bhaiya, please ab clear karwa dijiye.', 'Please ek pakki date bata dijiye, hum usi hisaab se rakh lenge.',
      'Ek saath na ho sake to thoda-thoda karke bhi chalega, please shuruaat kar dijiye.', 'Aaj kuchh payment kar dijiye bhaiya, funds ki thodi zaroorat hai.'],
  },
  paid: ['Aapka *{paid}* mil gaya, dhanyawad 🙏', '*{paid}* ke liye dhanyawad bhaiya 🙏'],
  missed: ['Aapne {promiseDate} ka bataya tha, shayad reh gaya hoga 🙏'],
  replied: ['Ek baar phir yaad dila raha hu 🙏'],
  silent: ['Pichhle message ke silsile mein ek baar phir yaad dila raha hu.', '{lastDate} ko bhi message kiya tha, shayad dekh nahi paaye honge.', 'Hisaab ek baar phir bhej raha hu.'],
};
// never sent, not even from a line you once typed
export const HARSH = /\b(aakhri|akhri|antim|last reminder|last time|last baar|warna|nahi to|legal|court|notice|aur nahi rok|kitni baar)\b|maal (band|rok)|supply (band|rok)|maal bhej\w* mushkil/i;
const PUSHY = /\b(turant|fauran|aaj hi|immediately|urgent|jaldi se jaldi)\b|kai baar/i;      // left out for a customer set to Gentle
const ASKS = /\b(please|plz|pls|kripya|dijiye|dijiyega|dekhiye|dekhiyega|dekh|bhej|karwa|kara|kijiye|kariye)\b/i;
// A time period typed into one message ("5 mahine se", "2 saal ho gaye") is that customer's on that day: it is kept as
// {age} and worked out again from their own bills every time, never copied as typed.
export const unfixAge = l => String(l).replace(/\d+\s*\+?\s*(mahin[ae]|din|saal|months?|days?)(?=\s*(se\b|ho\s+(gaye|gaya|chuk)))/gi, '{age}');
// How long the money has been pending: the age of the bill by which half the balance is that old or older. A small old
// leftover does not make the whole amount "old". null when that half is an opening balance with no bill date.
export function pendingDays(bills) {
  const half = bills.reduce((a, b) => a + b.remaining, 0) / 2, dated = b => b.date >= '2000';
  const order = [...bills].sort((a, b) => dated(a) - dated(b) || b.daysSince - a.daysSince);
  let sum = 0;
  for (const b of order) { sum += b.remaining; if (sum >= half) return dated(b) ? b.daysSince : null; }
  return null;
}
const LONG = /kaafi (din|samay)|bahut (din|samay)/i;                       // "for a long time": not for a young bill
const PERSONAL = /kai baar|har baar|pichhl|bolte|bola|kaha|promise/i;      // says something about one customer's past
const skeleton = t => String(t).toLowerCase().replace(/₹[\d,]+|\{\w+\}|\d+/g, '#').replace(/[^a-z#]+/g, ' ').replace(/\s+/g, ' ').trim();
const hash = t => [...String(t)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 11);
// the first line of the pool, from `seed` on, that was not in the last messages to this customer
function pick(pool, seed, sent) {
  if (!pool.length) return null;
  for (let i = 0; i < pool.length; i++) { const l = pool[(seed + i) % pool.length]; if (!sent.some(t => t.includes(skeleton(l)))) return l; }
  return pool[seed % pool.length];
}

export function paymentLevel(cand) {
  if (cand.tone === 'gentle' || cand.tone === 'firm') return cand.tone;
  if (cand.stage === 'frequent') return (cand.round || 0) % 2 ? 'firm' : 'normal';
  return cand.stage === 'weekly' ? 'normal' : 'gentle';
}

// cand: the calendar's payment item. Returns { lines, level }: the lines between the greeting and the bills.
// Uses cand.recent (last texts sent), cand.since (paid / replied / lastDate / missed), cand.ownLines (your lines for
// this customer) and cand.common (lines you wrote for two or more customers).
export function composePayment(cand, vars) {
  const level = paymentLevel(cand), round = cand.round || 0, seed = hash(cand.partyId || cand.name || '') + round;
  const sent = (cand.recent || []).slice(-3).map(skeleton), last = sent.slice(-1);
  const keep = l => /[\p{L}\p{N}]/u.test(l) && !HARSH.test(l) && !(level === 'gentle' && PUSHY.test(l));
  const own = (cand.ownLines || []).map(unfixAge).filter(keep), common = (cand.common || []).filter(l => !PERSONAL.test(l)).map(unfixAge).filter(keep);
  const isAmount = l => /\{(amount|overdue)\}/.test(l), isAsk = l => !isAmount(l) && ASKS.test(l) && !/order/i.test(l);
  const days = vars.pendingDays;                                               // null: not known from the bills
  const aged = l => (!l.includes('{age}') || days >= 45) && !(LONG.test(l) && days !== null && days < 45);
  // your line for this customer comes first; if it went in the last message, another wording takes its turn
  const slot = (kind, is) => own.filter(is).filter(aged).find(l => !last.some(t => t.includes(skeleton(l)))) || pick([...PAY_LINES[kind][level], ...common.filter(is)].filter(aged), seed, sent);
  const since = cand.since || {}, out = [];
  if (since.paid) out.push(pick(PAY_LINES.paid, seed, sent));
  else if (since.missed) out.push(pick(PAY_LINES.missed, seed, sent));
  else if (since.replied) out.push(pick(PAY_LINES.replied, seed, sent));
  else if (since.lastDate && round % 3 === 1) out.push(pick(PAY_LINES.silent, seed, sent));
  out.push(slot('amount', isAmount));
  for (const l of own.filter(aged)) if (!isAmount(l) && !isAsk(l) && !last.some(t => t.includes(skeleton(l)))) out.push(l);
  out.push(slot('ask', isAsk));
  return { level, lines: [...new Set(out.filter(Boolean))].map(l => fill(l, vars)) };
}

export const SALES_VARIANTS = [
  'Namaste Bhaiya 🙏\nKaafi din ho gaye, *{lastItem}* ke baad koi order nahi aaya. Kuch chahiye ho to bataiye, stock taiyaar hai.',
  'Namaste Bhaiya 🙏\nNaye maal ki zarurat ho to bata dijiye, hum turant bhej denge.',
  'Bhaiya namaste 🙏\nDukaan ke liye kuch maal chahiye? Naya stock aaya hua hai, ek baar list bhej dijiye.',
];
// On the day the customer said they would pay.
export const PROMISE_VARIANT = 'Namaste Bhaiya 🙏\nAapne {promiseDate} ko payment ki baat kahi thi — *{amount}* baaki hai.\nHo jaye to ek baar bata dijiyega.\n\n*Pending Bills*\n{bills}{payHint}';
// The 1st of the month: everyone with a balance gets one statement (counts as that customer's reminder).
export const STATEMENT_VARIANT = 'Namaste Bhaiya 🙏\n{month} ki shuruaat mein aapka hisaab:\nKul baaki: *{amount}*\n\n*Pending Bills*\n{bills}\n\nSaare bills ki PDF chahiye to *bill* likh kar bhej dijiye.';
// When a payment is recorded in the ERP.
export const THANKS_VARIANT = 'Dhanyawad bhaiya 🙏 *{paid}* ka payment mil gaya hai.\n{after}{ask}'
// added to the thank-you while something is still unpaid
export const THANKS_ASK = '\nBaaki amount bhi dekh ke thoda jaldi kara dijiyega plz. Funds ki zaroorat hai 🙏';
export const PAY_HINT = '\n\nQR code ya account number chahiye to bas *QR* likh kar bhej dijiye.';

// Which stage a payment chase is in, by the age (days since invoice) of the oldest unpaid bill.
export function payStage(ageDays, cfg) {
  if (ageDays >= cfg.payFrequentFromDays) return 'frequent';
  if (ageDays >= cfg.payWeeklyFromDays) return 'weekly';
  return 'early';
}
export const STAGE_LABEL = { due: 'Bill just became due', early: 'Reminder (every 15 days)', weekly: 'Over 1 month: weekly', frequent: 'Over 3 months: every 2nd day' };

// How long the oldest bill has been pending, in words: 394 days → "1 saal se zyada", 200 → "6 mahine se zyada", 95 → "3 mahine se zyada"
export function ageText(days) {
  const d = Math.max(0, Math.floor(+days || 0));
  if (d >= 365) return `${Math.floor(d / 365)} saal se zyada`;
  if (d >= 60) return `${Math.floor(d / 30)} mahine se zyada`;
  return `${d} din se`;
}

// 95 days → "3 mahine", 400 → "1 saal"
export function ageWords(days) { const d = Math.max(0, Math.floor(+days || 0)); return d >= 365 ? `${Math.floor(d / 365)} saal` : d >= 60 ? `${Math.floor(d / 30)} mahine` : `${d} din`; }

export const fill = (tpl, v) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m));
