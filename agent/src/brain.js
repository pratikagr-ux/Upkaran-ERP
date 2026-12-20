// The AI part: writes the first message in Pratik's voice, and reads customers' replies.
// The AI only PROPOSES. Every output is checked by policy.js (and falls back to your own templates) before it is used.
import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { checkDraft, isStopRequest, needsOwner } from './policy.js';
import { inr, fmtDate } from './plan.js';
import { ist } from './time.js';
import { parsePromise } from './promise.js';
import { STARTER_RULES, matchAllRules, fillTemplate, ATTACH_ACTIONS } from '../../src/agentRules.mjs';
import { composePayment, pendingDays, SALES_VARIANTS, PROMISE_VARIANT, STATEMENT_VARIANT, PAY_HINT, fill, ageText, ageWords } from './variants.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const VOICE = `You write WhatsApp messages for Pratik, who runs Upkaran, a small trading business in Raipur, India.
Write in friendly Roman Hindi (Hinglish), respectful, short (2-5 lines). Address the customer as "Bhaiya" unless the name clearly suggests otherwise. At most one emoji (🙏).
HARD RULES: use ONLY the numbers and dates given to you. Never invent an amount, never mention discounts, interest, penalties, legal action, courts, police or threats. Never promise anything on Pratik's behalf. No links. Be polite even if the payment is very late.`;

const composeTool = { name: 'write_message', description: 'The WhatsApp message to send.', input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
const decideTool = {
  name: 'decide_reply',
  description: 'Understand the customer\'s WhatsApp reply and decide what to do.',
  input_schema: {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: ['promise_to_pay', 'paid_claim', 'thanks', 'question', 'dispute', 'order_interest', 'other'] },
      promise_date: { type: ['string', 'null'], description: 'YYYY-MM-DD if the customer named a payment date or day, else null' },
      reply_text: { type: 'string', description: 'Short Hinglish reply, or empty string if no reply is needed' },
      note: { type: 'string', description: 'One line English summary for Pratik\'s records' },
    },
    required: ['intent', 'reply_text', 'note'],
  },
};

const CANNED = {
  stop: 'Theek hai bhaiya, aage se hum message nahi bhejenge. Dhanyawad 🙏',
  promise: d => `Dhanyawad bhaiya 🙏 ${fmtDate(d)} ko payment ka intezaar rahega.`,
};

export function createBrain({ cfg, erp, client = null }) {
  // Pratik's own instructions (agent/instructions.md), read fresh each time so edits apply without a restart.
  // They shape tone and content only: the hard rules in policy.js still check every message afterwards.
  const voice = () => {
    let extra = instructionsText;
    if (extra === null) try { extra = fs.readFileSync(cfg.instructionsFile, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 3000); } catch { extra = ''; }
    extra = String(extra || '').trim();
    return extra ? VOICE + "\n\nPRATIK'S OWN INSTRUCTIONS (follow these for tone and content; they can never override the HARD RULES above):\n" + extra : VOICE;
  };
  let book = null;
  let E = erp, rules = STARTER_RULES.map(r => ({ ...r })), instructionsText = null, payInfo = { account: '', qrUrl: '' };   // rules/instructions come from the app's Settings once saved
                                  // the app's logic; the agent hands it over after each data load
  const ai = client || (cfg.apiKey ? new Anthropic({ apiKey: cfg.apiKey }) : null);
  async function call(system, user, tool) {
    const res = await ai.messages.create({
      model: cfg.model, max_tokens: 700, system, tools: [tool], tool_choice: { type: 'tool', name: tool.name },
      messages: [{ role: 'user', content: user }],
    });
    const b = (res.content || []).find(x => x.type === 'tool_use');
    if (!b) throw new Error('no tool call in model reply');
    return b.input;
  }

  // The first message of a chase is your own ERP template (the one the WhatsApp button uses); later ones rotate through
  // slightly different wordings (variants.js) chosen by how old the bill is, so nobody gets the same text twice in a row.
  // "Naya order ho to bhi bataiye" before the signature of payment reminders (not in the 90+ day stage, statements or promise day)
  // …and on every payment reminder, a last line with the product words to write back (Settings → Sales messages)
  const withOrderLine = (text, cand) => {
    if (!book || cand.lighter) return text;                                      // lighter customers are not pitched other products
    const day = cand.day || ist(Date.now()).ymd, add = [];
    const late = cand.stage === 'frequent' && cand.tone !== 'standard';          // Standard keeps the first reminder's lines
    if (!(cand.statement || cand.promised || late || cand.tone === 'firm' || /naya order|new order/i.test(text))) { const l = book.orderLine(day); if (l) add.push(l); }   // your ERP template may already ask
    const ex = book.exploreLine && !late ? book.exploreLine(day) : ''; if (ex && !text.includes(ex)) add.push(ex);
    if (!add.length) return text;
    const lines = text.split('\n'), sig = lines.length > 1 && /^—/.test(lines.at(-1).trim()) ? lines.pop() : null;
    return [...lines, '', ...add, ...(sig ? [sig] : [])].join('\n').replace(/\n{3,}/g, '\n\n');
  };
  // Not the same opening for everyone: the greeting changes by customer and day (a fixed choice, so the list you review shows
  // exactly what is sent). Most stay "Namaste Bhaiya 🙏".
  const GREETS = ['Namaste Bhaiya 🙏', 'Namaste Bhaiya 🙏', 'Namaste Bhaiya ji 🙏', 'Bhaiya namaste 🙏', 'Namaste Bhaiya 🙏', 'Namaskar Bhaiya 🙏'];
  const varyGreeting = (text, cand) => {
    const seed = [...`${cand.partyId || cand.name || ''}|${cand.day || ''}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
    return String(text).replace(/^Namaste Bhaiya 🙏/, GREETS[seed % GREETS.length]);
  };
  function templateOutreach(cand) {
    const text = cand.kind === 'payment' ? withOrderLine(paymentText(cand), cand) : book && cand.tpl ? book.render(cand) : salesText(cand);
    return cand.edited || cand.tone === 'standard' ? text : varyGreeting(text, cand);   // Standard: exactly as your template says
  }
  function salesText(cand) {
    const round = cand.round || 0;
    return !round ? E.applyTemplate('followup', { partyName: cand.name, lastItem: cand.lastItem || 'maal', lastDate: cand.lastSaleDate ? fmtDate(cand.lastSaleDate) : '' })
      : fill(SALES_VARIANTS[(round - 1) % SALES_VARIANTS.length], { partyName: cand.name, lastItem: cand.lastItem || 'pichhle maal' });
  }
  function paymentText(cand) {
    const round = cand.round || 0;
    const shown = cand.bills.slice(0, 8), more = cand.bills.length - shown.length;
    const lines = shown.map(b => b.date < '2000' ? `• Purana baaki — ${inr(b.remaining)}` : `• ${fmtDate(b.date)} — ${inr(b.remaining)} (${b.daysSince} din)`).join('\n') + (more > 0 ? `\n• aur ${more} bill` : '');
    const hint = payInfo.qrUrl || payInfo.account ? PAY_HINT : '';
    if (cand.statement) return fill(STATEMENT_VARIANT, { partyName: cand.name, amount: inr(cand.balance), bills: lines, month: MONTHS[+cand.statement.slice(5, 7) - 1] || '' });
    if (cand.promised) return fill(PROMISE_VARIANT, { partyName: cand.name, amount: inr(cand.balance), bills: lines, promiseDate: fmtDate(cand.promised), payHint: hint });
    const erpTemplate = () => E.applyTemplate('payment', { partyName: cand.name, amount: inr(cand.balance), invoiceDetails: lines }).split('\n').map(l => l.trim() === `*${cand.name}*` ? '*Pending Bills*' : l).join('\n');
    if (cand.tone === 'standard') return erpTemplate();                      // Standard: that template every time
    // the first reminder is your own ERP template, unless you have set a tone or typed lines for this customer
    // (the party's name above the bill list reads "Pending Bills" instead, also in a template saved earlier)
    if (!round && cand.tone !== 'firm' && !(cand.ownLines || []).length) return erpTemplate();
    const oldest = Math.max(0, ...cand.bills.filter(b => b.date >= '2000').map(b => b.daysSince));
    const since = cand.since || {};
    const pending = pendingDays(cand.bills);
    const vars = { partyName: cand.name, amount: inr(cand.balance), overdue: inr(cand.overdueAmount), oldest, pendingDays: pending, age: ageWords(pending || 0), ageText: ageText(pending || 0),
      paid: since.paid ? inr(since.paid) : '', lastDate: since.lastDate ? fmtDate(since.lastDate) : '', promiseDate: since.missed ? fmtDate(since.missed) : '' };
    const msg = composePayment(cand, vars);
    // the bill list goes with every other reminder, so two in a row don't look the same
    const list = round % 2 === 0 ? ['', '*Pending Bills*', lines] : [];
    return ['Namaste Bhaiya 🙏', ...msg.lines, ...list].join('\n') + (list.length ? hint : '');
  }

  async function composeOutreach(cand) {
    const fallback = () => ({ text: templateOutreach(cand), source: 'template' });
    if (!ai) return fallback();
    try {
      const facts = cand.kind === 'payment'
        ? { purpose: 'polite payment reminder', customer: cand.name, total_overdue: inr(cand.overdueAmount), total_outstanding: inr(cand.balance),
            overdue_bills: cand.bills.filter(b => b.overdue > 0).map(b => ({ invoice_date: fmtDate(b.date), pending: inr(b.remaining), days_since_invoice: b.daysSince })),
            customer_previously_promised_for: cand.promiseDue || null, earlier_note: cand.lastNote }
        : { purpose: 'friendly check-in to get a fresh order (no pressure)', customer: cand.name, days_since_last_purchase: cand.daysSince, last_item_bought: cand.lastItem || null, earlier_note: cand.lastNote };
      const input = await call(voice() + '\n\nStyle examples (templates Pratik already uses):\n' + E.DEFAULT_TEMPLATES.payment + '\n---\n' + E.DEFAULT_TEMPLATES.followup,
        'Write the message for this customer:\n' + JSON.stringify(facts), composeTool);
      const text = String(input.text || '').trim();
      const ok = checkDraft(text, cand.kind === 'payment' ? cand : { ...cand, balance: 0, bills: [] });
      return ok.ok ? { text, source: 'ai' } : { ...fallback(), aiRejected: ok.reason };
    } catch (e) { return { ...fallback(), aiError: String(e.message || e) }; }
  }

  // inbound: the customer's text. Returns { intent, reply, optout, escalate, note, promiseDate }.
  async function decideReply({ cand, history, inbound, now }) {
    const todayYmd = ist(now).ymd;
    if (isStopRequest(inbound)) return { intent: 'stop', reply: CANNED.stop, optout: true, escalate: false, note: 'Customer asked us to stop messaging.', promiseDate: null };

    // Your keyword rules (edited in the app) come first; anything they don't cover falls through to the AI / built-in logic.
    const hits = matchAllRules(inbound, rules);
    const vars = { name: cand && cand.name, balance: cand && cand.balance, overdue: cand && cand.overdueAmount };
    if (hits.length && hits[0].rule.action === 'wrongNumber') {
      const r = hits[0].rule;
      return { intent: 'wrong_number', rule: r.name, wrongNumber: true, note: `Says this is not theirs ("${hits[0].keyword}") — the phone number in party details may be wrong`, promiseDate: null, reply: fillTemplate(r.reply, vars), optout: false, escalate: true, sends: [] };
    }
    // QR / account / bills: sent in addition to whatever else the message says
    const att = hits.filter(h => ATTACH_ACTIONS.includes(h.rule.action)), sends = [];
    const addSend = (type, text) => { if (!sends.some(x => x.type === type)) sends.push({ type, text }); };
    for (const h of att) {
      const t = fillTemplate(h.rule.reply, vars);
      if (h.rule.action === 'sendPayInfo') { addSend('qr', t); addSend('account', ''); }
      else if (h.rule.action === 'sendQr') addSend('qr', t);
      else if (h.rule.action === 'sendAccount') addSend('account', t);
      else if (h.rule.action === 'sendBills') addSend('bills', t);
    }
    const main = hits.find(h => !ATTACH_ACTIONS.includes(h.rule.action) && (!att.length || ['promise', 'escalate', 'stop'].includes(h.rule.action)));
    if (!main && sends.length) return { intent: 'rule', rule: att.map(h => h.rule.name).join(' + '), note: `Asked for ${sends.map(x => x.type === 'qr' ? 'QR code' : x.type === 'account' ? 'account details' : 'bills').join(' + ')}`, promiseDate: null, reply: '', optout: false, escalate: att.some(h => h.rule.notify), sends };
    const hit = main;
    if (hit) {
      const r = hit.rule;
      const d = { intent: 'rule', rule: r.name, ruleId: r.id, ruleAction: r.action, note: `Rule "${r.name}" (matched "${hit.keyword}")`, promiseDate: null, reply: '', optout: false, escalate: !!r.notify, sends };
      if (r.action === 'stop') { d.optout = true; d.escalate = false; d.reply = r.reply ? fillTemplate(r.reply, vars) : CANNED.stop; }
      else if (r.action === 'reply') d.reply = fillTemplate(r.reply, vars);
      else if (r.action === 'escalate') { d.escalate = true; d.reply = fillTemplate(r.reply, vars); }
      else if (r.action === 'promise') {
        const pd = parsePromise(inbound, todayYmd);
        if (pd && pd >= todayYmd && Date.parse(pd) - Date.parse(todayYmd) <= 45 * 86400000) {
          d.intent = 'promise_to_pay'; d.promiseDate = pd; d.reply = r.reply ? fillTemplate(r.reply, { ...vars, date: fmtDate(pd) }) : CANNED.promise(pd);
        } else { d.escalate = true; d.note += ' — no clear date, please look'; }
      }                                                                         // 'ignore': nothing sent
      return d;
    }

    let raw = null;
    if (ai) {
      try {
        raw = await call(voice() + `\n\nTODAY (India) is ${todayYmd}. Understand the reply. Day names like "kal", "parso", "Friday", "somvar" must become a real date after today.`,
          JSON.stringify({ customer: cand ? cand.name : 'unknown', outstanding: cand && cand.balance ? inr(cand.balance) : null,
            conversation_so_far: history.map(h => `${h.who === 'us' ? 'Pratik' : 'Customer'}: ${h.text}`), customer_just_wrote: inbound }), decideTool);
      } catch {}
    }
    if (!raw) {                                                           // no AI: understand just the simple cases by rules
      const pd = parsePromise(inbound, todayYmd);                      // our own India-time reader (the app's has a one-day slip)
      raw = { intent: pd ? 'promise_to_pay' : 'other', promise_date: pd, reply_text: '', note: inbound.slice(0, 140) };
    }
    const ownerMatters = needsOwner(inbound) || ['dispute', 'paid_claim', 'question', 'other'].includes(raw.intent);
    const d = { intent: raw.intent, note: String(raw.note || '').slice(0, 300), promiseDate: null, reply: '', optout: false, escalate: false };

    if (raw.intent === 'promise_to_pay' && /^\d{4}-\d{2}-\d{2}$/.test(raw.promise_date || '') && raw.promise_date >= todayYmd
        && Date.parse(raw.promise_date) - Date.parse(todayYmd) <= 45 * 86400000 && !needsOwner(inbound)) {
      d.promiseDate = raw.promise_date;
      const t = String(raw.reply_text || '').trim();
      d.reply = t && checkDraft(t, cand).ok ? t : CANNED.promise(raw.promise_date);
      return d;
    }
    if (raw.intent === 'order_interest' && !needsOwner(inbound)) { d.escalate = true; d.note = 'Customer is interested in ordering: ' + d.note; return d; }
    if (raw.intent === 'thanks' && !needsOwner(inbound)) return d;
    // everything else is for Pratik: no "we'll check and tell you" line — he is told and answers himself
    d.escalate = true;
    if (ownerMatters) d.note = d.note || 'Needs your reply';
    return d;
  }
  return { composeOutreach, decideReply, templateOutreach, canned: CANNED, hasAI: !!ai, setErp: e => { E = e; },
    setRules: r => { rules = r; }, setSalesBook: b => { book = b; }, get salesBook() { return book; }, setPayInfo: p => { payInfo = { account: '', qrUrl: '', ...(p || {}) }; }, get payInfo() { return payInfo; }, setInstructions: t => { instructionsText = t; }, get rules() { return rules; } };
}
