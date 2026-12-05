// Slightly different wording for each follow-up, so a customer never gets the same message twice in a row.
// The first reminder uses your own template from the ERP (Settings → WhatsApp templates); later ones rotate through these.
// All polite and natural; the tone gets a little more direct as the bill gets older, never rude, never a threat.
// {partyName} {amount} {bills} {oldest} {ageText} {lastItem} are filled in; {payHint} becomes a line about QR / account (if saved).
export const PAYMENT_VARIANTS = {
  early: [
    'Namaste Bhaiya 🙏\nBas ek chhota sa yaad dilana tha — *{partyName}* ka *{amount}* abhi baaki hai.\nSamay mile to payment karwa dijiyega.\n\n{bills}{payHint}\n— Pratik, Upkaran',
    'Namaste Bhaiya 🙏\nUmeed hai kaam-kaaj badhiya chal raha hai. Hamare yahan *{amount}* ka payment pending dikh raha hai.\nKripya ek baar dekh lijiye.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
  ],
  weekly: [
    'Namaste Bhaiya 🙏\n*{amount}* ka payment ab kaafi din se pending hai (sabse purana bill {oldest} din ka).\nJitni jaldi ho sake karwa dijiye, badi meherbani hogi.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
    'Bhaiya namaste 🙏\nPichhle message ke baad bhi *{amount}* baaki dikh raha hai.\nKab tak ho payega, ek baar bata dijiye to hum note kar lein.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
    'Namaste Bhaiya 🙏\nAapke *{amount}* ke payment ka intezaar hai. Is hafte tak ho sake to bahut accha rahega.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
  ],
  frequent: [
    'Namaste Bhaiya 🙏\n*{amount}* ka payment {ageText} se pending hai.\nAapse vinti hai ki jaldi karwa dijiye, ya payment ki ek date bata dijiye.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
    'Bhaiya namaste 🙏\nBaar-baar message ke liye maafi chahte hain. *{amount}* abhi bhi baaki hai.\nKoi dikkat ho to bataiye, baat kar lete hain.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
    'Namaste Bhaiya 🙏\nAapke *{amount}* ke payment ka abhi tak intezaar hai.\nAaj-kal mein karwa dijiye to hamein bahut madad milegi.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
    'Bhaiya namaste 🙏\n*{partyName}* ka *{amount}* pending hai, sabse purana bill {oldest} din ka ho gaya hai.\nKripya payment karwa kar screenshot bhej dijiye.\n\n{bills}{payHint}\n— Pratik, Upkaran',
  ],
};
// A firm tone — for customers you marked "Firm" (or whose reminders you made firmer yourself). Direct, still respectful.
export const FIRM_VARIANTS = [
  'Namaste Bhaiya 🙏\n*{amount}* ka payment {ageText} se pending hai. Kai baar yaad dila chuke hain — ab ise aur nahi rok sakte.\nKripya is hafte poora payment clear kar dijiye.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
  'Bhaiya namaste 🙏\n*{partyName}* ka *{amount}* abhi tak baaki hai. Aaj-kal mein payment karwa dijiye, nahi to aage ka maal bhejna mushkil hoga.\n\n{bills}{payHint}\n— Pratik, Upkaran',
  'Namaste Bhaiya 🙏\nPayment ke liye yeh hamara aakhri yaad dilana hai — *{amount}* ({ageText} se) pending hai.\nTurant payment karke screenshot bhej dijiye, ya aaj hi phone par baat kar lijiye.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran',
];
export const SALES_VARIANTS = [
  'Namaste Bhaiya 🙏\nKaafi din ho gaye, *{lastItem}* ke baad koi order nahi aaya. Kuch chahiye ho to bataiye, stock taiyaar hai.\n— Pratik, Upkaran',
  'Namaste Bhaiya 🙏\n*{partyName}* — naye maal ki zarurat ho to bata dijiye, hum turant bhej denge.\n— Pratik, Upkaran',
  'Bhaiya namaste 🙏\nDukaan ke liye kuch maal chahiye? Naya stock aaya hua hai, ek baar list bhej dijiye.\n— Pratik, Upkaran',
];
// On the day the customer said they would pay.
export const PROMISE_VARIANT = 'Namaste Bhaiya 🙏\nAapne {promiseDate} ko payment ki baat kahi thi — *{amount}* baaki hai.\nHo jaye to ek baar bata dijiyega.\n\n*{partyName}*\n{bills}{payHint}\n— Pratik, Upkaran';
// The 1st of the month: everyone with a balance gets one statement (counts as that customer's reminder).
export const STATEMENT_VARIANT = 'Namaste Bhaiya 🙏\n*{partyName}* — {month} ki shuruaat mein aapka hisaab:\nKul baaki: *{amount}*\n\n{bills}\n\nSaare bills ki PDF chahiye to *bill* likh kar bhej dijiye.\n— Pratik, Upkaran';
// When a payment is recorded in the ERP.
export const THANKS_VARIANT = 'Dhanyawad bhaiya 🙏 *{paid}* ka payment mil gaya hai.\n{after}\n— Pratik, Upkaran';
export const PAY_HINT = '\n\nQR code ya account number chahiye to bas *QR* likh kar bhej dijiye.';

// Which stage a payment chase is in, by the age (days since invoice) of the oldest unpaid bill.
export function payStage(ageDays, cfg) {
  if (ageDays >= cfg.payFrequentFromDays) return 'frequent';
  if (ageDays >= cfg.payWeeklyFromDays) return 'weekly';
  return 'early';
}
export const STAGE_LABEL = { due: 'Bill just became due', early: 'Reminder (every 15 days)', weekly: 'Over 2 months: weekly', frequent: 'Over 3 months: 3 times a week' };

// How long the oldest bill has been pending, in words: 394 days → "1 saal se zyada", 200 → "6 mahine se zyada", 95 → "3 mahine se zyada"
export function ageText(days) {
  const d = Math.max(0, Math.floor(+days || 0));
  if (d >= 365) return `${Math.floor(d / 365)} saal se zyada`;
  if (d >= 60) return `${Math.floor(d / 30)} mahine se zyada`;
  return `${d} din se`;
}

export const fill = (tpl, v) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m));
