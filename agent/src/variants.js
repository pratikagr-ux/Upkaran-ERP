// Slightly different wording for each follow-up, so a customer never gets the same message twice in a row.
// The first reminder uses your own template from the ERP (Settings → WhatsApp templates); later ones rotate through these.
// All polite and natural; the tone gets a little more direct as the bill gets older, never rude, never a threat.
// {partyName} {amount} {bills} {oldest} {ageText} {lastItem} are filled in; {payHint} becomes a line about QR / account (if saved).
export const PAYMENT_VARIANTS = {
  early: [
    'Namaste Bhaiya 🙏\nBas ek chhota sa yaad dilana tha — aapka *{amount}* abhi baaki hai.\nSamay mile to payment karwa dijiyega.\n\n*Pending Bills*\n{bills}{payHint}',
    'Namaste Bhaiya 🙏\nUmeed hai kaam-kaaj badhiya chal raha hai. Hamare yahan *{amount}* ka payment pending dikh raha hai.\nKripya ek baar dekh lijiye.\n\n*Pending Bills*\n{bills}{payHint}',
    'Bhaiya namaste 🙏\nPayment ka thoda dekh lijiye please — *{amount}* baaki hai.\n\n*Pending Bills*\n{bills}{payHint}',
  ],
  weekly: [
    'Namaste Bhaiya 🙏\n*{amount}* ka payment kaafi din se pending hai (sabse purana bill {oldest} din ka).\nJitni jaldi ho sake karwa dijiye, badi meherbani hogi.\n\n*Pending Bills*\n{bills}{payHint}',
    'Bhaiya namaste 🙏\nPichhle message ke baad bhi *{amount}* baaki dikh raha hai.\nKab tak ho payega, ek baar bata dijiye to hum note kar lein.\n\n*Pending Bills*\n{bills}{payHint}',
    'Namaste Bhaiya 🙏\nAapke *{amount}* ke payment ka intezaar hai. Is hafte tak ho sake to bahut accha rahega.\n\n*Pending Bills*\n{bills}{payHint}',
    'Namaste Bhaiya 🙏\nPlease payment ka thoda dekhiye, funds ki thodi zaroorat hai. *{amount}* baaki hai — poora na ho sake to jitna ho sake utna bhej dijiye.\n\n*Pending Bills*\n{bills}{payHint}',
  ],
  // kept for a customer set to "Gentle"/old saved wording; the 90+ day stage uses RIGOROUS below
  frequent: [
    'Namaste Bhaiya 🙏\n*{amount}* ka payment {age} se pending hai.\nAapse vinti hai ki jaldi karwa dijiye, ya payment ki ek date bata dijiye.\n\n*Pending Bills*\n{bills}{payHint}',
  ],
};
// The 90+ day chase: one message every 2nd day, each a step further than the one before — not the same text again.
// Warm and polite throughout, direct about what is needed (funds, even half, a date, today). {age} = "4 mahine" / "1 saal".
// Steps 1–2 carry the bills; after the last step it goes on with the closing ones (step 2 onwards) in turn.
export const RIGOROUS = [
  'Namaste Bhaiya 🙏\nBahut din ho gaye, please thoda payment ka dekhiye. Funds ki zaroorat hai.\n\n*Pending Bills*\n{bills}{payHint}',
  'Namaste Bhaiya 🙏\nPlease thoda dekhiye — kam se kam aadha hi karwa dijiye, baaki baad mein kar dena.\nAbhi *{amount}* baaki hai.',
  'Bhaiya namaste 🙏\nPlease ek date bata dijiye, kab tak ho jayega? Hum usi hisaab se rakh lenge.',
  'Namaste Bhaiya 🙏\nPlease thoda dekhiye, {age} ho gaye hain. Please aaj kuchh payment karwa dijiye.',
  'Bhaiya namaste 🙏\nAaj thoda bhi bhej dijiye to badi madad ho jayegi. *{amount}* baaki hai aur funds ki dikkat chal rahi hai.',
  'Namaste Bhaiya 🙏\nAgar koi dikkat hai to khul ke bata dijiye bhaiya, baat karke koi raasta nikal lete hain. Payment {age} se pending hai.',
  'Namaste Bhaiya 🙏\nHisaab ek baar phir bhej raha hu, ek nazar dekh lijiye. Bas payment ka thoda dekhiye please.\n\n*Pending Bills*\n{bills}{payHint}',
  'Bhaiya namaste 🙏\nKaafi baar yaad dila chuka hu, ab please aaj hi kuchh na kuchh payment kar dijiye. *{amount}* baaki hai.',
];
export function rigorousStep(i) { const n = RIGOROUS.length; return i < n ? i : 1 + ((i - n) % (n - 1)); }
// A firm tone — for customers you marked "Firm" (or whose reminders you made firmer yourself). Direct, still respectful.
export const FIRM_VARIANTS = [
  'Namaste Bhaiya 🙏\n*{amount}* ka payment {age} se pending hai. Kai baar yaad dila chuke hain — ab ise aur nahi rok sakte.\nKripya is hafte poora payment clear kar dijiye.\n\n*Pending Bills*\n{bills}{payHint}',
  'Bhaiya namaste 🙏\nAapka *{amount}* abhi tak baaki hai. Aaj-kal mein payment karwa dijiye, nahi to aage ka maal bhejna mushkil hoga.\n\n*Pending Bills*\n{bills}{payHint}',
  'Namaste Bhaiya 🙏\nPayment ke liye yeh hamara aakhri yaad dilana hai — *{amount}* ({age} se) pending hai.\nTurant payment karke screenshot bhej dijiye, ya aaj hi phone par baat kar lijiye.\n\n*Pending Bills*\n{bills}{payHint}',
];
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
