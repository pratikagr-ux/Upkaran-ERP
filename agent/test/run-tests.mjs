import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { loadErp } from '../src/erpData.js';
import { loadConfig } from '../src/config.js';
import { openState } from '../src/agentState.js';
import { createAgent } from '../src/agent.js';
import { isPostDue } from '../src/cloud.js';
import { project, addDays } from '../src/calendar.js';
import { createSalesBook } from '../src/sales.js';
import { PAY_LINES, HARSH, ageText } from '../src/variants.js';
import { createBrain } from '../src/brain.js';
import { createFakeTransport } from '../src/transport/fake.js';
import { sentTodayCount, canPostStatus, dailyLimit, canSendOutreach, canReply, checkDraft, isStopRequest, needsOwner, withinOutreachHours, amountsIn } from '../src/policy.js';
import { buildCandidates } from '../src/plan.js';
import { normPhone } from '../src/phone.js';
import { parsePromise } from '../src/promise.js';
import { createCloud } from '../src/cloud.js';
import { understandSales, matchCategory, sanitizeSales, activeSeasons, DEFAULT_SALES_CATEGORIES } from '../../src/salesKit.mjs';
import { STARTER_RULES, matchRule, keywordMatches, normText, fillTemplate, sanitizeSettings, audienceParties, normPhone as sharedNormPhone, DEFAULT_AUDIENCE } from '../../src/agentRules.mjs';

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; } catch (e) { fail++; console.log('FAIL', name, '\n   ', e.message); } };
const eq = (a, b, m = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`); };
const ok = (c, m = 'condition') => { if (!c) throw new Error(m); };

// Tuesday 11:00 India time, relative to real "today" for the ERP's own day counting
const realDay = off => new Date(Date.now() - off * 86400000).toISOString().slice(0, 10);
const TUE_11 = Date.parse('2026-12-08T05:30:00Z');
// the older tests were written for a flat 4-day payment gap; the staged pace (15 days → weekly → 3 a week) has its own tests below
const OLD_PACE = { paymentGapDays: 4, maxUnansweredPayment: 3, payWeeklyFromDays: 5000, payFrequentFromDays: 6000, afterPaymentDays: 0, chatQuietDays: 0, thankYou: 0, goodPayerSlow: 0, monthlyStatement: 0, introGapDays: 0, leadReplies: 0 };
const cfgBase = (over = {}) => ({ ...loadConfig({}), dayPlan: false, standingOn: 0, booksReport: 0, photoFill: 0, mode: 'live', ownerPhone: '919000000001', model: 'x', apiKey: '', ...OLD_PACE, ...over });

const rows = () => ({
  'data:parties': [
    { id: 'A', name: 'Alpha Traders', type: 'customer', phone: '9811111111', ob: 0, credit: 30 },   // owes, overdue
    { id: 'B', name: 'Beta Stores', type: 'customer', phone: '9822222222', ob: 0, credit: 30 },    // owes but not yet due
    { id: 'C', name: 'Gamma NoPhone', type: 'customer', phone: '', ob: 0, credit: 30 },            // overdue, no phone
    { id: 'D', name: 'Delta Supplier', type: 'supplier', phone: '9833333333', ob: 0, credit: 30 },
    { id: 'E', name: 'Epsilon Promised', type: 'customer', phone: '9844444444', ob: 0, credit: 30 },// overdue but promised a later date
    { id: 'F', name: 'Zeta Quiet', type: 'customer', phone: '9855555555', ob: 0, credit: 30 },     // paid up, hasn't bought for 50 days
    { id: 'G', name: 'Eta Both', type: 'both', phone: '9866666666', ob: 0, credit: 30 },           // overdue → must NOT get a sales pitch
  ],
  'data:sales': [
    { id: 's1', partyId: 'A', date: realDay(70), total: 12000, items: [{ itemName: 'Widget', qty: 5 }] },
    { id: 's2', partyId: 'B', date: realDay(5), total: 3000, items: [{ itemName: 'Gadget', qty: 1 }] },
    { id: 's3', partyId: 'C', date: realDay(80), total: 8000, items: [{ itemName: 'Widget', qty: 2 }] },
    { id: 's4', partyId: 'E', date: realDay(65), total: 5000, items: [{ itemName: 'Widget', qty: 1 }] },
    { id: 's5', partyId: 'F', date: realDay(50), total: 4000, items: [{ itemName: 'Gadget', qty: 4 }] },
    { id: 's6', partyId: 'G', date: realDay(60), total: 9000, items: [{ itemName: 'Widget', qty: 3 }] },
  ],
  'data:payments': [{ id: 'p1', partyId: 'F', date: realDay(48), amount: 4000 }],
  'data:followups': [{ id: 'fu1', partyId: 'E', partyName: 'Epsilon Promised', date: realDay(3), response: 'kal dega', followUpDate: '2026-12-20', type: 'payment', status: 'open' }],
});

const fakeAI = () => { const c = { next: null, calls: [] }; c.messages = { create: async req => { c.calls.push(req); const v = typeof c.next === 'function' ? c.next(req) : c.next; if (v instanceof Error) throw v; return { content: [{ type: 'tool_use', input: v }] }; } }; return c; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
async function build({ cfg = cfgBase(), ai = null, clock = { t: TUE_11 }, rowsFn = rows, erpWriter = null } = {}) {
  const store = openState(tmp()), transport = createFakeTransport();
  const erpLoader = loadErp, brain = createBrain({ cfg, erp: await loadErp(rowsFn()), client: ai });
  const agent = createAgent({ cfg, loadRows: async () => rowsFn(), loadErp: erpLoader, transport, brain, store, erpWriter, now: () => clock.t, rnd: () => 0.5 });
  return { agent, store, transport, brain, clock, cfg };
}

// ── phone ──
await t('phone numbers', () => { eq(normPhone('98111 11111'), '919811111111'); eq(normPhone('+91 98111-11111'), '919811111111'); eq(normPhone('12345'), null); eq(normPhone('0 9811111111'.replace(' ', '')), '919811111111'); });

await t('promise reader (India time, Hinglish)', () => {
  const fri = '2026-12-04';                                           // a Friday
  eq(parsePromise('bhaiya kal tak kar dunga', fri), '2026-12-05'); eq(parsePromise('aaj shaam tak', fri), '2026-12-04');
  eq(parsePromise('parso dunga', fri), '2026-12-06'); eq(parsePromise('friday ko dunga', fri), '2026-12-11'); eq(parsePromise('somvar ko', fri), '2026-12-07');
  eq(parsePromise('3 din mein', fri), '2026-12-07'); eq(parsePromise('agle hafte dunga', fri), '2026-12-11');
  eq(parsePromise('10 tarikh ko', fri), '2026-12-10'); eq(parsePromise('2 tarikh ko', fri), '2027-01-02');
  eq(parsePromise('abhi nahi de sakta', fri), null); eq(parsePromise('hello', fri), null);
});
// ── policy ──
const baseSt = () => ({ paused: false, optouts: [], log: [], lastOut: {}, unanswered: {} });
const cand = { kind: 'payment', phone: '919811111111', balance: 12000, overdueAmount: 12000, bills: [{ remaining: 12000 }] };
await t('business hours in India time', () => {
  const c = cfgBase();
  ok(withinOutreachHours(TUE_11, c)); ok(!withinOutreachHours(Date.parse('2026-12-08T03:00:00Z'), c), '8:30am is too early');
  ok(!withinOutreachHours(Date.parse('2026-12-08T13:00:00Z'), c), '6:30pm is too late'); ok(!withinOutreachHours(Date.parse('2026-12-06T05:30:00Z'), c), 'Sunday');
});
await t('policy blocks paused, opt-out, no phone, owner, off', () => {
  const c = cfgBase();
  eq(canSendOutreach({ cand, now: TUE_11, cfg: c, st: { ...baseSt(), paused: true } }).reason, 'paused by owner');
  eq(canSendOutreach({ cand, now: TUE_11, cfg: c, st: { ...baseSt(), optouts: [cand.phone] } }).reason, 'customer opted out');
  eq(canSendOutreach({ cand: { ...cand, phone: null }, now: TUE_11, cfg: c, st: baseSt() }).reason, 'no valid phone number');
  eq(canSendOutreach({ cand: { ...cand, phone: '919000000001' }, now: TUE_11, cfg: c, st: baseSt() }).reason, 'owner number');
  eq(canSendOutreach({ cand, now: TUE_11, cfg: { ...c, mode: 'off' }, st: baseSt() }).reason, 'agent is off');
});
await t('policy: per-customer gap, daily and hourly caps', () => {
  const c = cfgBase({ maxNewPerDay: 2, maxPerHour: 5 });
  const recent = { ...baseSt(), lastOut: { [cand.phone]: { payment: TUE_11 - 2 * 86400000 } } };
  ok(!canSendOutreach({ cand, now: TUE_11, cfg: c, st: recent }).ok, 'contacted 2 days ago');
  const old = { ...baseSt(), lastOut: { [cand.phone]: { payment: TUE_11 - 5 * 86400000 } } };
  ok(canSendOutreach({ cand, now: TUE_11, cfg: c, st: old }).ok, '5 days ago is fine');
  const full = { ...baseSt(), log: [1, 2].map(i => ({ ts: TUE_11 - i * 7200000, dir: 'out', mode: 'live', kind: 'payment', status: 'sent' })) };
  eq(canSendOutreach({ cand, now: TUE_11, cfg: c, st: full }).reason, 'daily limit reached');
  const hourly = { ...baseSt(), log: [1, 2, 3, 4, 5].map(i => ({ ts: TUE_11 - i * 60000, dir: 'out', mode: 'live', kind: 'payment', status: 'sent' })) };
  eq(canSendOutreach({ cand, now: TUE_11, cfg: cfgBase({ rampStart: 10, maxPerHour: 5 }), st: hourly }).reason, 'hourly limit reached');
  const failedOnly = { ...baseSt(), log: [1, 2, 3, 4, 5].map(i => ({ ts: TUE_11 - i * 60000, dir: 'out', mode: 'live', kind: 'payment', status: 'failed' })) };
  ok(canSendOutreach({ cand, now: TUE_11, cfg: cfgBase({ rampStart: 10, maxPerHour: 5 }), st: failedOnly }).ok, 'failed sends do not count');
});
await t('daily limit ramps up gradually', () => {
  const c = cfgBase({ maxNewPerDay: 10, rampStart: 3, rampStep: 1, rampHoldDays: 0 });
  eq(dailyLimit(c, { firstOutreachYmd: null }, TUE_11), 3);
  eq(dailyLimit(c, { firstOutreachYmd: '2026-12-08' }, TUE_11), 3);
  eq(dailyLimit(c, { firstOutreachYmd: '2026-12-05' }, TUE_11), 6);
  eq(dailyLimit(c, { firstOutreachYmd: '2026-11-01' }, TUE_11), 10, 'never above the maximum');
});
await t('policy: no sales pitch while chasing money; stop chasing after several unanswered', () => {
  const sales = { ...cand, kind: 'sales' };
  const chasing = { ...baseSt(), lastOut: { [cand.phone]: { payment: TUE_11 - 3 * 86400000 } } };
  eq(canSendOutreach({ cand: sales, now: TUE_11, cfg: cfgBase(), st: chasing }).reason, 'payment follow-up in progress');
  const silent = { ...baseSt(), unanswered: { [cand.phone]: 3 } };
  ok(/owner should call/.test(canSendOutreach({ cand, now: TUE_11, cfg: cfgBase(), st: silent }).reason));
});
await t('policy: replies', () => {
  const c = cfgBase();
  ok(canReply({ phone: cand.phone, now: TUE_11, cfg: c, st: baseSt() }).ok);
  ok(!canReply({ phone: cand.phone, now: Date.parse('2026-12-08T17:30:00Z'), cfg: c, st: baseSt() }).ok, '11pm');
  const lots = { ...baseSt(), log: Array.from({ length: 6 }, (_, i) => ({ ts: TUE_11 - i * 1000, dir: 'out', phone: cand.phone, kind: 'reply', mode: 'live' })) };
  eq(canReply({ phone: cand.phone, now: TUE_11, cfg: c, st: lots }).reason, 'reply limit for this customer today');
});
await t('draft checks', () => {
  ok(checkDraft('Namaste bhaiya 🙏 aapka ₹12,000 baaki hai.', cand).ok);
  ok(!checkDraft('Aapka ₹15,000 baaki hai', cand).ok, 'wrong amount');
  ok(!checkDraft('Hum discount denge', cand).ok); ok(!checkDraft('court mein jayenge', cand).ok); ok(!checkDraft('dekho https://x.com', cand).ok);
  ok(!checkDraft('x'.repeat(800), cand).ok); ok(!checkDraft('   ', cand).ok);
  ok(!checkDraft('Aapka ₹12,000 baaki hai', null).ok, 'no amounts in a general message');
  eq(amountsIn('₹1,23,456 aur Rs 500 aur 12 din'), [123456, 500]);
});
await t('stop and escalation words', () => {
  for (const s of ['stop', 'Mat bhejo message', 'please do not message me', 'band karo']) ok(isStopRequest(s), s);
  ok(!isStopRequest('kal payment kar dunga'));
  for (const s of ['bill galat hai', 'maine already paid kar diya', 'maal damage tha', 'rate kam karo', 'I will go to court']) ok(needsOwner(s), s);
  ok(!needsOwner('kal tak bhej dunga'));
});

await t('a second data load really replaces the first (customers who paid drop out)', async () => {
  const r1 = rows(); let e = await loadErp(r1);
  ok(buildCandidates(e, cfgBase(), TUE_11).payment.some(c => c.partyId === 'A'), 'A owes at first');
  const r2 = rows(); r2['data:payments'].push({ id: 'pay-A', partyId: 'A', date: realDay(0), amount: 12000 });
  e = await loadErp(r2);
  ok(!buildCandidates(e, cfgBase(), TUE_11).payment.some(c => c.partyId === 'A'), 'A paid, so no more reminders');
});
// ── planner ──
await t('planner picks the right customers', async () => {
  const erp = await loadErp(rows());
  const c = buildCandidates(erp, cfgBase(), TUE_11);
  const pay = c.payment.map(x => x.partyId).sort(), sal = c.sales.map(x => x.partyId).sort();
  eq(pay, ['A', 'C', 'G'], 'payment');                  // B not due, D supplier, E promised later, F paid
  ok(!sal.includes('A') && !sal.includes('G') && !sal.includes('C') && !sal.includes('E'), 'no sales pitch to anyone overdue');
  ok(sal.includes('F'), 'quiet paid-up customer gets a sales check-in');
  const a = c.payment.find(x => x.partyId === 'A'); eq(Math.round(a.balance), 12000); ok(a.maxOverdueDays >= 30);
  eq(c.payment.find(x => x.partyId === 'C').phone, null);
});

// ── shadow mode never touches WhatsApp ──
await t('shadow mode: logs would-send, never sends', async () => {
  const { agent, transport, store } = await build({ cfg: cfgBase({ mode: 'shadow' }) });
  const r = await agent.tick();
  eq(r.action, 'sent'); eq(transport.sent.length, 0, 'nothing sent'); eq(store.st.log.at(-1).status, 'would-send');
});
await t('live mode: one message per gap, payment first, to the right number', async () => {
  const { agent, transport, clock } = await build();
  const r1 = await agent.tick(); eq(r1.action, 'sent'); eq(r1.kind, 'payment');
  eq(transport.sent.length, 1); eq(transport.sent[0].phone, '919811111111'); ok(/12,000/.test(transport.sent[0].text) || /12000/.test(transport.sent[0].text), transport.sent[0].text);
  eq((await agent.tick()).action, 'waiting', 'must wait between messages');
  clock.t += 6 * 60000; const r2 = await agent.tick();                  // next: G (overdue, 9000) — C has no phone
  eq(r2.action, 'sent'); eq(transport.sent[1].phone, '919866666666');
  clock.t += 6 * 60000; const r3 = await agent.tick();                  // then the sales check-in for F
  eq(r3.kind, 'sales'); eq(transport.sent[2].phone, '919855555555');
  clock.t += 6 * 60000; eq((await agent.tick()).action, 'idle', 'nobody left');
});
await t('every 4th new conversation is a sales check-in when one is eligible', async () => {
  const rows2 = () => { const r = rows(); r['data:parties'].push(...[1, 2, 3, 4, 5].map(i => ({ id: 'P' + i, name: 'Pay ' + i, type: 'customer', phone: '98100000' + String(10 + i), ob: 0, credit: 30 })));
    r['data:sales'].push(...[1, 2, 3, 4, 5].map(i => ({ id: 'ps' + i, partyId: 'P' + i, date: realDay(70), total: 1000 * (i + 5), items: [{ itemName: 'W', qty: 1 }] }))); return r; };
  const cfg = cfgBase({ rampStart: 20, maxNewPerDay: 20, maxPerHour: 20, salesEvery: 4 }), clock = { t: TUE_11 };
  const store = openState(tmp()), transport = createFakeTransport();
  const agent = createAgent({ cfg, loadRows: async () => rows2(), loadErp, transport, brain: createBrain({ cfg, erp: await loadErp(rows2()) }), store, now: () => clock.t, rnd: () => 0 });
  const kinds = []; for (let i = 0; i < 8; i++) { const r = await agent.tick();  if (r.action === 'sent') kinds.push(r.kind); clock.t += 6 * 60000; }
  eq(kinds.slice(0, 4), ['payment', 'payment', 'payment', 'sales']); eq(kinds[4], 'payment');
});
await t('3 failed sends in a row pauses the agent', async () => {
  const { agent, transport, clock, store } = await build();
  transport.send = async () => { throw new Error('not connected'); };
  for (let i = 0; i < 4; i++) { await agent.tick(); clock.t += 6 * 60000; }
  ok(store.st.paused, 'paused'); eq(store.st.log.filter(e => e.status === 'failed').length >= 3, true);
});
await t('outside hours nothing is sent', async () => {
  const { agent, transport } = await build({ clock: { t: Date.parse('2026-12-08T17:30:00Z') } });
  eq((await agent.tick()).action, 'idle'); eq(transport.sent.length, 0);
});
await t('switching shadow → live forgets pretend sends', async () => {
  const dir = tmp(); const s1 = openState(dir);
  s1.st.modeSeen = 'shadow'; s1.st.lastOut = { '919811111111': { payment: TUE_11 } }; s1.save();
  const s2 = openState(dir);
  createAgent({ cfg: cfgBase({ mode: 'live' }), loadRows: async () => rows(), loadErp: loadErp, transport: createFakeTransport(), brain: createBrain({ cfg: cfgBase(), erp: await loadErp(rows()) }), store: s2, now: () => TUE_11 });
  eq(s2.st.lastOut, {});
});

// ── AI drafts are checked ──
await t('AI draft with a wrong amount falls back to your template', async () => {
  const ai = fakeAI(); ai.next = { text: 'Namaste bhaiya 🙏 aapka ₹99,999 baaki hai.\n— Pratik, Upkaran' };
  const { agent, transport } = await build({ ai });
  await agent.tick(); ok(!/99,999/.test(transport.sent[0].text)); ok(/12,000/.test(transport.sent[0].text));
});
await t('AI draft that mentions a discount never goes out', async () => {
  const ai = fakeAI(); ai.next = { text: 'Bhaiya discount mil jayega agar aaj ₹12,000 de do 🙏' };
  const { agent, transport } = await build({ ai });
  await agent.tick(); ok(!/discount/i.test(transport.sent[0].text));
});
await t('AI draft that is fine is used; AI error falls back', async () => {
  const ai = fakeAI(); ai.next = { text: 'Namaste Bhaiya 🙏 aapke ₹12,000 pending hain, kripya dekh lijiye.\n— Pratik, Upkaran' };
  let b = await build({ ai }); await b.agent.tick(); ok(/pending hain/.test(b.transport.sent[0].text), 'AI text used');
  const ai2 = fakeAI(); ai2.next = new Error('API down');
  b = await build({ ai: ai2 }); await b.agent.tick(); ok(/Namaste Bhaiya/.test(b.transport.sent[0].text), 'template');
});

await t('your own instructions reach the AI (and edits apply without a restart)', async () => {
  const f = path.join(tmp(), 'instructions.md'); fs.writeFileSync(f, '<!-- ignore me -->\nAlways mention that stock is available.');
  const ai = fakeAI(); ai.next = { text: 'Namaste Bhaiya 🙏 aapke ₹12,000 pending hain.\n— Pratik, Upkaran' };
  const cfg = cfgBase({ instructionsFile: f }); const b = createBrain({ cfg, erp: await loadErp(rows()), client: ai });
  const c = { kind: 'payment', name: 'Alpha Traders', phone: '919811111111', balance: 12000, overdueAmount: 12000, bills: [{ date: '2026-10-01', remaining: 12000, daysSince: 60, overdue: 30 }] };
  await b.composeOutreach(c); ok(/Always mention that stock is available/.test(ai.calls[0].system) && !/ignore me/.test(ai.calls[0].system), 'instructions in, comments out');
  fs.writeFileSync(f, 'Changed rule.'); await b.composeOutreach(c); ok(/Changed rule/.test(ai.calls[1].system), 'edit picked up');
  const none = createBrain({ cfg: cfgBase({ instructionsFile: '/nonexistent' }), erp: await loadErp(rows()), client: ai }); await none.composeOutreach(c); ok(!/OWN INSTRUCTIONS/.test(ai.calls[2].system), 'no file is fine');
});
// ── replies ──
const inboundSetup = async (ai = null) => { const b = await build({ ai }); await b.agent.tick(); b.transport.sent.length = 0; b.clock.t += 600000; return b; };
await t('customer promises a date: noted, thanked, left alone until then', async () => {
  const ai = fakeAI(); ai.next = { intent: 'promise_to_pay', promise_date: '2026-12-12', reply_text: '', note: 'Will pay Saturday' };
  const b = await inboundSetup(ai);
  const r = await b.agent.handleInbound({ phone: '919811111111', text: 'bhaiya shanivar ko dunga' });
  eq(r.intent, 'promise_to_pay'); eq(b.store.st.promises.A, '2026-12-12'); eq(b.store.st.notes.length, 1);
  ok(b.transport.sent.some(m => m.phone === '919811111111' && /12 Dec/.test(m.text)), 'thanked with the date');
  eq(b.store.st.unanswered['919811111111'], 0);
  await b.agent.refresh(true); ok(!b.agent.cands.payment.some(c => c.partyId === 'A'), 'no more reminders to A until the promise date');
});
await t('promise date in the past or too far is not trusted', async () => {
  const ai = fakeAI(); ai.next = { intent: 'promise_to_pay', promise_date: '2026-12-01', reply_text: '', note: 'x' };
  const b = await inboundSetup(ai);
  const r = await b.agent.handleInbound({ phone: '919811111111', text: 'jaldi karunga bhaiya' });
  eq(r.escalated, true); eq(b.store.st.promises.A, undefined);
});
await t('dispute / already paid: fixed polite line + owner is told, no argument', async () => {
  const ai = fakeAI(); ai.next = { intent: 'dispute', promise_date: null, reply_text: 'Aapka bill galat nahi hai, ₹5 kam karte hain discount', note: 'Says bill is wrong' };
  const b = await inboundSetup(ai);
  await b.agent.handleInbound({ phone: '919811111111', text: 'bill galat hai, maine already paid kar diya' });
  const toCust = b.transport.sent.find(m => m.phone === '919811111111'), toOwner = b.transport.sent.find(m => m.phone === '919000000001');
  ok(!toCust, 'no "we will check" line — you answer'); ok(/galat hai/.test(toOwner.text), 'owner told');
  eq(b.store.st.escalations.length, 1);
});
await t('"stop" is honoured permanently, even without AI', async () => {
  const b = await inboundSetup(null);
  await b.agent.handleInbound({ phone: '919811111111', text: 'Please stop messaging me' });
  ok(b.store.st.optouts.includes('919811111111')); ok(/nahi bhejenge/.test(b.transport.sent[0].text));
  await b.agent.refresh(true); b.clock.t += 10 * 86400000 + 3600000;
  b.transport.sent.length = 0; for (let i = 0; i < 6; i++) { await b.agent.tick(); b.clock.t += 6 * 60000; }
  ok(!b.transport.sent.some(m => m.phone === '919811111111'), 'never messaged again');
});
await t('no AI: "kal dunga" is still understood by the app\'s own rules', async () => {
  const b = await inboundSetup(null);
  const r = await b.agent.handleInbound({ phone: '919811111111', text: 'kal dega' });
  ok(['promise_to_pay', 'other'].includes(r.intent));
});
await t('unknown numbers get no reply', async () => {
  const b = await inboundSetup(null);
  const r = await b.agent.handleInbound({ phone: '919899999999', text: 'hello' });
  eq(r.action, 'lead-told-owner'); eq(b.transport.sent.filter(m => m.phone === '919899999999').length, 0); ok(b.transport.sent.some(m => m.phone === '919000000001' && /hello/.test(m.text)), 'you are told');
});
await t('owner commands: pause, status, resume', async () => {
  const b = await inboundSetup(null);
  await b.agent.handleInbound({ phone: '919000000001', text: 'pause' }); ok(b.store.st.paused);
  b.clock.t += 6 * 60000; eq((await b.agent.tick()).action, 'idle');
  await b.agent.handleInbound({ phone: '919000000001', text: 'status' }); ok(b.transport.sent.some(m => /PAUSED/.test(m.text)));
  await b.agent.handleInbound({ phone: '919000000001', text: 'resume' }); ok(!b.store.st.paused);
});
await t('daily summary goes to the owner once, after 7pm', async () => {
  const b = await inboundSetup(null);
  b.clock.t = Date.parse('2026-12-08T13:45:00Z');                       // 7:15pm IST
  await b.agent.tick(); await b.agent.tick();
  eq(b.transport.sent.filter(m => /Agent summary/.test(m.text)).length, 1);
});

const fakeDb = () => {
  const db = { events: [], notes: [], control: { u1: { command: null, heartbeat: null } }, calls: [] };
  db.fetch = async (url, opt = {}) => {
    const u = new URL(url), p = u.pathname.replace('/rest/v1', ''), body = opt.body ? JSON.parse(opt.body) : null; db.calls.push(opt.method + ' ' + p);
    const ok = (data, status = 200) => ({ ok: true, status, text: async () => (data === null ? '' : JSON.stringify(data)) });
    if (p === '/kv_store') return ok([{ user_id: 'u1' }]);
    if (p === '/agent_events') { for (const r of body) if (!db.events.some(e => e.line === r.line)) db.events.push(r); return ok(null, 201); }
    if (p === '/agent_notes') { for (const r of body) if (!db.notes.some(e => e.line === r.line)) db.notes.push(r); return ok(null, 201); }
    if (p === '/agent_control' && opt.method === 'POST') { Object.assign(db.control.u1, { heartbeat: body[0].heartbeat }); return ok(null, 201); }
    if (p === '/agent_control' && opt.method === 'GET') return ok([{ command: db.control.u1.command }]);
    if (p === '/agent_control' && opt.method === 'PATCH') { Object.assign(db.control.u1, body); return ok(null, 204); }
    return { ok: false, status: 404, text: async () => 'unknown ' + p };
  };
  return db;
};
// ── keyword rules and app settings ──
await t('keyword matching: whole words, phrases, prefix *, Hindi, punctuation', () => {
  ok(keywordMatches(normText('Maine PAYMENT kar diya!'), 'kar diya')); ok(!keywordMatches(normText('orders bhejo'), 'order')); ok(keywordMatches(normText('orders bhejo'), 'order*'));
  ok(keywordMatches(normText('बिल गलत है'), 'गलत')); ok(!keywordMatches(normText('karna'), 'kal')); ok(keywordMatches(normText('kal.'), 'kal'));
  eq(matchRule('hello', STARTER_RULES), null); eq(matchRule('Thanks ji', STARTER_RULES).rule.name, 'Thanks / OK');
  eq(matchRule('bill galat hai maine pehle hi kar diya', STARTER_RULES).rule.name, 'Dispute / complaint', 'dispute wins over paid');
  ok(matchRule('kal', [{ ...STARTER_RULES[0], enabled: false }]) === null, 'disabled rules are skipped');
});
await t('templates fill name, balance, overdue and date', () => { eq(fillTemplate('{name}: {balance} / {overdue} on {date}', { name: 'A', balance: 12000, overdue: 5000, date: '5 Dec' }), 'A: ₹12,000 / ₹5,000 on 5 Dec'); });
await t('settings from the app are clamped to hard limits', () => {
  const s = sanitizeSettings({ limits: { maxNewPerDay: 999, hoursStart: 2, hoursEnd: 1, daysOn: [], gapSecondsMin: 5, rampStart: 80 }, rules: [{ name: 'x', action: 'bogus', keywords: 'a, b ,' }], instructions: 'y'.repeat(5000) });
  eq(s.limits.maxNewPerDay, 60); eq(s.limits.hoursStart, 8); ok(s.limits.hoursEnd > s.limits.hoursStart); eq(s.limits.daysOn, [1, 2, 3, 4, 5, 6]); eq(s.limits.gapSecondsMin, 45);
  ok(s.limits.rampStart <= s.limits.maxNewPerDay); eq(s.rules[0].action, 'escalate'); eq(s.rules[0].keywords, ['a', 'b']); eq(s.instructions.length, 3000);
});
await t('rules drive replies without any AI: promise, paid, dispute, thanks, order, custom rule', async () => {
  const run = async text => { const b = await inboundSetup(null); const r = await b.agent.handleInbound({ phone: '919811111111', text }); return { r, b, mine: b.transport.sent.filter(m => m.phone === '919811111111'), owner: b.transport.sent.filter(m => m.phone === '919000000001') }; };
  const dbg = (n, x) => { if (process.env.DBG) console.log(n, JSON.stringify(x.owner.map(o => o.text.slice(0, 60))), JSON.stringify(x.mine.map(o => o.text.slice(0, 40)))); };
  let x = await run('parso tak dunga bhaiya'); dbg('promise', x); eq(x.r.intent, 'promise_to_pay'); ok(/Dhanyawad/.test(x.mine[0].text) && /\d/.test(x.mine[0].text)); eq(x.owner.length, 0, 'no alert for a plain promise');
  x = await run('maine already paid kar diya'); eq(x.mine.length, 0, 'no holding line'); eq(x.owner.length, 1, 'owner told about a payment claim');
  x = await run('bill galat hai'); eq(x.mine.length, 0); eq(x.owner.length, 1);
  x = await run('ok thanks'); dbg('thanks', x); eq(x.mine.length, 0); eq(x.owner.length, 0);
  x = await run('Orders bhej do'); ok(!x.mine.some(m => /check karke/.test(m.text))); eq(x.owner.length, 1);
  x = await run('hello kaise ho'); eq(x.owner.length, 1, 'unknown text goes to the owner'); eq(x.mine.length, 0, 'no reply');
  const b = await inboundSetup(null); b.agent.applySettings({ rules: [{ id: 'c', name: 'Holiday', enabled: true, action: 'reply', notify: false, keywords: ['diwali', 'chutti'], reply: 'Hi {name}, {balance} baaki hai. Diwali ki shubhkamnayein 🙏' }] });
  await b.agent.handleInbound({ phone: '919811111111', text: 'Diwali ki chutti hai' }); ok(/Hi Alpha Traders, ₹12,000 baaki hai/.test(b.transport.sent.at(-1).text), b.transport.sent.at(-1).text);
});
await t('saved settings change the limits at once and survive a restart; promise rule with no date goes to the owner', async () => {
  const b = await build(); b.agent.applySettings({ limits: { maxNewPerDay: 2, rampStart: 2, hoursStart: 9, hoursEnd: 17 } });
  eq(b.cfg.maxNewPerDay, 2); eq(b.cfg.hoursStart, 9);
  const b2 = await inboundSetup(null); b2.agent.applySettings({ rules: [{ id: 'p', name: 'Pay soon', enabled: true, action: 'promise', notify: false, keywords: ['jaldi'], reply: '' }] });
  const r = await b2.agent.handleInbound({ phone: '919811111111', text: 'jaldi dunga' }); eq(r.escalated, true);
  const dir = tmp(); const s1 = openState(dir); const cfg2 = cfgBase({ mode: 'shadow' });
  createAgent({ cfg: cfg2, loadRows: async () => rows(), loadErp, transport: null, brain: createBrain({ cfg: cfg2, erp: await loadErp(rows()) }), store: s1, now: () => TUE_11 }).applySettings({ limits: { maxNewPerDay: 7 } });
  const cfg3 = cfgBase({ mode: 'shadow' }); createAgent({ cfg: cfg3, loadRows: async () => rows(), loadErp, transport: null, brain: createBrain({ cfg: cfg3, erp: await loadErp(rows()) }), store: openState(dir), now: () => TUE_11 });
  eq(cfg3.maxNewPerDay, 7, 'applied again after restart');
});
await t('cloud: reads settings only when present', async () => {
  const db = fakeDb(); const orig = db.fetch; let row = [{ settings: null, settings_at: null }];
  const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/x', fetchImpl: async (u, o) => new URL(u).pathname.endsWith('/agent_control') && o.method === 'GET' && /settings/.test(u) ? { ok: true, status: 200, text: async () => JSON.stringify(row) } : orig(u, o) });
  eq(await cloud.readSettings(), null); row = [{ settings: { limits: { maxNewPerDay: 5 } }, settings_at: '2026-12-04T05:00:00Z' }]; eq((await cloud.readSettings()).settings.limits.maxNewPerDay, 5);
});
// ── status posts (product photo + caption) ──
await t('audience: only the chosen roles, valid numbers, no opt-outs, no duplicates', () => {
  const parties = [{ id: 1, name: 'A', type: 'customer', phone: '98111 11111' }, { id: 2, name: 'B', type: 'both', phone: '+91 9822222222' }, { id: 3, name: 'S', type: 'supplier', phone: '9833333333' },
    { id: 4, name: 'T', type: 'transporter', phone: '9844444444' }, { id: 5, name: 'N', type: 'customer', phone: '12345' }, { id: 6, name: 'D', type: 'customer', phone: '9811111111' }, { id: 7, name: 'O', type: 'customer', phone: '9855555555' }];
  eq(audienceParties(parties, DEFAULT_AUDIENCE, ['919855555555']).map(p => p.name), ['A', 'B'], 'customers + both; invalid, duplicate and opted-out dropped');
  eq(audienceParties(parties, { mode: 'erp', roles: ['supplier', 'transporter'] }).map(p => p.name), ['S', 'T']); eq(audienceParties(parties, { mode: 'erp', roles: [] }).length, 3, 'no roles chosen falls back to the default');
  eq(sharedNormPhone('98111 11111'), '919811111111'); eq(audienceParties(parties, DEFAULT_AUDIENCE)[0].phone, '919811111111');
});
await t('status policy: hours, daily cap, gap, pause, off, and 0 turns posts off', () => {
  const c = cfgBase({ maxPostsPerDay: 2, statusGapMinutes: 30, statusAnyTime: 0 }), st = { paused: false, appPaused: false, statusLog: [] };
  ok(canPostStatus({ now: TUE_11, cfg: c, st }).ok);
  eq(canPostStatus({ now: Date.parse('2026-12-08T17:30:00Z'), cfg: c, st }).reason, 'outside business hours');
  const pc = { ...c, pauseStopsStatus: 1 }; eq(canPostStatus({ now: TUE_11, cfg: pc, st: { ...st, paused: true } }).reason, 'paused by owner'); eq(canPostStatus({ now: TUE_11, cfg: pc, st: { ...st, appPaused: true } }).reason, 'paused from the app');
  eq(canPostStatus({ now: TUE_11, cfg: { ...c, mode: 'off' }, st }).reason, 'agent is off'); eq(canPostStatus({ now: TUE_11, cfg: { ...c, maxPostsPerDay: 0 }, st }).reason, 'status posts are turned off');
  eq(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 10 * 60000, mode: 'live' }] } }).reason, 'too soon after the last post');
  ok(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 40 * 60000, mode: 'live' }] } }).ok);
  eq(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 90 * 60000, mode: 'live' }, { ts: TUE_11 - 40 * 60000, mode: 'live' }] } }).reason, 'daily post limit reached');
  ok(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 10 * 60000, mode: 'shadow' }] } }).ok, 'shadow posts do not count against live');
  const any = { ...c, statusAnyTime: 1 };
  ok(canPostStatus({ now: Date.parse('2026-12-08T17:30:00Z'), cfg: any, st }).ok, 'any time: 11 pm is fine'); ok(canPostStatus({ now: Date.parse('2026-12-13T09:00:00Z'), cfg: any, st }).ok, 'any time: Sunday is fine');
  eq(canPostStatus({ now: TUE_11, cfg: { ...any, maxPostsPerDay: 0 }, st }).reason, 'status posts are turned off'); eq(canPostStatus({ now: TUE_11, cfg: { ...any, pauseStopsStatus: 1 }, st: { ...st, paused: true } }).reason, 'paused by owner');
  eq(canPostStatus({ now: TUE_11, cfg: any, st: { ...st, statusLog: [{ ts: TUE_11 - 10 * 60000, mode: 'live' }] } }).reason, 'too soon after the last post');
});
const fakePosts = (list = []) => { const db = { posts: list.map((p, i) => ({ id: i + 1, status: 'approved', caption: 'Naya stock aaya', image_url: 'https://img.example/p.jpg', audience: DEFAULT_AUDIENCE, ...p })), claimed: new Set(), finished: [] };
  const cloud = { duePosts: async nowMs => db.posts.filter(p => isPostDue(p, nowMs)),
    claimPost: async (post, nowMs) => { const p = db.posts.find(x => x.id === post.id); if (!p || p.status !== 'approved' || db.claimed.has(p.id)) return false;
      if (p.repeat) { const d = new Date(nowMs + 5.5 * 3600e3).toISOString().slice(0, 10); if (p.last_day === d) return false; p.last_day = d; return true; } p.status = 'posting'; db.claimed.add(p.id); return true; },
    finishPost: async (id, patch) => { Object.assign(db.posts.find(x => x.id === id), patch); db.finished.push({ id, ...patch }); } };
  return { db, cloud }; };
const okImg = () => ({ ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer });
await t('status shadow mode: marks "would post", counts the audience, touches nothing', async () => {
  const { agent, transport } = await build({ cfg: cfgBase({ mode: 'shadow', maxPostsPerDay: 2 }) }); const { db, cloud } = fakePosts([{}]);
  const r = await agent.tickStatus(cloud, async () => { throw new Error('must not download in shadow'); });
  eq(r.action, 'would-post'); eq(r.viewers, 5); eq(db.posts[0].status, 'would-post'); eq(db.posts[0].viewers, 5); ok(db.posts[0].posted_at); eq(transport.statuses.length, 0);
});
await t('status live: downloads the photo, posts to exactly the audience, records it, respects the gap', async () => {
  const { agent, transport, clock, store } = await build({ cfg: cfgBase({ mode: 'live', maxPostsPerDay: 3, statusGapMinutes: 30 }) }); const { db, cloud } = fakePosts([{}, { caption: 'second' }]);
  const r = await agent.tickStatus(cloud, async u => { eq(u, 'https://img.example/p.jpg'); return okImg(); });
  eq(r.action, 'posted'); eq(transport.statuses.length, 1); eq(transport.statuses[0].caption, 'Naya stock aaya'); eq(transport.statuses[0].image.length, 4);
  eq(transport.statuses[0].jids.sort(), ['919811111111@s.whatsapp.net', '919822222222@s.whatsapp.net', '919844444444@s.whatsapp.net', '919855555555@s.whatsapp.net', '919866666666@s.whatsapp.net'], 'customers + both with numbers; supplier and no-phone excluded');
  eq(db.posts[0].status, 'posted'); eq(db.posts[0].viewers, 5); eq(store.st.statusLog.length, 1);
  eq((await agent.tickStatus(cloud, async () => okImg())).reason, 'too soon after the last post'); eq(db.posts[1].status, 'approved', 'second waits');
  clock.t += 31 * 60000; eq((await agent.tickStatus(cloud, async () => okImg())).action, 'posted'); eq(db.posts[1].caption, 'second');
});
await t('status: opted-out customers are left out; a different audience is respected', async () => {
  const { agent, transport, store } = await build({ cfg: cfgBase({ mode: 'live' }) }); store.st.optouts.push('919822222222'); const { cloud } = fakePosts([{ audience: { mode: 'erp', roles: ['customer'] } }]);
  await agent.tickStatus(cloud, async () => okImg()); ok(!transport.statuses[0].jids.includes('919822222222@s.whatsapp.net') && !transport.statuses[0].jids.includes('919866666666@s.whatsapp.net'), 'optout and both-role excluded');
});
await t('status failures are recorded, never retried silently: no photo, bad link, download error, WhatsApp error, empty audience, long caption', async () => {
  const run = async (post, fetchImpl, mut) => { const b = await build({ cfg: cfgBase({ mode: 'live' }) }); if (mut) mut(b); const f = fakePosts([post]); const r = await b.agent.tickStatus(f.cloud, fetchImpl || (async () => okImg())); return { r, p: f.db.posts[0], b }; };
  let x = await run({ image_url: null }); eq(x.r.action, 'failed'); eq(x.p.status, 'failed'); ok(/no photo/.test(x.p.error));
  x = await run({ image_url: 'http://insecure/x.jpg' }); eq(x.p.status, 'failed');
  x = await run({}, async () => ({ ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) })); ok(/Could not download/.test(x.p.error) && /404/.test(x.p.error));
  x = await run({}, async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, arrayBuffer: async () => new ArrayBuffer(3) })); ok(/not an image/.test(x.p.error));
  x = await run({}, null, b => { b.transport.sendStatus = async () => { throw new Error('rate-overlimit'); }; }); ok(/did not accept/.test(x.p.error) && /rate-overlimit/.test(x.p.error)); eq(x.b.store.st.statusLog.length, 0, 'a failed post does not use up the daily limit');
  x = await run({ audience: { mode: 'erp', roles: ['transporter'] } }); ok(/Nobody in the chosen audience/.test(x.p.error));
  x = await run({ caption: 'x'.repeat(1001) }); ok(/too long/.test(x.p.error));
});
await t('status: the same post cannot be claimed twice (two agents, or a restart)', async () => {
  const { agent, transport } = await build({ cfg: cfgBase({ mode: 'live' }) }); const { db, cloud } = fakePosts([{}]); db.claimed.add(1);
  eq((await agent.tickStatus(cloud, async () => okImg())).action, 'claimed-elsewhere'); eq(transport.statuses.length, 0);
});
await t('status: nothing is posted while paused (when the pause covers Status), outside hours (when hours are on), or with posts turned off', async () => {
  for (const [cfg, mut] of [[{ pauseStopsStatus: 1 }, b => b.agent.applyCommand('pause')], [{ maxPostsPerDay: 0 }, null], [{ statusAnyTime: 0 }, b => { b.clock.t = Date.parse('2026-12-08T17:30:00Z'); }]]) {
    const b = await build({ cfg: cfgBase({ mode: 'live', ...cfg }) }); if (mut) mut(b); const f = fakePosts([{}]); const r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(r.action, 'idle'); eq(b.transport.statuses.length, 0); eq(f.db.posts[0].status, 'approved');
  }
});
await t('status: "everyone" adds the contacts WhatsApp has told the agent about (live only)', async () => {
  const b = await build({ cfg: cfgBase({ mode: 'live' }) }); b.transport.knownContacts = () => ['919700000001', '919822222222']; const f = fakePosts([{ audience: { mode: 'all', roles: ['customer', 'both'] } }]);
  const r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(r.viewers, 6, '5 ERP people + 1 extra contact (one overlap)'); ok(b.transport.statuses[0].jids.includes('919700000001@s.whatsapp.net'));
});
await t('status: cloud helpers claim atomically and fetch due posts', async () => {
  const calls = []; const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/x', fetchImpl: async (u, o) => { calls.push(o.method + ' ' + decodeURIComponent(u.replace('https://x.supabase.co/rest/v1', ''))); const txt = o.method === 'PATCH' && /status=eq.approved/.test(u) ? '[{"id":7}]' : '[]'; return { ok: true, status: 200, text: async () => txt }; } });
  eq(await cloud.claimPost({ id: 7 }), true); await cloud.duePosts(); await cloud.finishPost(7, { status: 'posted' }); await cloud.resetStuckPosts();
  ok(calls[0] === 'PATCH /agent_posts?id=eq.7&status=eq.approved', calls[0]); ok(/status=eq.approved&order=created_at.asc/.test(calls[1]), calls[1]); ok(/status=eq.posting/.test(calls[3]));
});
await t('status: 0 minutes between posts lets the whole set go out together, still within the daily limit', async () => {
  const b = await build({ cfg: cfgBase({ mode: 'live', maxPostsPerDay: 15, statusGapMinutes: 0 }) });
  const f = fakePosts(Array.from({ length: 16 }, (_, i) => ({ caption: 'p' + i, repeat: { days: [], time: '09:00' }, active: true })));
  const acts = []; for (let i = 0; i < 17; i++) acts.push((await b.agent.tickStatus(f.cloud, async () => okImg())).action);
  eq(acts.filter(a => a === 'posted').length, 15); eq(acts.at(-1), 'idle'); eq(b.transport.statuses.length, 15);
});
await t('status: a daily set bigger than the daily limit takes turns (least recently posted first, one-time posts before the set)', async () => {
  const rows = [{ id: 1, status: 'approved', repeat: {}, last_day: '2026-12-07' }, { id: 2, status: 'approved', repeat: {}, last_day: null }, { id: 3, status: 'approved', repeat: {}, last_day: '2026-12-06' }, { id: 4, status: 'approved' }];
  const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/x', fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(rows) }) });
  eq((await cloud.duePosts(TUE_11)).map(p => p.id).join(','), '4,2,3,1');
});

await t('daily Status set: posts once on each chosen day from its time, stays approved, failures wait for the next day', async () => {
  // TUE_11 is Tuesday 11:00 IST
  const b = await build({ cfg: cfgBase({ mode: 'live', maxPostsPerDay: 5, statusGapMinutes: 5 }) });
  const f = fakePosts([{ caption: 'daily', repeat: { days: [1, 2, 3, 4, 5, 6], time: '10:30' }, active: true, times: 0 }, { caption: 'later', repeat: { days: [2], time: '18:00' }, active: true }, { caption: 'sunday', repeat: { days: [0], time: null }, active: true }, { caption: 'paused', repeat: { days: [2] }, active: false }]);
  let r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(r.action, 'posted'); eq(b.transport.statuses[0].caption, 'daily');
  eq(f.db.posts[0].status, 'approved', 'stays in the set'); eq(f.db.posts[0].times, 1); ok(f.db.posts[0].last_day);
  b.clock.t += 10 * 60000; eq((await b.agent.tickStatus(f.cloud, async () => okImg())).action, 'none', 'not twice a day; 18:00 not yet; Sunday-only and paused skipped');
  b.clock.t += 7 * 3600e3; eq((await b.agent.tickStatus(f.cloud, async () => okImg())).action, 'posted'); eq(b.transport.statuses[1].caption, 'later');
  b.clock.t += 24 * 3600e3 - 7 * 3600e3; r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(b.transport.statuses[2].caption, 'daily', 'next day it goes again'); eq(f.db.posts[0].times, 2);
  b.transport.sendStatus = async () => { throw new Error('boom'); }; b.clock.t += 24 * 3600e3;
  r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(r.action, 'failed'); eq(f.db.posts[0].status, 'approved', 'failure keeps it in the set'); ok(/next day/.test(f.db.posts[0].error));
  b.clock.t += 10 * 60000; eq((await b.agent.tickStatus(f.cloud, async () => okImg())).action, 'none', 'no silent retry the same day');
});
await t('isPostDue: one-time and daily rules', async () => {
  ok(isPostDue({ status: 'approved' }, TUE_11)); ok(!isPostDue({ status: 'draft' }, TUE_11)); ok(!isPostDue({ status: 'approved', schedule_at: new Date(TUE_11 + 60000).toISOString() }, TUE_11));
  ok(isPostDue({ status: 'approved', repeat: { days: [] } }, TUE_11), 'no days = every day'); ok(!isPostDue({ status: 'approved', repeat: { time: '11:01' } }, TUE_11)); ok(isPostDue({ status: 'approved', repeat: { time: '11:00' } }, TUE_11));
  ok(!isPostDue({ status: 'approved', repeat: {}, last_day: '2026-12-08' }, TUE_11)); ok(!isPostDue({ status: 'approved', repeat: {}, active: false }, TUE_11));
});

// ── app screen support ──
await t('uploads outbox lines to the cloud once, in order, and notes promises', async () => {
  const dir = tmp(), file = path.join(dir, 'outbox.jsonl'); const db = fakeDb();
  const mk = o => JSON.stringify({ at: '2026-12-08T05:30:00.000Z', ...o });
  fs.writeFileSync(file, [mk({ type: 'message', dir: 'out', kind: 'payment', mode: 'shadow', status: 'would-send', phone: '919811111111', name: 'Alpha', text: 'hi' }),
    mk({ type: 'promise', partyId: 'A', name: 'Alpha', response: 'kal dunga', followUpDate: '2026-12-09' }), mk({ type: 'escalation', name: 'Beta', text: 'galat', note: 'dispute' })].join('\n') + '\n');
  const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', outboxFile: file, fetchImpl: db.fetch });
  let cur = await cloud.flush(0); eq(cur, 3); eq(db.events.length, 3); eq(db.events[0].line, 1); eq(db.events[0].user_id, 'u1'); eq(db.events[0].status, 'would-send');
  eq(db.notes.length, 1); eq(db.notes[0].follow_up_date, '2026-12-09');
  cur = await cloud.flush(cur); eq(db.events.length, 3, 'nothing re-sent');
  fs.appendFileSync(file, mk({ type: 'message', dir: 'in', phone: '919811111111', text: 'ok' }) + '\n');
  cur = await cloud.flush(0); eq(db.events.length, 4, 're-upload from 0 is harmless (duplicates ignored)');
});
await t('a failing cloud keeps the cursor so nothing is lost', async () => {
  const dir = tmp(), file = path.join(dir, 'outbox.jsonl'); fs.writeFileSync(file, JSON.stringify({ at: '2026-12-08T05:30:00Z', type: 'message' }) + '\n');
  const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: file, fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }) });
  let threw = false; try { await cloud.flush(0); } catch { threw = true; } ok(threw);
});
await t('missing tables are recognised', async () => {
  const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/nonexistent', fetchImpl: async () => ({ ok: false, status: 404, text: async () => '{"code":"42P01","message":"relation does not exist"}' }) });
  try { await cloud.takeCommand(); } catch {} ok(cloud.missingTables);
});
await t('pause / resume commands from the app are applied once', async () => {
  const db = fakeDb(); db.control.u1.command = 'pause';
  const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/x', fetchImpl: db.fetch });
  eq(await cloud.takeCommand(), 'pause'); eq(await cloud.takeCommand(), null, 'cleared after being read');
  db.control.u1.command = 'selfdestruct'; eq(await cloud.takeCommand(), null, 'unknown commands ignored');
});
await t('app pause stops sending; resume clears every pause; snapshot reports it', async () => {
  const { agent, transport, clock, store } = await build();
  agent.applyCommand('pause'); eq((await agent.tick()).reason, 'paused from the app'); eq(transport.sent.length, 0);
  eq(agent.snapshot().pausedBy, 'app'); eq(agent.snapshot().paused, true);
  store.st.paused = true; agent.applyCommand('resume'); eq(store.st.paused, false); eq(store.st.appPaused, false);
  clock.t += 6 * 60000; eq((await agent.tick()).action, 'sent');
  const s = agent.snapshot(); eq(s.today.payment, 1); eq(s.mode, 'live'); ok(s.candidates.payment >= 2); eq(s.limitToday, 3);
});
await t('promises and escalations are written to the outbox for the app', async () => {
  const ai = fakeAI(); ai.next = { intent: 'promise_to_pay', promise_date: '2026-12-12', reply_text: '', note: 'x' };
  const b = await inboundSetup(ai);
  await b.agent.handleInbound({ phone: '919811111111', text: 'shanivar ko dunga' });
  const ob = fs.readFileSync(path.join(b.store.dir, 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  ok(ob.some(e => e.type === 'promise' && e.followUpDate === '2026-12-12' && e.name === 'Alpha Traders'));
  const b2 = await inboundSetup(null); await b2.agent.handleInbound({ phone: '919811111111', text: 'bill galat hai' });
  const ob2 = fs.readFileSync(path.join(b2.store.dir, 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  ok(ob2.some(e => e.type === 'escalation' && e.text === 'bill galat hai'));
});


// ── the follow-up calendar: 14 days, approve day by day, kept in step with payments, sales and follow-ups ──
const TODAY = '2026-12-08';
const more = n => { const r = rows(); r['data:parties'].push(...Array.from({ length: n }, (_, i) => ({ id: 'P' + (i + 1), name: 'Pay ' + (i + 1), type: 'customer', phone: '98100000' + String(11 + i), ob: 0, credit: 30 })));
  r['data:sales'].push(...Array.from({ length: n }, (_, i) => ({ id: 'ps' + (i + 1), partyId: 'P' + (i + 1), date: realDay(70), total: 1000 * (i + 5), items: [{ itemName: 'W', qty: 1 }] }))); return r; };
const planBuild = async (over = {}, rowsFn = rows) => { const b = await build({ cfg: cfgBase({ dayPlan: true, ...over }), rowsFn }); await b.agent.tick(); return b; };
const calDay = (b, d = TODAY) => b.agent.calendar.view.days.find(x => x.day === d);
const names = (b, d = TODAY) => calDay(b, d).items.filter(i => i.status === 'queued' || i.status === 'review').map(i => i.name);
const item = (b, name, d = TODAY) => [...calDay(b, d).items, ...calDay(b, d).skipped].find(i => i.name === name);
const act = (b, op, key, text, day = TODAY) => b.agent.applyPlanActions([{ op, key, text, day }]);
const keyOf = (b, name, d = TODAY) => item(b, name, d).key;

await t('calendar: 14 days, today planned, nothing sent until you approve; Sunday is off', async () => {
  const b = await planBuild();
  eq(b.agent.calendar.view.days.length, 14); eq(names(b), ['Alpha Traders', 'Eta Both', 'Zeta Quiet']);
  eq((await b.agent.tick()).action, 'idle'); eq(b.transport.sent.length, 0);
  const sun = calDay(b, '2026-12-13'); ok(sun.off && sun.items.length === 0);
});
await t('calendar: approve today → messages go in order, with gaps', async () => {
  const b = await planBuild(); await act(b, 'approve');
  eq((await b.agent.tick()).action, 'sent'); eq(b.transport.sent[0].phone, '919811111111');
  eq((await b.agent.tick()).action, 'waiting');
  b.clock.t += 6 * 60000; await b.agent.tick(); eq(b.transport.sent[1].phone, '919866666666');
  eq(calDay(b).items.filter(i => i.status === 'sent').length, 2);
});
await t('calendar: approving one day does not approve the next', async () => {
  const b = await planBuild(); await act(b, 'approve', null, null, '2026-12-09');
  eq((await b.agent.tick()).action, 'idle'); eq(b.transport.sent.length, 0);
});
await t('calendar: reminders repeat after the gap; promised dates and follow-ups land on their day', async () => {
  const b = await planBuild();
  const fri = item(b, 'Alpha Traders', '2026-12-12'); ok(fri, 'Alpha again 4 days later'); eq(fri.origin, 'repeat');
  const e = item(b, 'Epsilon Promised', '2026-12-21'); ok(e && e.origin === 'followup', 'Epsilon on the Monday after its follow-up date (20th is a Sunday)');
  ok(!names(b).includes('Epsilon Promised'));
});
await t('calendar: days in the message are counted for the day it is sent', async () => {
  const b = await planBuild(); const din = s => +(/\((\d+) din\)/.exec(s) || [])[1];
  const d0 = din(item(b, 'Alpha Traders').text), d4 = din(item(b, 'Alpha Traders', '2026-12-12').text);
  const want = 70 + Math.round((Date.parse(TODAY) - Date.parse(realDay(0))) / 86400000);   // the bill is 70 days before the real today; the message counts to the send day
  ok(want > 70 && d0 === want, 'counted to the send day, not the real today: ' + d0 + ' (want ' + want + ')'); eq(d4, d0 + 4, 'four days later in the Friday message');
});
await t('calendar: more due than the day allows → the rest move to the next day', async () => {
  const b = await planBuild({ rampHoldDays: 0 }, () => more(5));
  eq(names(b).length, 3); const tomorrow = calDay(b, '2026-12-09').items;
  ok(tomorrow.some(i => i.movedFrom), 'carried over'); ok(tomorrow.length === 4, 'limit grows by 1 a day: ' + tomorrow.length);
});
await t('calendar: a limit changed in the app re-plans the calendar at the next check (no wait for the data refresh)', async () => {
  const b = await planBuild({ rampHoldDays: 7 }, () => more(5));
  eq(calDay(b, '2026-12-09').limit, 3, 'held at the day-1 limit');
  b.agent.applySettings({ ...sanitizeSettings({}), limits: { ...sanitizeSettings({}).limits, maxNewPerDay: 10, rampStart: 3, rampStep: 1, rampHoldDays: 1 } });
  await b.agent.tick(); eq(calDay(b, '2026-12-09').limit, 4, 'grows from day 2 right after the change');
});
await t('calendar: payment and sales are mixed through the day', async () => {
  const b = await planBuild({ rampStart: 8, salesSharePct: 50 }, () => { const r = more(5); r['data:parties'].push(...[1, 2, 3].map(i => ({ id: 'S' + i, name: 'Shop ' + i, type: 'customer', phone: '98200000' + (10 + i), ob: 0, credit: 30 })));
    r['data:sales'].push(...[1, 2, 3].map(i => ({ id: 'ss' + i, partyId: 'S' + i, date: realDay(40), total: 100, items: [{ itemName: 'X', qty: 1 }] })));
    r['data:payments'].push(...[1, 2, 3].map(i => ({ id: 'sp' + i, partyId: 'S' + i, date: realDay(39), amount: 100 }))); return r; });
  const kinds = calDay(b).items.map(i => i.kind); eq(kinds.slice(0, 4), ['payment', 'sales', 'payment', 'sales'], kinds.join(','));
});
await t('calendar: skip → the next customer is brought up; the skipped one comes back after the usual gap', async () => {
  const b = await planBuild({}, () => more(5)); const k = keyOf(b, 'Alpha Traders');
  await act(b, 'skip', k); ok(!names(b).includes('Alpha Traders')); eq(names(b).length, 3);
  eq(item(b, 'Alpha Traders').status, 'skipped'); ok(item(b, 'Alpha Traders', '2026-12-12'), 'back after 4 days');
  await act(b, 'unskip', k); ok(names(b).includes('Alpha Traders'));
});
await t('calendar: skipped customer is never messaged', async () => {
  const b = await planBuild(); await act(b, 'skip', keyOf(b, 'Alpha Traders')); await act(b, 'approve');
  await b.agent.tick(); ok(b.transport.sent.every(m => m.phone !== '919811111111')); eq(b.transport.sent[0].phone, '919866666666');
});
await t('calendar: your edited message goes out exactly as written; empty / over-long edits refused', async () => {
  const b = await planBuild(); const k = keyOf(b, 'Alpha Traders'), before = item(b, 'Alpha Traders').text;
  await act(b, 'edit', k, '   '); await act(b, 'edit', k, 'x'.repeat(1200)); eq(item(b, 'Alpha Traders').text, before);
  await act(b, 'edit', k, 'Namaste, kal tak ho jayega? 🙏'); await act(b, 'approve');
  await b.agent.tick(); eq(b.transport.sent[0].text, 'Namaste, kal tak ho jayega? 🙏');
});
await t('calendar: paid in full before sending → taken off with the reason, next one brought up', async () => {
  let paid = false; const rf = () => { const r = more(5); if (paid) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 12000 }); return r; };
  const b = await planBuild({}, rf); await act(b, 'approve');
  paid = true; b.clock.t += 20 * 60000; const r = await b.agent.tick();
  const a = [...calDay(b).items, ...calDay(b).skipped].find(i => i.key === 'payment:A'); eq(a.status, 'dropped'); eq(a.reason, 'paid in full'); ok(b.transport.sent.every(m => m.phone !== '919811111111'));
  eq(r.action, 'sent'); eq(names(b).length + 1, 3, 'a replacement filled the slot');
});
await t('calendar: part payment before sending → message shows the new balance and says why', async () => {
  let part = false; const rf = () => { const r = more(0); if (part) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 4000 }); return r; };
  const b = await planBuild({}, rf); await act(b, 'approve');
  part = true; b.clock.t += 20 * 60000; await b.agent.tick(); b.clock.t += 6 * 60000; await b.agent.tick();
  const m = b.transport.sent.find(x => x.phone === '919811111111'); ok(m, 'Alpha was messaged'); ok(/8,000/.test(m.text) && !/12,000/.test(m.text), m.text);
});
await t('calendar: part payment on a message you edited → held for you, never sent stale', async () => {
  let part = false; const rf = () => { const r = more(3); if (part) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 4000 }); return r; };
  const b = await planBuild({}, rf); const k = keyOf(b, 'Alpha Traders');
  await act(b, 'edit', k, 'Alpha ji, 12000 ka hisaab 🙏'); await act(b, 'approve');
  part = true; b.clock.t += 20 * 60000; await b.agent.tick();
  eq(item(b, 'Alpha Traders').status, 'review'); ok(b.transport.sent.every(m => m.phone !== '919811111111'));
  await act(b, 'reset', k); ok(/8,000/.test(item(b, 'Alpha Traders').text)); eq(item(b, 'Alpha Traders').status, 'queued');
});
await t('calendar: a follow-up date set in the ERP moves them to that date', async () => {
  let fu = false; const rf = () => { const r = more(5); if (fu) r['data:followups'].push({ id: 'fu7', partyId: 'G', partyName: 'Eta Both', date: realDay(0), response: 'pays on 11th', followUpDate: '2026-12-11', type: 'payment', status: 'open' }); return r; };
  const b = await planBuild({}, rf); await act(b, 'approve'); fu = true;
  await b.agent.applyPlanActions([{ op: 'refresh', day: TODAY }]);
  eq(item(b, 'Eta Both').status, 'dropped'); eq(item(b, 'Eta Both').reason, 'moved to 11 Dec'); eq(item(b, 'Eta Both', '2026-12-11').origin, 'followup');
});
await t('calendar: "send WhatsApp on this date" follow-up goes on exactly that date, with your words, ignoring the gaps', async () => {
  const rf = () => { const r = rows(); r['data:followups'].push({ id: 'w1', partyId: 'B', partyName: 'Beta Stores', date: realDay(0), response: 'call', followUpDate: '2026-12-10', type: 'payment', status: 'open', wa: true, waText: 'Beta ji, aaj hisaab dekh lijiye 🙏' },
    { id: 'w2', partyId: 'F', partyName: 'Zeta Quiet', date: realDay(0), response: 'x', followUpDate: '2026-12-13', type: 'sales', status: 'open', wa: true }); return r; };
  const b = await planBuild({}, rf);
  const w = item(b, 'Beta Stores', '2026-12-10'); ok(w && w.origin === 'scheduled' && w.text === 'Beta ji, aaj hisaab dekh lijiye 🙏', JSON.stringify(w));
  eq(calDay(b, '2026-12-10').items[0].name, 'Beta Stores', 'scheduled first');
  const z = item(b, 'Zeta Quiet', '2026-12-14'); ok(z && z.origin === 'scheduled' && z.movedFrom === '2026-12-13', 'Sunday → Monday');
  b.clock.t = Date.parse('2026-12-10T05:00:00Z'); await b.agent.tick(); await act(b, 'approve', null, null, '2026-12-10');
  await b.agent.tick(); eq(b.transport.sent[0].text, 'Beta ji, aaj hisaab dekh lijiye 🙏'); ok(b.store.st.schedSent.w1);
  b.clock.t += 10 * 60000; await b.agent.tick(); eq(b.transport.sent.filter(m => /Beta ji/.test(m.text)).length, 1, 'sent once');
});
await t('calendar: a new sale pushes the sales check-in out', async () => {
  let sold = false; const rf = () => { const r = rows(); if (sold) r['data:sales'].push({ id: 's9', partyId: 'F', date: realDay(0), total: 500, items: [{ itemName: 'Gadget', qty: 1 }] }, { id: 's10', partyId: 'F', date: realDay(0), total: -0, type: 'x' }); if (sold) r['data:payments'].push({ id: 'pf', partyId: 'F', date: realDay(0), amount: 500 }); return r; };
  const b = await planBuild({}, rf); ok(names(b).includes('Zeta Quiet')); sold = true;
  await b.agent.applyPlanActions([{ op: 'refresh', day: TODAY }]);
  ok(!names(b).includes('Zeta Quiet')); ok(!b.agent.calendar.view.days.some(d => d.items.some(i => i.name === 'Zeta Quiet')), 'next check-in is 30 days away');
});
await t('calendar: a customer who replies "16 ko dunga" or "stop" leaves the calendar', async () => {
  const b = await planBuild({}, () => more(5)); await act(b, 'approve');
  await b.agent.handleInbound({ phone: '919811111111', text: '16 tareekh ko dunga', ts: b.clock.t });
  await b.agent.handleInbound({ phone: '919866666666', text: 'please stop', ts: b.clock.t });
  b.clock.t += 6 * 60000; await b.agent.tick();
  ok(!names(b).includes('Alpha Traders') && !names(b).includes('Eta Both')); ok(item(b, 'Alpha Traders', '2026-12-16'), 'Alpha on the promised day');
  ok(!b.agent.calendar.view.days.some(d => d.items.some(i => i.name === 'Eta Both')), 'opted out everywhere');
});
await t('calendar: someone joining an approved day is approved (setting on) or waits (setting off)', async () => {
  for (const auto of [1, 0]) {
    const b = await planBuild({ autoApproveNext: auto }, () => more(5)); await act(b, 'approve'); await act(b, 'skip', keyOf(b, 'Alpha Traders'));
    const joined = calDay(b).items.find(i => i.tag === 'new'); ok(joined, 'someone joined'); eq(joined.ok, !!auto);
  }
});
await t('calendar: a message whose wording changed after you approved it waits for your OK again (figures changing alone does not)', async () => {
  const b = await planBuild(); await act(b, 'approve'); const k = keyOf(b, 'Alpha Traders');
  ok(calDay(b).items.every(i => i.ok), 'approved'); eq(calDay(b).items.filter(i => i.tag === 'reworded').length, 0, 'unchanged wording stays approved');
  b.store.st.cal.days[TODAY].snap[k].textSig = 'something else entirely';          // as if the template had been different when you approved it
  b.agent.calendar.rebuild(); const it = calDay(b).items.find(i => i.key === k);
  eq([it.tag, it.ok, it.status], ['reworded', false, 'queued']); ok(/wording changed/i.test(it.note));
  ok(calDay(b).items.filter(i => i.key !== k).every(i => i.ok), 'the others are untouched');
  await act(b, 'approveItem', k); const again = calDay(b).items.find(i => i.key === k); eq([again.ok, again.tag || null], [true, null]);
});
await t('calendar: new joiners wait for your OK by default', async () => { const { DEFAULT_LIMITS } = await import('../../src/agentRules.mjs'); eq(DEFAULT_LIMITS.autoApproveNext, 0); });
await t('calendar: actions for past days and unknown actions are ignored', async () => {
  const b = await planBuild(); const k = keyOf(b, 'Alpha Traders');
  eq(await b.agent.applyPlanActions([{ op: 'skip', key: k, day: '2026-12-01' }, { op: 'explode', key: k, day: TODAY }]), 0);
});
await t('calendar: approval given in shadow mode does not carry over to live', async () => {
  const b = await planBuild({ mode: 'shadow' }); await act(b, 'approve'); ok(b.store.st.cal.days[TODAY].approvedAt);
  const live = createAgent({ cfg: cfgBase({ dayPlan: true, mode: 'live' }), loadRows: async () => rows(), loadErp, transport: createFakeTransport(), brain: b.brain, store: b.store, now: () => b.clock.t, rnd: () => 0.5 });
  ok(!b.store.st.cal.days[TODAY].approvedAt); eq((await live.tick()).action, 'idle');
});
await t('calendar: published without phone numbers; heartbeat summary', async () => {
  const b = await planBuild(); const p = b.agent.publicPlan();
  ok(!JSON.stringify(p).includes('9811111111')); eq(p.days.length, 14); eq(p.days[0].items.length, 3); eq(b.agent.snapshot().plan.queued, 3);
});
await t('calendar: built even while paused (nothing is sent)', async () => {
  const b = await planBuild(); b.store.st.paused = true; await act(b, 'approve');
  eq((await b.agent.tick()).reason, 'paused by owner'); eq(b.transport.sent.length, 0);
});
await t('list: cloud actions are fetched and removed', async () => {
  const calls = []; const fetchImpl = async (u, o) => { calls.push([o.method, u.replace(/^.*rest\/v1/, '')]); return { ok: true, text: async () => (o.method === 'GET' ? JSON.stringify([{ id: 4, op: 'skip', key: 'payment:A' }]) : '') }; };
  const c = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/nope', fetchImpl });
  eq((await c.takeActions()).length, 1); await c.deleteActions([4]); await c.publishPlan({ day: TODAY, items: [] });
  ok(calls.some(x => x[0] === 'DELETE' && /id=in\.\(4\)/.test(x[1]))); ok(calls.some(x => x[0] === 'POST' && /agent_plan\?on_conflict/.test(x[1])));
});

// ── test customers: no time rules, sent on demand, never in the real list ──
const withTest = (extra = {}) => () => { const r = more(5); r['data:parties'].push({ id: 'T', name: 'Pratik', type: 'customer', phone: '9826129997', ob: 0, credit: 30, test: true });
  r['data:sales'].push({ id: 'ts1', partyId: 'T', date: realDay(extra.saleDays ?? 45), total: 5000, items: [{ itemName: 'Kadai', qty: 2 }] });
  if (extra.paid) r['data:payments'].push({ id: 'tp1', partyId: 'T', date: realDay(0), amount: extra.paid }); return r; };
const SUN_23 = Date.parse('2026-12-13T17:30:00Z');
const tsend = b => b.agent.applyPlanActions([{ op: 'testSend', key: 'T', day: TODAY }]);
await t('test customer: never takes a place in the daily list', async () => {
  const b = await planBuild({}, withTest()); ok(!b.agent.calendar.view.days.some(d => d.items.some(i => i.partyId === 'T'))); eq(names(b).length, 3);
  const p = b.agent.publicPlan(); eq(p.tests.length, 1); eq(p.tests[0].kind, 'payment'); ok(/5,000/.test(p.tests[0].text), p.tests[0].text); eq(p.tests[0].phoneEnd, '9997');
});
await t('test customer: "Send now" works on a Sunday night, again and again, without using the daily limit', async () => {
  let paid = 0; const rf = () => withTest({ paid })(); const b = await planBuild({}, rf); b.clock.t = SUN_23;
  await tsend(b); await tsend(b); eq(b.transport.sent.length, 2); ok(b.transport.sent.every(m => m.phone === '919826129997'));
  ok(b.store.st.log.filter(e => e.dir === 'out').every(e => e.test)); eq(sentTodayCount(b.cfg, b.store.st, SUN_23), 0, 'real limit untouched');
  paid = 2000; await tsend(b); ok(/3,000/.test(b.transport.sent[2].text), 'the case you built is reflected: ' + b.transport.sent[2].text);
});
await t('test customer: when nothing is due, nothing is sent and the reason is recorded', async () => {
  const b = await planBuild({}, withTest({ paid: 5000, saleDays: 5 })); await tsend(b); eq(b.transport.sent.length, 0);
  ok(/Test: nothing sent — paid in full/.test(fs.readFileSync(path.join(b.store.dir, 'outbox.jsonl'), 'utf8'))); eq(b.agent.publicPlan().tests[0].reason, 'paid in full');
});
await t('test customer: replies are answered at any hour; "stop" opts out until you reset', async () => {
  const b = await planBuild({}, withTest()); b.clock.t = SUN_23; const toP = () => b.transport.sent.filter(m => m.phone === '919826129997');
  await b.agent.handleInbound({ phone: '919826129997', text: 'naya order dena hai', ts: SUN_23 }); eq(toP().length, 1, 'order rule replied at 11 pm Sunday');
  await b.agent.handleInbound({ phone: '919826129997', text: 'stop', ts: SUN_23 }); await tsend(b); eq(toP().length, 2, 'only the stop confirmation');
  await b.agent.applyPlanActions([{ op: 'testReset', key: 'T', day: TODAY }]); await tsend(b); eq(toP().length, 3); ok(/5,000/.test(toP()[2].text));
});
await t('test customer: a promise date takes them off until reset; pause still stops everything', async () => {
  const b = await planBuild({}, withTest());
  await b.agent.handleInbound({ phone: '919826129997', text: '20 tareekh ko dunga', ts: b.clock.t }); const n = b.transport.sent.length;
  await tsend(b); eq(b.transport.sent.length, n, 'promised → nothing'); ok(/customer promised/.test(b.agent.publicPlan().tests[0].reason));
  await b.agent.applyPlanActions([{ op: 'testReset', key: 'T', day: TODAY }]); b.agent.applyCommand('pause'); await tsend(b); eq(b.transport.sent.length, n, 'paused → nothing');
  b.agent.applyCommand('resume'); await tsend(b); eq(b.transport.sent.length, n + 1);
});
await t('list: DAY_PLAN=0 keeps the old send-straight-away behaviour', async () => {
  const b = await build({ cfg: cfgBase({ dayPlan: false }) }); eq((await b.agent.tick()).action, 'sent');
});


// ── staged payment pace, last conversation, your holds, QR / account / bills, wrong number ──
const NEW_PACE = { paymentGapDays: 15, payWeeklyFromDays: 60, payWeeklyGapDays: 7, payFrequentFromDays: 90, payFrequentGapDays: 2, afterPaymentDays: 15, chatQuietDays: 3, maxUnansweredPayment: 6, thankYou: 0, goodPayerSlow: 0, monthlyStatement: 0 };
const xRows = (over = {}) => () => ({
  'data:parties': [{ id: 'X', name: 'Xena Steel', type: 'customer', phone: over.phone || '9877777777', ob: 0, credit: 30 }, { id: 'Y', name: 'Xena Metal Korba', type: 'customer', phone: '9877700000', ob: 0, credit: 30 }],
  'data:sales': [{ id: 'x1', partyId: 'X', date: addDays(TODAY, -(over.age ?? 31)), total: 10000, items: [{ itemName: 'Kadhai', qty: 10 }] }, ...(over.sales || [])],
  'data:payments': over.payments || [], 'data:followups': [], 'data:txns': over.txns || [],
});
const xSt = (extra = {}) => ({ log: [], optouts: [], lastOut: {}, unanswered: {}, escalations: [], promises: {}, convos: {}, ...extra });
const xProject = async (rowsFn, st = xSt(), over = {}) => project({ erp: await loadErp(rowsFn()), cfg: cfgBase({ ...NEW_PACE, daysOn: [0, 1, 2, 3, 4, 5, 6], maxNewPerDay: 40, rampStart: 40, ...over }), st, nowTs: TUE_11, horizon: 75 });
const placements = (p, pid = 'X', kind = 'payment') => p.days.filter(d => d.items.some(i => i.partyId === pid && i.kind === kind)).map(d => d.day);
const ageAt = (d, age0 = 31) => age0 + Math.round((Date.parse(d) - Date.parse(TODAY)) / 864e5);

await t('payment pace: a small old leftover (₹245 from 152 days) doesn\'t set the pace — the 42-day bill does', async () => {
  const rows = xRows({ age: 152, sales: [{ id: 'x2', partyId: 'X', date: addDays(TODAY, -42), total: 34700, items: [{ itemName: 'Cooker', qty: 50 }] }], payments: [{ id: 'xp', partyId: 'X', date: addDays(TODAY, -100), amount: 9755 }] });
  const gaps = ps => ps.slice(0, 3).map(d => Math.round((Date.parse(d) - Date.parse(TODAY)) / 864e5));
  eq(gaps(placements(await xProject(rows, xSt(), { afterPaymentDays: 0 }))), [0, 15, 22], 'every 15 days, then weekly once the real bill is 60+ days old');
  eq(gaps(placements(await xProject(rows, xSt(), { afterPaymentDays: 0, smallLeftover: 0 }))), [0, 2, 4], 'set to 0: the old bill sets the pace, as before');
  eq(gaps(placements(await xProject(xRows({ age: 152, sales: [{ id: 'x2', partyId: 'X', date: addDays(TODAY, -42), total: 34700, items: [] }], payments: [{ id: 'xp', partyId: 'X', date: addDays(TODAY, -100), amount: 5000 }] }), xSt(), { afterPaymentDays: 0 }))), [0, 2, 4], '₹5,000 left from 152 days is not small');
});
await t('payment pace: due → every 15 days → weekly from 60 days → every 2 days from 90 days (ages from the invoice date)', async () => {
  const p = await xProject(xRows());
  eq(placements(p).slice(0, 12).map(d => ageAt(d)), [31, 46, 60, 67, 74, 81, 88, 90, 92, 94, 96, 98]);
  const it = d => p.days.find(x => x.day === d).items.find(i => i.partyId === 'X');
  const ds = placements(p); eq(it(ds[0]).cand.stage, 'due'); eq(it(ds[1]).cand.stage, 'early'); eq(it(ds[3]).cand.stage, 'weekly'); eq(it(ds[8]).cand.stage, 'frequent');
  eq(it(ds[1]).cand.round, 1); eq(it(ds[4]).cand.round, 4, 'each placement counts as one more message in the chase');
});
await t('payment pace: never sooner than 15 days after their last payment', async () => {
  const p = await xProject(xRows({ age: 40, payments: [{ id: 'py', partyId: 'X', date: addDays(TODAY, -5), amount: 2000 }] }));
  eq(placements(p)[0], addDays(TODAY, 10)); eq(p.days.find(d => d.day === addDays(TODAY, 10)).items[0].origin, 'afterPayment');
});
await t('payment pace: a reminder sent earlier sets the next one by the stage', async () => {
  const st = xSt({ lastOut: { '919877777777': { payment: Date.parse(addDays(TODAY, -3) + 'T06:00:00Z') } } });
  eq(placements(await xProject(xRows({ age: 100 }), st))[0], addDays(TODAY, 0), '100-day-old bill: every 2 days → overdue since yesterday, so today');
  eq(placements(await xProject(xRows({ age: 70 }), st))[0], addDays(TODAY, 4), '70 days: weekly');
  eq(placements(await xProject(xRows({ age: 40 }), st))[0], addDays(TODAY, 12), '40 days: 15 days');
});
await t('last conversation: a chat in the last 3 days holds the next message, and says why', async () => {
  const st = xSt({ log: [{ ts: Date.parse(addDays(TODAY, -1) + 'T08:00:00Z'), phone: '919877777777', dir: 'in', text: 'haan bhaiya' }] });
  const p = await xProject(xRows(), st); eq(placements(p)[0], addDays(TODAY, 2));
  ok(/Waiting 3 days after the chat on .* \(they messaged\)/.test(p.days.find(d => d.day === addDays(TODAY, 2)).items[0].holdNote));
  ok(p.held.some(h => h.partyId === 'X' && h.until === addDays(TODAY, 2)), 'listed as on hold until then');
  const st2 = xSt({ log: [{ ts: Date.parse(addDays(TODAY, -2) + 'T08:00:00Z'), phone: '919877777777', dir: 'out', manual: true, kind: 'manual', text: 'payment kab tak?' }] });
  const p2 = await xProject(xRows(), st2); eq(placements(p2)[0], addDays(TODAY, 1)); ok(/you messaged them/.test(p2.held.find(h => h.partyId === 'X').reason));
});
await t('last conversation: their message waiting for your answer holds everything (up to 7 days)', async () => {
  const esc = ts => xSt({ escalations: [{ ts, phone: '919877777777', partyId: 'X', name: 'Xena Steel', text: 'rate galat hai', done: false }] });
  let p = await xProject(xRows(), esc(TUE_11 - 2 * 864e5)); eq(placements(p).length, 0); ok(/waiting for your answer/.test(p.held.find(h => h.partyId === 'X').reason));
  p = await xProject(xRows(), esc(TUE_11 - 8 * 864e5)); ok(placements(p).length > 0, 'after 7 days it goes again');
});
await t('your holds: move 1 week / to a date, stop (with resume), and "just skip this day"', async () => {
  const b = await planBuild(NEW_PACE, xRows()); const key = keyOf(b, 'Xena Steel');
  await act(b, 'skip', key, '7'); ok(!names(b).includes('Xena Steel')); ok(calDay(b, addDays(TODAY, 7)).items.some(i => i.key === key && i.origin === 'moved'), 'moved 1 week');
  eq(item(b, 'Xena Steel', addDays(TODAY, 7)).note, 'You moved it to ' + item(b, 'Xena Steel', addDays(TODAY, 7)).note.slice(16));
  await act(b, 'skip', key, 'date:' + addDays(TODAY, 10), addDays(TODAY, 7)); ok(calDay(b, addDays(TODAY, 10)).items.some(i => i.key === key), 'then to a date');
  await act(b, 'skip', key, 'stop', addDays(TODAY, 10)); ok(!b.agent.calendar.view.days.some(d => d.items.some(i => i.key === key)), 'stopped');
  const pub = b.agent.publicPlan(); ok(pub.held.some(h => h.key === key && h.resume && /stopped by you/.test(h.reason)));
  await b.agent.applyPlanActions([{ op: 'resume', key }]); ok(names(b).includes('Xena Steel'), 'resumed');
  eq(await act(b, 'skip', key, 'date:2020-01-01'), 0, 'a past date is refused');
  await act(b, 'skip', key, ''); ok(item(b, 'Xena Steel').status === 'skipped', 'plain skip = this day only');
});
await t('unanswered reminders: held for a call after the limit, Resume sends again', async () => {
  const b = await planBuild(NEW_PACE, xRows()); b.store.st.unanswered['919877777777'] = 6; b.agent.calendar.rebuild();
  ok(!names(b).includes('Xena Steel')); const h = b.agent.publicPlan().held.find(x => x.partyId === 'X'); ok(h && h.resume && /better to call/.test(h.reason));
  await b.agent.applyPlanActions([{ op: 'resume', key: 'payment:X' }]); ok(names(b).includes('Xena Steel')); eq(b.store.st.unanswered['919877777777'], 0);
});
const withPayInfo = async (b, info = { account: 'A/c 1234567890 · IFSC SBIN0001234 · Upkaran', qrUrl: 'https://img.example/qr.png' }) => { b.agent.applySettings({ ...sanitizeSettings({}), payInfo: info }, false); };
const fetchStub = async fn => { const f = globalThis.fetch; globalThis.fetch = async () => okImg(); try { return await fn(); } finally { globalThis.fetch = f; } };
await t('replies: QR code, account details, "kisme karna hai" sends both, and a promise + QR together', async () => {
  const b = await planBuild(NEW_PACE, xRows()); await withPayInfo(b); const ph = '919877777777', to = () => b.transport.sent.filter(m => m.phone === ph);
  await fetchStub(() => b.agent.handleInbound({ phone: ph, text: 'QR bhejo', ts: TUE_11 })); eq(to().length, 1); ok(to()[0].image && /QR code/.test(to()[0].text), 'QR image with caption');
  await b.agent.handleInbound({ phone: ph, text: 'account number bhejiye', ts: TUE_11 }); ok(/1234567890/.test(to().at(-1).text) && !to().at(-1).image);
  await fetchStub(() => b.agent.handleInbound({ phone: ph, text: 'kisme karna hai?', ts: TUE_11 })); const last2 = to().slice(-2); ok(last2[0].image && /1234567890/.test(last2[1].text), 'both');
  await fetchStub(() => b.agent.handleInbound({ phone: ph, text: 'friday ko kar dunga, QR bhej do', ts: TUE_11 })); ok(to().at(-2).text.includes('intezaar') || to().at(-1).image, 'promise reply + QR'); ok(b.store.st.promises.X, 'promise noted');
  ok(!b.store.st.escalations.length, 'nothing for you to do');
});
await t('replies: QR / account asked for but not saved → you are told, customer gets a polite line', async () => {
  const b = await planBuild(NEW_PACE, xRows()); const ph = '919877777777';
  await b.agent.handleInbound({ phone: ph, text: 'scanner bhejo', ts: TUE_11 });
  ok(/no QR code is saved/.test(b.store.st.escalations.at(-1).note)); eq(b.transport.sent.filter(m => m.phone === ph).length, 0, 'no holding line');
});
await t('replies: "bill bhejiye" sends a PDF of the unpaid bills', async () => {
  const b = await planBuild(NEW_PACE, xRows({ sales: [{ id: 'x2', partyId: 'X', date: addDays(TODAY, -10), total: 2500, items: [{ itemName: 'Tawa', qty: 5 }] }] }));
  await b.agent.handleInbound({ phone: '919877777777', text: 'bill bhejiye', ts: TUE_11 });
  const m = b.transport.sent.at(-1); ok(m.document && m.fileName === 'Upkaran pending bills - Xena Steel.pdf', m.fileName); eq(m.document.subarray(0, 4).toString(), '%PDF');
  ok(/₹12,500/.test(m.text), m.text); ok(/PDF: 2 unpaid bills/.test(b.store.st.log.at(-1).text));
});
await t('replies: "ye mera nahi hai" → reminders stop, you are asked to fix the number (similar names listed); fixing it or Resume clears it', async () => {
  let phone = '9877777777'; const rf = () => xRows({ phone })(); const b = await planBuild(NEW_PACE, rf);
  await b.agent.handleInbound({ phone: '919877777777', text: 'ye mera nahi hai bhai', ts: TUE_11 });
  const e = b.store.st.escalations.at(-1); ok(/phone number of "Xena Steel"/.test(e.note) && /Xena Metal Korba \(9877700000\)/.test(e.note), e.note);
  ok(/list check kar rahe/.test(b.transport.sent.filter(m => m.phone === '919877777777').at(-1)?.text), 'polite reply to the customer'); b.agent.calendar.rebuild(); ok(!names(b).includes('Xena Steel'), 'off the calendar');
  ok(b.agent.publicPlan().held.some(h => h.key === "wrong:X" && /fix the phone number/.test(h.reason)), "held: " + JSON.stringify(b.agent.publicPlan().held));
  phone = "9811199999"; await b.agent.refresh(true); b.agent.calendar.rebuild(); ok(!b.agent.publicPlan().held.some(h => h.key === "wrong:X"), "a new number clears it: " + JSON.stringify(b.agent.publicPlan().held));
  phone = '9877777777'; await b.agent.refresh(true); b.agent.calendar.rebuild(); ok(b.agent.publicPlan().held.some(h => h.key === 'wrong:X'), 'old number back → held again');
  await b.agent.applyPlanActions([{ op: 'resume', key: 'wrong:X' }]); ok(!b.agent.publicPlan().held.some(h => h.key === 'wrong:X'), 'resume clears');
});
await t('your own messages (phone / ERP button) count as the last conversation and answer their question', async () => {
  const b = await planBuild(NEW_PACE, xRows()); const ph = '919877777777';
  await b.agent.handleInbound({ phone: ph, text: 'rate galat lagaya hai', ts: TUE_11 - 3600e3 }); ok(b.store.st.escalations.some(e => !e.done)); b.agent.calendar.rebuild(); ok(!names(b).includes('Xena Steel'), 'held while waiting');
  const n = b.transport.sent.length;
  await b.agent.handleInbound({ phone: ph, text: 'bhaiya check kar liya, sahi hai', ts: TUE_11, fromMe: true }); eq(b.transport.sent.length, n, 'nothing sent back');
  ok(b.store.st.escalations.every(e => e.done), 'your answer closes it'); ok(b.store.st.log.at(-1).manual);
  b.agent.calendar.rebuild(); ok(!names(b).includes('Xena Steel')); ok(b.agent.calendar.view.days.find(d => d.items.some(i => i.partyId === 'X')).day === addDays(TODAY, 3), 'next reminder 3 days after your chat');
  await b.agent.handleInbound({ phone: '919000000001', text: 'note to self', ts: TUE_11, fromMe: true }); ok(b.store.st.log.at(-1).phone !== '919000000001', '"message yourself" ignored');
  await b.agent.applyPlanActions([{ op: 'handled', key: ph }]);
});
await t('a photo from a customer goes to you (maybe a payment screenshot) with a polite acknowledgement', async () => {
  const b = await planBuild(NEW_PACE, xRows()); await b.agent.handleInbound({ phone: '919877777777', text: '', media: 'photo', ts: TUE_11 });
  ok(/payment screenshot/.test(b.store.st.escalations.at(-1).note)); eq(b.transport.sent.filter(m => m.phone === '919877777777').length, 0, 'no holding line');
});
await t('messages that arrived while the agent was off (late) are not lost: a screenshot reaches you, text is never auto-answered, repeats are ignored', async () => {
  const b = await planBuild(NEW_PACE, xRows()), ph = '919877777777', n0 = b.transport.sent.filter(m => m.phone === ph).length;
  await b.agent.handleInbound({ phone: ph, text: '', media: 'photo', ts: TUE_11 - 3600000, id: 'L1', late: true });
  ok(/payment screenshot/.test(b.store.st.escalations.at(-1).note), 'late screenshot goes to you');
  const n1 = b.store.st.escalations.length;
  await b.agent.handleInbound({ phone: ph, text: '', media: 'photo', ts: TUE_11 - 3600000, id: 'L1', late: true }); eq(b.store.st.escalations.length, n1, 'the same message twice');
  await b.agent.handleInbound({ phone: ph, text: 'kal bhej do 10 piece', ts: TUE_11 - 7200000, id: 'L2', late: true });
  ok(/Wrote while the agent was off/.test(b.store.st.escalations.at(-1).note), 'late text goes to you'); eq(b.transport.sent.filter(m => m.phone === ph).length, n0, 'nothing sent to the customer');
});
await t('"Mark handled" in the app releases a held customer', async () => {
  const b = await planBuild(NEW_PACE, xRows()); await b.agent.handleInbound({ phone: '919877777777', text: 'discount chahiye', ts: TUE_11 - 4 * 864e5 }); b.agent.calendar.rebuild(); ok(!names(b).includes('Xena Steel'));
  await b.agent.applyPlanActions([{ op: 'handled', key: '919877777777' }]); ok(b.agent.calendar.view.days.some(d => d.items.some(i => i.partyId === 'X')));
});
await t('message variety: first = your ERP template, later ones rotate by stage and never repeat back to back', async () => {
  const b = await planBuild(NEW_PACE, xRows()); const base = { kind: 'payment', name: 'Xena Steel', balance: 10000, overdueAmount: 10000, bills: [{ date: addDays(TODAY, -95), remaining: 10000, daysSince: 95 }] };
  const first = b.brain.templateOutreach({ ...base, round: 0 }); ok(/outstanding balance/.test(first), 'ERP template');
  const texts = [1, 2, 3, 4, 5].map(r => b.brain.templateOutreach({ ...base, round: r, frRound: r - 1, stage: 'frequent' }));   // the 90+ day series: each message a step further
  for (let i = 1; i < texts.length; i++) ok(texts[i] !== texts[i - 1], 'differs from the previous one');
  ok(texts.every(x => !/Pratik, Upkaran/.test(x)), 'no sign-off for existing customers'); ok(texts.every(x => !HARSH.test(x) && /₹10,000/.test(x)), texts.join('\n---\n'));
  ok(/\*Pending Bills\*\n• /.test(texts[1]) && !/Pending Bills/.test(texts[0]), 'the bill list goes with every other one');
  const again = b.brain.templateOutreach({ ...base, round: 1, stage: 'frequent', recent: [texts[0]] }); ok(again !== texts[0], 'what was sent last time is not sent again');
  for (const x of [...texts, ...[1, 2].map(r => b.brain.templateOutreach({ ...base, round: r, stage: 'weekly' }))]) ok(checkDraft(x, base).ok, 'passes the safety check: ' + x);
  await withPayInfo(b); ok(/QR/.test(b.brain.templateOutreach({ ...base, round: 2, stage: 'early' })), 'hint about QR once payment details are saved');
});
await t('policy: calendar reminders may follow the faster pace (2 days), other sends keep the normal gap', async () => {
  const c = cfgBase(NEW_PACE), st = { ...baseSt(), lastOut: { '919811111111': { payment: TUE_11 - 2 * 864e5 } } };
  ok(canSendOutreach({ cand: { ...cand, planned: true }, now: TUE_11, cfg: c, st }).ok); ok(!canSendOutreach({ cand, now: TUE_11, cfg: c, st }).ok);
});

// ── thank-you, "paid" check, promise day, call list, good payers, monthly statement, alert number ──
const ph9 = '919877777777', toX = b => b.transport.sent.filter(m => m.phone === ph9);
await t('thank-you: a payment recorded in the ERP is thanked once, 20 minutes later, with the new balance', async () => {
  let payments = [{ id: 'old', partyId: 'X', date: addDays(TODAY, -1), amount: 1000 }];
  const b = await planBuild({ ...NEW_PACE, thankYou: 1 }, () => xRows({ payments })());
  await b.agent.tick(); eq(toX(b).filter(m => /payment mil gaya/.test(m.text)).length, 0, 'payments already there when the agent starts are not thanked');
  payments = [...payments, { id: 'p1', partyId: 'X', date: TODAY, amount: 4000 }]; await b.agent.refresh(true);
  await b.agent.tick(); eq(toX(b).filter(m => /payment mil gaya/.test(m.text)).length, 0, 'not straight away');
  b.clock.t += 21 * 60000; await b.agent.tick(); const th = toX(b).filter(m => /payment mil gaya/.test(m.text));
  eq(th.length, 1); ok(/\*₹4,000\* ka payment mil gaya/.test(th[0].text) && /Ab baaki: \*₹5,000\*/.test(th[0].text), th[0].text);
  payments = [...payments, { id: 'p2', partyId: 'X', date: TODAY, amount: 5000 }]; await b.agent.refresh(true); b.clock.t += 21 * 60000; await b.agent.tick();
  eq(toX(b).filter(m => /payment mil gaya/.test(m.text)).length, 1, 'at most one thank-you a day');
  eq(b.store.st.log.filter(e => e.kind === 'thanks').length, 1); eq(sentTodayCount(b.cfg, b.store.st, b.clock.t), 0, 'does not use up the daily limit');
});
await t('dispatch: a sale entered in the ERP → dispatch message 15 min later; "maal mil gaya?" 2 days later; "mil gaya" is noted quietly', async () => {
  let sales = []; const b = await planBuild({ ...NEW_PACE, dispatchMsg: 1, receivedCheckDays: 2, thankYou: 0 }, () => xRows({ sales })());
  await b.agent.tick(); eq(toX(b).filter(m => /dispatch ho gaya/.test(m.text)).length, 0, 'sales already there are not messaged');
  sales = [{ id: 's1', partyId: 'X', date: TODAY, total: 6800, transport: 'Shree Transport', bilty: 'LR-55', items: [{ itemId: 'i1', itemName: '3B TNT Plating Top', customerName: 'TNT 3 Burner Plating', qty: 4, rate: 1700 }, { itemName: 'Freight', qty: 1, rate: 200 }] }];
  await b.agent.refresh(true); await b.agent.tick(); eq(toX(b).filter(m => /dispatch ho gaya/.test(m.text)).length, 0, 'not straight away');
  b.clock.t += 16 * 60000; await b.agent.tick(); const d = toX(b).filter(m => /dispatch ho gaya/.test(m.text));
  eq(d.length, 1); ok(/• TNT 3 Burner Plating × 4/.test(d[0].text) && !/Freight/.test(d[0].text) && /Transport: Shree Transport · LR: LR-55/.test(d[0].text) && /Bill: \*₹6,800\*/.test(d[0].text), d[0].text);
  eq(sentTodayCount(b.cfg, b.store.st, b.clock.t), 0, 'does not use up the daily limit');
  b.clock.t += 2 * 864e5; await b.agent.tick(); const r = toX(b).filter(m => /maal mil gaya\?/.test(m.text)); eq(r.length, 1); ok(/TNT 3 Burner Plating × 4/.test(r[0].text), r[0].text);
  const res = await b.agent.handleInbound({ phone: '919877777777', text: 'haan mil gaya bhaiya', ts: b.clock.t + 60000 }); eq(res.action, 'received');
  eq(b.transport.sent.filter(m => m.phone === b.cfg.ownerPhone && /mil gaya/.test(m.text)).length, 0, 'you are not bothered');
  const bad = await b.agent.handleInbound({ phone: '919877777777', text: '2 piece toota hua aaya hai', ts: b.clock.t + 120000 }); ok(bad.escalated && !bad.sales && b.store.st.escalations.at(-1).kind !== 'order', 'a damaged delivery goes to you as a complaint, not an order: ' + JSON.stringify(bad));
  for (const t of ['2 piece kam aaya', 'maal nahi mila']) { const x = await b.agent.handleInbound({ phone: '919877777777', text: t, ts: b.clock.t + 300000 + t.length }); ok(x.escalated && !x.sales, t); }
});
await t('dispatch: marked delivered in the ERP → no "mil gaya?"; switched off → no dispatch message', async () => {
  let sales = []; const b = await planBuild({ ...NEW_PACE, dispatchMsg: 1, receivedCheckDays: 2, thankYou: 0 }, () => xRows({ sales })());
  await b.agent.tick(); sales = [{ id: 's1', partyId: 'X', date: TODAY, total: 500, items: [{ itemName: 'Tawa', qty: 5 }] }];
  await b.agent.refresh(true); b.clock.t += 16 * 60000; await b.agent.tick(); eq(toX(b).filter(m => /dispatch ho gaya/.test(m.text)).length, 1);
  sales = [{ ...sales[0], delivered: true }]; await b.agent.refresh(true); b.clock.t += 2 * 864e5; await b.agent.tick(); eq(toX(b).filter(m => /mil gaya\?/.test(m.text)).length, 0);
  let s2 = []; const c = await planBuild({ ...NEW_PACE, dispatchMsg: 0, thankYou: 0 }, () => xRows({ sales: s2 })());
  await c.agent.tick(); s2 = [{ id: 's9', partyId: 'X', date: TODAY, total: 500, items: [{ itemName: 'Tawa', qty: 5 }] }]; await c.agent.refresh(true); c.clock.t += 16 * 60000; await c.agent.tick();
  eq(toX(c).filter(m => /dispatch ho gaya/.test(m.text)).length, 0);
});
await t('bill + bilty photos: reminded at the end of the day when fewer than 2 were sent to the customer', async () => {
  let sales = []; const b = await planBuild({ ...NEW_PACE, dispatchMsg: 0, thankYou: 0 }, () => xRows({ sales })());
  await b.agent.tick(); sales = [{ id: 's1', partyId: 'X', date: TODAY, total: 6800, items: [{ itemName: 'Tawa', qty: 5 }] }]; await b.agent.refresh(true);
  await b.agent.handleInbound({ phone: '919877777777', text: '', media: 'photo', fromMe: true, id: 'm1', ts: b.clock.t + 60000 });
  await b.agent.handleInbound({ phone: '919877777777', text: '', media: 'photo', fromMe: true, id: 'm1', ts: b.clock.t + 60000 });   // the same photo reported twice
  b.clock.t = Date.parse(TODAY + 'T11:35:00Z'); await b.agent.tick();      // 5:05 pm IST
  const a = b.transport.sent.filter(m => m.phone === b.cfg.ownerPhone && /Bill \+ bilty photos/.test(m.text)); eq(a.length, 1); ok(/Xena Steel — sale of .*1 of 2 photos sent/.test(a[0].text), a[0].text);
  await b.agent.handleInbound({ phone: '919877777777', text: '', media: 'photo', fromMe: true, id: 'm2', ts: b.clock.t + 60000 });
  b.clock.t += 864e5; await b.agent.tick(); eq(b.transport.sent.filter(m => /Bill \+ bilty photos/.test(m.text)).length, 1, 'both sent → no more reminders');
});
await t('thank-you: a payment deleted before the 20 minutes are up is not thanked; switched off in Settings = none', async () => {
  let payments = []; const b = await planBuild({ ...NEW_PACE, thankYou: 1 }, () => xRows({ payments })());
  payments = [{ id: 'p1', partyId: 'X', date: TODAY, amount: 4000 }]; await b.agent.refresh(true); payments = []; await b.agent.refresh(true);
  b.clock.t += 21 * 60000; await b.agent.tick(); eq(toX(b).filter(m => /payment mil gaya/.test(m.text)).length, 0);
  const b2 = await planBuild({ ...NEW_PACE, thankYou: 0 }, () => xRows({ payments })()); payments = [{ id: 'p9', partyId: 'X', date: TODAY, amount: 4000 }]; await b2.agent.refresh(true);
  b2.clock.t += 21 * 60000; await b2.agent.tick(); eq(toX(b2).filter(m => /payment mil gaya/.test(m.text)).length, 0);
});
await t('"paid" / screenshot: a payment already recorded is confirmed to the customer, nothing for you', async () => {
  const b = await planBuild(NEW_PACE, xRows({ payments: [{ id: 'p1', partyId: 'X', date: addDays(TODAY, -1), amount: 3000 }] }));
  await b.agent.handleInbound({ phone: ph9, text: 'payment kar diya hai', ts: TUE_11 });
  ok(/\*₹3,000\* ka payment mil gaya hai/.test(toX(b).at(-1).text) && /Ab baaki: \*₹7,000\*/.test(toX(b).at(-1).text), toX(b).at(-1).text); eq(b.store.st.escalations.length, 0);
  const b2 = await planBuild(NEW_PACE, xRows({ payments: [{ id: 'p1', partyId: 'X', date: addDays(TODAY, -1), amount: 3000 }] }));
  await b2.agent.handleInbound({ phone: ph9, text: '', media: 'photo', ts: TUE_11 }); ok(/mil gaya/.test(toX(b2).at(-1).text)); eq(b2.store.st.escalations.length, 0, 'screenshot of a recorded payment');
});
await t('"paid" with nothing recorded: goes to you with the unlinked bank credits (name matches first)', async () => {
  const txns = [{ id: 't1', date: TODAY, type: 'receipt', amount: 2500, importDesc: 'UPI/RAMESH KUMAR/ok' }, { id: 't2', date: addDays(TODAY, -1), type: 'receipt', amount: 3000, importDesc: 'NEFT XENA STEEL RAIPUR' },
    { id: 't3', date: TODAY, type: 'receipt', amount: 900, importDesc: 'UPI/linked', partyId: 'Y' }, { id: 't4', date: addDays(TODAY, -20), type: 'receipt', amount: 800, importDesc: 'old' }];
  const b = await planBuild(NEW_PACE, xRows({ txns })); await b.agent.handleInbound({ phone: ph9, text: 'bhej diya', ts: TUE_11 });
  const e = b.store.st.escalations.at(-1); ok(e && /Bank credits not linked/.test(e.note), e && e.note);
  const lines = e.note.split('\n').filter(l => l.startsWith('•')); eq(lines.length, 2); ok(/₹3,000 .*XENA STEEL.*name matches/.test(lines[0]), lines[0]); ok(!toX(b).some(m => /check karke/.test(m.text)));
  const b2 = await planBuild(NEW_PACE, xRows()); await b2.agent.handleInbound({ phone: ph9, text: 'paid', ts: TUE_11 }); ok(/no unlinked bank credit/.test(b2.store.st.escalations.at(-1).note));
  const b3 = await planBuild(NEW_PACE, xRows({ txns })); await b3.agent.handleInbound({ phone: ph9, text: '', media: 'photo', ts: TUE_11 }); ok(/XENA STEEL/.test(b3.transport.sent.filter(m => m.phone === b3.cfg.ownerPhone).at(-1).text), 'photo alert lists them too');
});
await t('promise day: a gentle "you had said today" message on the promised date', async () => {
  const b = await planBuild(NEW_PACE, xRows()); await b.agent.handleInbound({ phone: ph9, text: 'friday ko kar dunga', ts: TUE_11 });
  const fri = addDays(TODAY, 3); b.agent.calendar.rebuild(); const it = item(b, 'Xena Steel', fri);
  ok(it && it.origin === 'promise', JSON.stringify(b.agent.calendar.view.days.map(d => [d.day, d.items.map(i => i.name)]))); ok(/11 Dec ko payment ki baat kahi thi/.test(it.text), it.text); ok(/₹10,000/.test(it.text));
  eq(it.originLabel.startsWith('The day the customer promised to pay'), true);
});
await t('promises: kept or broken is recorded the day after; broken ones go on the call list', async () => {
  let payments = []; const b = await planBuild(NEW_PACE, () => xRows({ payments })());
  b.store.st.promises.X = addDays(TODAY, -2); b.store.st.promiseAt.X = TUE_11 - 6 * 864e5; await b.agent.refresh(true);
  eq(b.store.st.promises.X, undefined); eq(b.store.st.promiseLog.at(-1).kept, false);
  const cl = b.agent.publicPlan().callList; eq(cl.length, 1); eq(cl[0].name, 'Xena Steel'); ok(/Broke a payment promise/.test(cl[0].reasons[0])); eq(cl[0].balance, 10000); ok(cl[0].oldestDays > 20, 'oldest bill age');
  b.agent.calendar.rebuild(); ok(/broke 1 promise/.test(item(b, 'Xena Steel').originLabel), item(b, 'Xena Steel').originLabel);
  b.store.st.promises.Y = addDays(TODAY, -2); b.store.st.promiseAt.Y = TUE_11 - 6 * 864e5; payments = [{ id: 'q', partyId: 'Y', date: addDays(TODAY, -3), amount: 10 }];
  await b.agent.refresh(true); eq(b.store.st.promiseLog.at(-1).kept, true, 'any payment after the promise counts');
  b.store.st.promises.X = TODAY; await b.agent.refresh(true); eq(b.store.st.promises.X, TODAY, 'not judged on the day itself');
});
await t('call list: no reply to several reminders, with balance and city', async () => {
  const b = await planBuild(NEW_PACE, xRows()); b.store.st.unanswered[ph9] = 6;
  const cl = b.agent.publicPlan().callList; eq(cl.length, 1); eq(cl[0].reasons, ['No reply to 6 reminders']);
  b.store.st.unanswered[ph9] = 2; eq(b.agent.publicPlan().callList.length, 0);
});
const goodRows = (late = 5) => xRows({ sales: [-200, -150, -100].map((d, i) => ({ id: 'g' + i, partyId: 'X', date: addDays(TODAY, d), total: 1000, items: [{ itemName: 'Tawa', qty: 1 }] })),
  payments: [-200, -150, -100].map((d, i) => ({ id: 'gp' + i, partyId: 'X', date: addDays(TODAY, d + 30 + late), amount: 1000 })) });
await t('good payers (bills usually cleared within credit + 10 days): first reminder a week later, gaps 1.5×', async () => {
  const good = await xProject(goodRows(5), xSt(), { goodPayerSlow: 1, afterPaymentDays: 0 });
  eq(placements(good).slice(0, 3), [addDays(TODAY, 7), addDays(TODAY, 29), addDays(TODAY, 40)], 'a week later; then the weekly stage from 60 days (before the 23-day gap); then 11 days (7 × 1.5)');
  const it = good.days.find(d => d.day === addDays(TODAY, 7)).items.find(i => i.partyId === 'X'); ok(it.cand.goodPayer);
  eq(placements(await xProject(goodRows(5), xSt(), { goodPayerSlow: 0, afterPaymentDays: 0 }))[0], TODAY, 'setting off → normal pace');
  eq(placements(await xProject(goodRows(40), xSt(), { goodPayerSlow: 1, afterPaymentDays: 0 }))[0], TODAY, 'pays 70 days after the bill → normal pace');
  const b = await planBuild({ ...NEW_PACE, goodPayerSlow: 1, afterPaymentDays: 0 }, goodRows(5)); ok(/good payer: gentler pace/.test(item(b, 'Xena Steel', addDays(TODAY, 7)).originLabel));
});
const stRows = () => { const r = xRows()(); r['data:parties'].push({ id: 'Z', name: 'Zara Traders', type: 'customer', phone: '9877711111', ob: 0, credit: 30 }); r['data:sales'].push({ id: 'z1', partyId: 'Z', date: addDays(TODAY, -5), total: 4000, items: [{ itemName: 'Patila', qty: 4 }] }); return r; };
await t('monthly statement: on the 1st everyone with a balance gets one (also not-yet-due), and it counts as the reminder', async () => {
  const p = await xProject(stRows, xSt({ statementSince: TODAY }), { monthlyStatement: 1 });
  const jan1 = p.days.find(d => d.day === '2027-01-01'); const keys = jan1.items.map(i => i.key);
  ok(keys.includes('statement:X:2027-01') && keys.includes('statement:Z:2027-01'), keys.join()); eq(jan1.items.filter(i => i.partyId === 'X').length, 1, 'replaces the ordinary reminder');
  ok(!p.days.some(d => d.items.some(i => /statement:.*:2026-12/.test(i.key))), 'not for the month the agent learned it (started on the 8th)');
  eq(p.days.filter(d => d.items.some(i => i.key === 'statement:X:2027-01')).length, 1, 'once a month');
  eq(placements(p).filter(d => d >= '2027-01-01' && d < '2027-01-15'), ['2027-01-01', '2027-01-08'], 'next reminder after the usual gap');
  ok(placements(p, 'Z').filter(d => d > '2027-01-01')[0] >= '2027-01-08', 'a customer not yet due: first reminder a week after the statement');
  const b = await planBuild(NEW_PACE, stRows); const c = jan1.items.find(i => i.key === 'statement:Z:2027-01').cand; const txt = b.brain.templateOutreach(c);
  ok(/January ki shuruaat/.test(txt) && /Kul baaki: \*₹4,000\*/.test(txt) && /\*bill\* likh/.test(txt), txt); ok(checkDraft(txt, c).ok, 'passes the safety check');
  const off = await xProject(stRows, xSt({ statementSince: TODAY }), { monthlyStatement: 0 }); ok(!off.days.some(d => d.items.some(i => i.origin === 'monthly')), 'switched off');
});
await t('alerts go to the number saved in Settings; commands work from it; it can still be a customer', async () => {
  const b = await planBuild(NEW_PACE, xRows()); b.agent.applySettings({ ...sanitizeSettings({}), alertPhone: '98261 29997' }, false); eq(b.cfg.alertPhone, '919826129997');
  await b.agent.handleInbound({ phone: ph9, text: 'rate galat hai', ts: TUE_11 }); ok(b.transport.sent.some(m => m.phone === '919826129997' && /Xena Steel/.test(m.text)), 'alert to your number');
  await b.agent.handleInbound({ phone: '919826129997', text: 'status', ts: TUE_11 }); ok(/^Agent LIVE/.test(b.transport.sent.at(-1).text));
  eq(sanitizeSettings({ alertPhone: '12345' }).alertPhone, ''); eq(sanitizeSettings({}).alertPhone, '');
});

// ── sales follow-ups ──
const SP = { ...NEW_PACE, introGapDays: 30, leadReplies: 1, maxNewPerDay: 40, rampStart: 40, daysOn: [0, 1, 2, 3, 4, 5, 6], salesEvery: 2, salesGapDays: 15, salesCycleDays: 30, lighterGapDays: 15, cycleNudge: 1, maxCards: 4, maxRepliesPerCustomerPerDay: 20 };
const card = (id, cat, name, sale, extra = {}) => ({ id, cat, customer: name, internal: name, sale, purch: sale * 0.8, stock: 10, active: true, peti: 2, waOn: true, photos: ['https://img.example/' + id + '.jpg'], waDesc: name + ' — achha model', lastPurchDate: addDays(TODAY, -5), ...extra });
const sl = (id, pid, ago, itemId, name, rate, qty = 2) => ({ id, partyId: pid, date: addDays(TODAY, -ago), total: rate * qty, items: [{ itemId, itemName: name, customerName: name, qty, rate, amount: rate * qty }] });
const pay = (id, pid, ago, amount) => ({ id, partyId: pid, date: addDays(TODAY, -ago), amount });
const sRows = (over = {}) => () => ({
  'data:parties': [
    { id: 'R', name: 'Regular Ramesh', type: 'customer', phone: '9811100001', ob: 0, credit: 30, city: 'Raipur' }, { id: 'K', name: 'Lighter Kamal', type: 'customer', phone: '9811100002', ob: 0, credit: 30 },
    { id: 'N', name: 'New Naresh', type: 'customer', phone: '9811100003', ob: 0, credit: 30 }, { id: 'O', name: 'Old Om', type: 'customer', phone: '9811100004', ob: 0, credit: 30 },
    { id: 'D', name: 'Due Dinesh', type: 'customer', phone: '9811100005', ob: 0, credit: 30 }, { id: 'W', name: 'Winback Wasim', type: 'customer', phone: '9811100006', ob: 0, credit: 30 }],
  'data:items': [card('G1', 'Gas Stove', 'Butterfly 2B Glass Top', 2500), card('G2', 'Gas Stove', 'Prestige 3B Steel', 3200, over.g2 || {}), card('G3', 'Gas Stove', 'Sunflame 4B Brass', 4100, { waOn: false, photos: [] }),
    card('C1', 'Pressure Cooker', 'Hawkins 5L Cooker', 1500), card('S1', 'Spares', 'Brass Burner Big', 120), card('L1', 'Lighter', 'Lighter', 2600, { waOn: false, photos: [] })],
  'data:sales': [sl('r1', 'R', 80, 'G1', 'Butterfly 2B Glass Top', 2400), sl('r2', 'R', 50, 'G1', 'Butterfly 2B Glass Top', 2400), sl('r3', 'R', 20, 'G1', 'Butterfly 2B Glass Top', 2400),
    sl('k1', 'K', 16, 'L1', 'Lighter', 2600), sl('o1', 'O', 40, 'C1', 'Hawkins 5L Cooker', 1500), sl('d1', 'D', 60, 'C1', 'Hawkins 5L Cooker', 1500), sl('w1', 'W', 120, 'C1', 'Hawkins 5L Cooker', 1500), ...(over.sales || [])],
  'data:payments': [pay('pr', 'R', 2, 14400), pay('pk', 'K', 10, 5200), pay('po', 'O', 30, 3000), pay('pw', 'W', 100, 3000)], 'data:followups': [], 'data:txns': [],
});
const sBuild = (over = {}, rf = sRows()) => planBuild({ ...SP, ...over }, rf);
const salesItems = (b, pid) => b.agent.calendar.view.days.flatMap(d => d.items.filter(i => i.partyId === pid && i.kind === 'sales').map(i => ({ ...i, day: d.day })));
const toP = (b, ph) => b.transport.sent.filter(m => m.phone === ph);

await t('sales kit: words → category (longest wins), menu words, product match, order', () => {
  const cats = DEFAULT_SALES_CATEGORIES, items = sRows()()['data:items'];
  eq(matchCategory('lakdi chulha chahiye', cats).cat, 'Lakdi Chulha'); eq(matchCategory('chulha dikhao', cats).cat, 'Gas Stove'); eq(matchCategory('gas lighter', cats).cat, 'Lighter'); eq(matchCategory('kaise ho', cats), null);
  eq(understandSales('more', { categories: cats, items, lastCat: 'Gas Stove' }).kind, 'more'); eq(understandSales('2', { categories: cats, items, menuOpen: true }).kind, 'categories'); eq(understandSales('2', { categories: cats, items }), null, 'a bare number is not a menu word later on');
  const p = understandSales('prestige 3b ka rate', { categories: cats, items }); eq(p.kind, 'product'); eq(p.items[0].id, 'G2'); ok(p.rate);
  const o = understandSales('butterfly 2b 10 pc bhej do', { categories: cats, items }); eq(o.kind, 'order'); eq(o.qty, 10); eq(o.items[0].id, 'G1');
  eq(understandSales('gas stove dikhao', { categories: cats, items }).kind, 'category');
  eq(activeSeasons('2026-12-08', sanitizeSales(null).seasons).map(x => x.name), ['Thand', 'Shaadi']); eq(activeSeasons('2027-03-01', sanitizeSales(null).seasons).map(x => x.name), ['Garmi']);
});
await t('sales calendar: lighter every 15 days, regular buyer at their own cycle with a product they have not bought, lapsed, introduction; nothing while overdue', async () => {
  const b = await fetchStub(() => sBuild());
  const k = salesItems(b, 'K')[0]; eq(k.day, TODAY); eq(k.cand.tpl, 'lighter'); ok(/Lighter mein koi requirement\?\nRates badh rahe hain, demand achhi hai abhi\./.test(k.text) && !/Pratik, Upkaran/.test(k.text), k.text); ok(/Lighter customer/.test(k.originLabel));
  const r = salesItems(b, 'R')[0]; eq(r.day, addDays(TODAY, 7), 'last order 20 days ago, usual gap 30 → day 27'); eq(r.cand.tpl, 'recommend'); eq(r.cand.itemId, 'G2'); eq(r.media, undefined); ok(r.cand.media.endsWith('G2.jpg'));
  ok(/^Namaste Bhaiya 🙏 Hamare kuchh popular models jo aap order kar sakte hain 👇/.test(r.text) && !/Butterfly/.test(r.text) && /\*Prestige 3B Steel\*/.test(r.text) && /Rate: ₹3,200/.test(r.text), r.text); ok(checkDraft(r.text, { ...r.cand, balance: 0, bills: [] }).ok, 'the rate is allowed');
  const o = salesItems(b, 'O')[0]; eq(o.day, TODAY); eq(o.cand.tpl, 'lapsed'); ok(/Kaafi din ho gaye/.test(o.text) && /🔥 Gas Stove/.test(o.text) && /ka season hai/.test(o.text), o.text);
  const n = salesItems(b, 'N')[0]; eq(n.cand.tpl, 'intro'); ok(/wholesale supplier/.test(n.text)); eq(salesItems(b, 'N').length, 1, 'once a month');
  eq(salesItems(b, 'D').length, 0, 'overdue → no sales message'); const w = salesItems(b, 'W')[0]; ok(w.alts && /koi dikkat hui ho/.test(w.alts.winback), 'win-back offered');
  const today = calDay(b).items.filter(i => i.kind === 'sales').map(i => i.partyId); ok(today.indexOf('N') > today.indexOf('O'), 'customers who bought before go ahead of introductions');
  const pub = b.agent.publicPlan().days[0].items.find(i => i.partyId === 'K'); eq(pub.tpl, 'lighter');
});
await t('sales calendar: next message 15 days later; a payment reminder carries "naya order" (not in the 90+ stage)', async () => {
  const b = await fetchStub(() => sBuild());
  eq(salesItems(b, 'K').map(i => i.day), [TODAY, addDays(TODAY, 15)].filter(d => d <= addDays(TODAY, 13)));
  const d = b.agent.calendar.view.days.flatMap(x => x.items).find(i => i.partyId === 'D' && i.kind === 'payment'); ok(/Naya order ho to bhi bata dijiye 🙏/.test(d.text) && !/Pratik, Upkaran/.test(d.text) && /\*Pending Bills\*/.test(d.text) && !/\*Dev/.test(d.text), d.text);
  ok(!/Naya order/.test(b.brain.templateOutreach({ ...d.cand, stage: 'frequent', round: 3 })), 'not when 90+ days overdue');
});
await t('payment reminders end with the product words to write back — every stage, just above the signature', async () => {
  const b = await fetchStub(() => sBuild());
  const d = b.agent.calendar.view.days.flatMap(x => x.items).find(i => i.partyId === 'D' && i.kind === 'payment');
  ok(/Hamare products dekhne ke liye inme se koi naam likhiye: \*gas stove\*, \*cooker\*/.test(d.text) && /naam likhiye: [^\n]*$/.test(d.text), d.text);
  const late = b.brain.templateOutreach({ ...d.cand, stage: 'frequent', round: 3 }); ok(!/Hamare products dekhne/.test(late) && !/Naya order/.test(late), 'no product lines in the 90+ day series: ' + late);
  ok(/Hamare products dekhne/.test(b.brain.templateOutreach({ ...d.cand, promised: addDays(TODAY, 1) })), 'promise day too');
});
await t('a category taken out of Sales messages (Tower Fan) is never mentioned: not in lists, not as "last item"', async () => {
  const r = sRows({ sales: [sl('f1', 'O', 10, 'F1', 'SURYA Tower Fan', 1400)] })(); r['data:items'].push(card('F1', 'Tower Fan', 'SURYA Tower Fan', 1400, { waOn: false, photos: [] }));
  const erp = await loadErp(r), cats = DEFAULT_SALES_CATEGORIES.filter(c => c.cat !== 'Tower Fan');
  const book = createSalesBook({ erp, cfg: cfgBase(SP), sales: sanitizeSales({ categories: cats }), todayYmd: TODAY });
  eq(book.profile(erp.state.parties.find(p => p.id === 'O')).lastItem, 'Hawkins 5L Cooker', 'the fan is skipped');
  ok(!book.catsOn(TODAY).some(c => c.cat === 'Tower Fan'));
  const all = createSalesBook({ erp, cfg: cfgBase(SP), sales: sanitizeSales({}), todayYmd: TODAY });
  eq(all.profile(erp.state.parties.find(p => p.id === 'O')).lastItem, 'SURYA Tower Fan', 'still there while the category is in the settings');
});
await t('sales: a new arrival goes (with its photo) to customers who buy that category, in place of their check-in', async () => {
  const b = await fetchStub(() => sBuild({}, sRows({ g2: { waNewUntil: addDays(TODAY, 14) } })));
  const r = salesItems(b, 'R'); eq(r[0].day, TODAY); eq(r[0].cand.tpl, 'newArrival'); ok(/Naya model aaya hai/.test(r[0].text)); eq(r[0].key, 'new:G2:R');
  ok(!r.some(i => i.key === 'sales:R' && i.day < addDays(TODAY, 13)), 'their regular check-in moves after it');
  ok(!salesItems(b, 'O').some(i => i.cand.tpl === 'newArrival'), 'only buyers of that category');
  await act(b, 'approve', null, null, TODAY); await fetchStub(async () => { for (let i = 0; i < 8; i++) { await b.agent.tick(); b.clock.t += 6 * 60000; } });
  const m = toP(b, '919811100001')[0]; ok(m && m.image && /Prestige 3B Steel/.test(m.text), JSON.stringify(m)); const e = b.store.st.log.find(x => x.key === 'new:G2:R'); eq(e.tpl, 'newArrival'); eq(e.cat, 'Gas Stove');
  ok(b.store.st.salesShown.R.G2, 'remembered as shown');
});
await t('sales replies: category → photos with their rates (+ spares line), more, 2, product, no photo yet, order', async () => {
  const b = await sBuild(); const ph = '919811100001', inb = text => fetchStub(() => b.agent.handleInbound({ phone: ph, text, ts: b.clock.t }));
  let r = await inb('gas stove dikhao'); eq(r.intent, 'category'); let m = toP(b, ph);
  eq(m.filter(x => x.image).length, 2, 'only ready cards (with photo)'); ok(/Rate: ₹2,400/.test(m[0].text) && /Butterfly/.test(m[0].text), 'their own last rate: ' + m[0].text); ok(/Rate: ₹3,200/.test(m[1].text));
  ok(/Yeh Gas Stove ke 2 model hain/.test(m[2].text) && /spares/.test(m[2].text), m[2].text);
  r = await inb('more'); eq(r.intent, 'no_more'); ok(/abhi itne hi model/.test(toP(b, ph).at(-1).text));
  r = await inb('2'); eq(r.intent, 'categories'); ok(/Hamare paas yeh sab hai/.test(toP(b, ph).at(-1).text));
  r = await inb('hawkins 5l'); eq(r.intent, 'product'); ok(/Hawkins 5L Cooker/.test(toP(b, ph).at(-2).text));
  const n0 = b.store.st.escalations.length; const nm = toP(b, ph).length; r = await inb('sunflame 4b ka rate'); eq(r.intent, 'no_card'); ok(/no product card yet/.test(b.store.st.escalations.at(-1).note)); eq(toP(b, ph).length, nm, 'nothing sent to them — you answer');
  r = await inb('butterfly 2b 10 pc bhej do'); eq(r.intent, 'order'); ok(/Order note kar liya/.test(toP(b, ph).at(-1).text)); ok(b.transport.sent.some(x => x.phone === b.cfg.ownerPhone && /🛒 Order from Regular Ramesh/.test(x.text) && /Butterfly 2B Glass Top/.test(x.text)));
  eq(sentTodayCount(b.cfg, b.store.st, b.clock.t), 0, 'replies and photos do not use up the daily limit');
});
await t('sales replies: payment talk still wins; "kal" with no balance is not a payment promise; "abhi nahi" after a sales message', async () => {
  const b = await sBuild();
  let r = await fetchStub(() => b.agent.handleInbound({ phone: '919811100005', text: 'kal kar dunga payment', ts: b.clock.t })); ok(b.store.st.promises.D, 'D owes → promise');
  r = await fetchStub(() => b.agent.handleInbound({ phone: '919811100004', text: 'kal gas stove dikhana', ts: b.clock.t })); eq(r.intent, 'category'); ok(!b.store.st.promises.O);
  r = await b.agent.handleInbound({ phone: '919811100004', text: 'cooker ka rate galat laga tha', ts: b.clock.t }); ok(r.escalated && !r.sales, 'a dispute goes to you');
  b.store.st.lastOut['919811100006'] = { sales: b.clock.t - 864e5 }; r = await b.agent.handleInbound({ phone: '919811100006', text: 'abhi nahi chahiye bhai', ts: b.clock.t }); eq(r.intent, 'not_now'); ok(/Jab bhi zarurat ho/.test(toP(b, '919811100006').at(-1).text));
  r = await b.agent.handleInbound({ phone: '919811100003', text: 'aapka godown kahan hai', ts: b.clock.t }); ok(b.agent.publicPlan().learn.some(x => /godown/.test(x.text)), 'not understood → listed to learn from');
  await b.agent.applyPlanActions([{ op: 'learnDone', key: String(b.store.st.learn.at(-1).ts) }]); ok(!b.agent.publicPlan().learn.some(x => /godown/.test(x.text)));
});
await t('new numbers: namaste first and you are told; then photos WITHOUT rates and the range; saved contacts and unknown address book are left alone', async () => {
  const b = await sBuild(); const ph = '919822233344', inb = text => fetchStub(() => b.agent.handleInbound({ phone: ph, text, ts: b.clock.t }));
  let r = await inb('hello'); eq(r.action, 'lead-greeted'); ok(/aap kahan se bol rahe hain/.test(toP(b, ph)[0].text)); ok(b.transport.sent.some(x => x.phone === b.cfg.ownerPhone && /New number \+919822233344/.test(x.text)));
  r = await inb('gas stove ka rate'); eq(r.action, 'lead-category'); const imgs = toP(b, ph).filter(x => x.image); eq(imgs.length, 2); ok(imgs.every(x => !/Rate/.test(x.text)), 'no rates for new numbers');
  ok(/apna naam, dukaan aur shehar/.test(toP(b, ph).at(-1).text)); eq(b.agent.publicPlan().leads[0].phone, ph);
  r = await b.agent.handleInbound({ phone: '919800000000', text: 'bhai ghar kab aa rahe ho', ts: b.clock.t }); eq(r.action, 'saved-contact'); eq(toP(b, '919800000000').length, 0);
  b.transport.saved.clear(); r = await b.agent.handleInbound({ phone: '919855555555', text: 'hi', ts: b.clock.t }); eq(r.action, 'lead-told-owner'); eq(toP(b, '919855555555').length, 0);
});
await t('90+ day reminder says how old the bill really is: 1 saal / 6 mahine / 3 mahine se zyada', async () => {
  eq([394, 800, 200, 95, 61, 45].map(ageText), ['1 saal se zyada', '2 saal se zyada', '6 mahine se zyada', '3 mahine se zyada', '2 mahine se zyada', '45 din se']);
  const b = await fetchStub(() => sBuild()); const d = b.agent.calendar.view.days.flatMap(x => x.items).find(i => i.partyId === 'D' && i.kind === 'payment');
  const txt = b.brain.templateOutreach({ ...d.cand, stage: 'frequent', round: 4, frRound: 3, bills: [{ date: '2025-11-12', remaining: 2350, daysSince: 394, overdue: 364 }] });
  ok(/\(394 din\)/.test(txt), 'the bill list says how old: ' + txt);
});
// ── replies: no holding lines, your chats, acks, not-now, orders, Status replies (owner's review of 5 Dec)
const tntRows = () => { const r = sRows()(); r['data:items'].push(card('TP', 'Gas Stove', '3B TNT Plating Top', 1700, { waGroup: '3 Burner TNT Gas Stove 3.9 kg' }), card('TB', 'Gas Stove', '3B TNT Brass Top', 2000, { waGroup: '3 Burner TNT Gas Stove 3.9 kg', photos: [] })); return r; };
const TNT_CAP = '*GAS STOVE Steel*\n\n🔥 3 Burner – TNT\n⚙️ Small, Regular, Jumbo\n⚖️ Weight: 3.9kg (Approx)\n\n💰 Rate\n⚙️ Plating Top : ₹1700/-\n⚙️ Brass Top : ₹2000/-';
const ownerMsgs = b => b.transport.sent.filter(m => m.phone === b.cfg.ownerPhone);
await t('Status reply: "2" = 2 pcs of that product (order noted, you are told); "1700 wala" = the Plating Top; no category list', async () => {
  const b = await sBuild({}, tntRows); const ph = '919811100004', inb = (text, extra = {}) => fetchStub(() => b.agent.handleInbound({ phone: ph, text, ts: b.clock.t, ...extra }));
  let r = await inb('2', { statusReply: { id: 'S1', caption: TNT_CAP } }); eq(r.intent, 'order');
  ok(/Order note kar liya/.test(toP(b, ph).at(-1).text)); eq(toP(b, ph).length, 1, 'one reply, no category list');
  let o = ownerMsgs(b).at(-1).text; ok(/Order from Old Om/.test(o) && /Status of \*3 Burner TNT Gas Stove 3\.9 kg\*/.test(o) && /qty 2/.test(o), o);
  b.clock.t += 5 * 60000; r = await inb('1700 wala'); eq(r.intent, 'order'); eq(toP(b, ph).length, 1, 'no second "order noted"');
  o = ownerMsgs(b).at(-1).text; ok(/More about the order/.test(o) && /3B TNT Plating Top/.test(o), o);
  // the post's own product wins over the caption: a Status we posted is remembered by its id
  const b2 = await sBuild({}, tntRows); b2.store.st.statusMsgs = { S9: { ts: b2.clock.t, itemId: 'G2', caption: 'x' } };
  r = await fetchStub(() => b2.agent.handleInbound({ phone: ph, text: '5 pc', ts: b2.clock.t, statusReply: { id: 'S9', caption: '' } })); eq(r.intent, 'order'); ok(/Prestige 3B Steel/.test(ownerMsgs(b2).at(-1).text) && /qty 5/.test(ownerMsgs(b2).at(-1).text));
  r = await fetchStub(() => b2.agent.handleInbound({ phone: '919811100003', text: 'rate kya hai', ts: b2.clock.t, statusReply: { id: 'S9', caption: '' } })); eq(r.intent, 'product'); ok(/Prestige 3B Steel/.test(toP(b2, '919811100003')[0].text), 'its photo with their rate');
});
await t('tickStatus remembers the posted Status id with its product', async () => {
  const b = await sBuild({ mode: 'live', maxPostsPerDay: 5, statusAnyTime: 1 }); b.transport.sendStatus = async () => 'MSG1';
  const cloud = { duePosts: async () => [{ id: 7, caption: 'Prestige', image_url: 'https://img.example/G2.jpg', item_id: 'G2' }], claimPost: async () => true, finishPost: async () => {} };
  const r = await fetchStub(() => b.agent.tickStatus(cloud, async () => okImg())); eq(r.action, 'posted'); eq(b.store.st.statusMsgs.MSG1.itemId, 'G2');
});
await t('numbers: "2 baar ho gaya" is a complaint (no stove photos); "2" after a payment reminder is not the menu; "2" right after photos is', async () => {
  const b = await sBuild(); const ph = '919811100005', inb = text => fetchStub(() => b.agent.handleInbound({ phone: ph, text, ts: b.clock.t }));
  b.store.st.lastOut[ph] = { payment: b.clock.t - 3600e3 };
  let r = await inb('2 baar ho gaya'); ok(r.escalated && !r.sales, JSON.stringify(r)); eq(toP(b, ph).length, 0, 'nothing sent to them');
  b.clock.t += 2 * 60000; r = await inb('gas stove'); ok(!r.sales, 'no photos while their complaint waits for you'); eq(toP(b, ph).filter(m => m.image).length, 0);
  const ph2 = '919811100004'; b.store.st.lastOut[ph2] = { payment: b.clock.t - 3600e3 };
  r = await fetchStub(() => b.agent.handleInbound({ phone: ph2, text: '2', ts: b.clock.t })); ok(!r.sales, '"2" after a payment reminder: not the menu'); eq(toP(b, ph2).length, 0); await b.agent.applyPlanActions([{ op: 'handled', key: ph2 }]);   // you answered that one
  b.clock.t += 2 * 60000; await fetchStub(() => b.agent.handleInbound({ phone: ph2, text: 'cooker', ts: b.clock.t })); b.clock.t += 2 * 60000;
  r = await fetchStub(() => b.agent.handleInbound({ phone: ph2, text: '2', ts: b.clock.t })); eq(r.intent, 'categories', 'right after photos "2" is the menu');
});
await t('you replied in the chat today → the agent keeps out (no reply, no alert) until tomorrow', async () => {
  const b = await sBuild(); const ph = '919811100004';
  await b.agent.handleInbound({ phone: ph, text: 'haan bhai bhej deta hu', ts: b.clock.t, fromMe: true }); const n = b.transport.sent.length;
  b.clock.t += 3600e3; let r = await fetchStub(() => b.agent.handleInbound({ phone: ph, text: 'gas stove ka rate batao', ts: b.clock.t })); eq(r.action, 'owner-chat'); eq(b.transport.sent.length, n);
  b.clock.t += 24 * 3600e3; r = await fetchStub(() => b.agent.handleInbound({ phone: ph, text: 'gas stove ka rate batao', ts: b.clock.t })); eq(r.intent, 'category', 'next day: back to normal');
});
await t('"ok", "ji", 👍, 🙏 → nothing sent, nothing to you; the same message twice → one answer', async () => {
  const b = await sBuild(); const ph = '919811100005';
  for (const text of ['ok', 'Ji', '👍', '🙏🙏', 'ji thik hai', 'ठीक है जी', 'Ok sir']) { const r = await b.agent.handleInbound({ phone: ph, text, ts: b.clock.t }); eq(r.action, 'ack', text); }
  eq(b.transport.sent.length, 0); eq(b.store.st.escalations.length, 0);
  const r1 = await b.agent.handleInbound({ phone: ph, text: 'hello kaise ho', ts: b.clock.t }), n = ownerMsgs(b).length;
  const r2 = await b.agent.handleInbound({ phone: ph, text: 'Hello kaise ho', ts: b.clock.t + 20000 }); eq(r2.action, 'duplicate'); eq(ownerMsgs(b).length, n, 'one alert');
});
await t('"abhi to hai ji" after a sales message: polite close, no alert, next check-in a full round later; after a payment reminder it is not "not now"', async () => {
  const b = await sBuild(); const ph = '919811100004'; b.store.st.lastOut[ph] = { sales: b.clock.t - 3600e3 };
  const r = await b.agent.handleInbound({ phone: ph, text: 'Abhi to hai ji', ts: b.clock.t }); eq(r.intent, 'not_now'); eq(ownerMsgs(b).length, 0);
  const h = b.store.st.holds['sales:O']; ok(h && h.until >= addDays(TODAY, 15) && /Abhi to hai/.test(h.why), JSON.stringify(h));
  b.agent.calendar.rebuild(); ok(!salesItems(b, 'O').some(i => i.day < h.until), 'no check-in before then');
  const ph2 = '919811100005'; b.store.st.lastOut[ph2] = { payment: b.clock.t - 3600e3 };
  const r2 = await b.agent.handleInbound({ phone: ph2, text: 'stock hai kya', ts: b.clock.t }); ok(r2.intent !== 'not_now');
});
await t('orders: "4 ko 2 karke bhej dijiye" after the lighter message → Lighter order; "5 peti" anywhere is an order', async () => {
  const b = await sBuild(); const ph = '919811100002';
  b.store.st.log.push({ ts: b.clock.t - 3600e3, phone: ph, kind: 'sales', dir: 'out', mode: b.cfg.mode, status: 'sent', partyId: 'K', tpl: 'lighter' }); b.store.st.lastOut[ph] = { sales: b.clock.t - 3600e3 };
  let r = await b.agent.handleInbound({ phone: ph, text: '4 ko 2 karke bhej dijiye', ts: b.clock.t }); eq(r.intent, 'order'); ok(/Looks like: Lighter/.test(ownerMsgs(b).at(-1).text), ownerMsgs(b).at(-1).text);
  r = await b.agent.handleInbound({ phone: '919811100003', text: '5 peti bhejna', ts: b.clock.t }); eq(r.intent, 'order'); ok(/Product not clear/.test(ownerMsgs(b).at(-1).text));
  r = await b.agent.handleInbound({ phone: ph, text: '10', ts: b.clock.t + 120000 }); eq(r.intent, 'order', '"10" to "kitni peti bhej dein?"');
});
await t('Hindi words: "Kanker de hu" = paid (you are told, no reply), "dusre ka hai" = not theirs (reminders stop)', async () => {
  const b = await sBuild(); const ph = '919811100005';
  let r = await b.agent.handleInbound({ phone: ph, text: 'Kanker de hu', ts: b.clock.t }); ok(r.escalated); eq(toP(b, ph).length, 0); ok(/Says already paid|Bank credits|bank credit/i.test(b.store.st.escalations.at(-1).note), b.store.st.escalations.at(-1).note);
  r = await b.agent.handleInbound({ phone: '919811100004', text: 'ye bill dusre ka hai', ts: b.clock.t }); ok(b.store.st.wrongNumbers.O, 'stopped until fixed');
  r = await b.agent.handleInbound({ phone: '919811100006', text: 'पेमेंट दे दिया है', ts: b.clock.t }); ok(r.escalated, 'Devanagari'); eq(toP(b, '919811100006').length, 0);
});
// ── reschedule, tone, your words; the Outstanding list's per-party facts
await t('reschedule: a message moves to another day (later, or earlier than the rules), with your edit', async () => {
  const b = await planBuild();
  await act(b, 'edit', keyOf(b, 'Alpha Traders'), 'Bhaiya payment kar dijiye — Pratik'); await act(b, 'move', keyOf(b, 'Alpha Traders'), 'date:2026-12-10');
  ok(!names(b).includes('Alpha Traders'), 'gone from today'); const a = item(b, 'Alpha Traders', '2026-12-10'); ok(a && a.edited && /Bhaiya payment kar dijiye/.test(a.text), JSON.stringify(a && a.text));
  ok(!item(b, 'Epsilon Promised', '2026-12-10')); const k = 'payment:E';
  await b.agent.applyPlanActions([{ op: 'move', key: k, text: 'date:2026-12-10', day: '2026-12-21' }]);
  ok(item(b, 'Epsilon Promised', '2026-12-10'), 'earlier than its follow-up date'); ok(!item(b, 'Epsilon Promised', '2026-12-21') || item(b, 'Epsilon Promised', '2026-12-21').status === 'dropped');
  eq((await b.agent.applyPlanActions([{ op: 'move', key: k, text: 'date:2026-12-01', day: '2026-12-10' }])), 0, 'not into the past');
});
await t('tone: Firm for a customer → firm wording; firm words in your edit set it, and your added line is carried (with new figures) into the next reminder', async () => {
  const b = await planBuild();
  await b.agent.applyPlanActions([{ op: 'tone', key: 'G', text: 'firm' }]);
  const g = item(b, 'Eta Both'); ok(!HARSH.test(g.text) && PAY_LINES.ask.firm.some(x => g.text.includes(x)), 'firm, but politely: ' + g.text); ok(!/naya order/i.test(g.text), 'no "naya order" line in a firm reminder');
  eq(b.agent.publicPlan().days[0].items.find(i => i.partyId === 'G').tone, 'firm');
  const a = item(b, 'Alpha Traders'), amt = a.text.match(/₹[\d,]+/)[0];
  await act(b, 'edit', a.key, a.text.replace(/\n/, `\nBhaiya ${amt} bahut din se ruka hai, ab turant clear kijiye.\n`));
  eq(b.store.st.partyTone.A.tone, 'firm'); eq(b.store.st.partyTone.A.by, 'edit'); eq(b.store.st.partyWords.A.lines, ['Bhaiya {amount} bahut din se ruka hai, ab turant clear kijiye.']);
  const next = item(b, 'Alpha Traders', '2026-12-12'); ok(next && next.text.includes(`Bhaiya ${amt} bahut din se ruka hai, ab turant clear kijiye.`), next && next.text);
  await b.agent.applyPlanActions([{ op: 'words', key: 'A' }]); ok(!item(b, 'Alpha Traders', '2026-12-12').text.includes('bahut din se ruka'), 'stop adding them');
  await b.agent.applyPlanActions([{ op: 'tone', key: 'A', text: 'normal' }]); eq(b.store.st.partyTone.A.by, 'you');
});
await t('Outstanding list facts: last reminder sent and the next one planned, per customer', async () => {
  const b = await planBuild(); await act(b, 'approve'); await b.agent.tick();
  const P = b.agent.publicPlan().parties; ok(P.A.lastPay && P.A.lastPay.at && /Alpha|₹/.test(P.A.lastPay.text), JSON.stringify(P.A)); eq(P.A.nextPay, '2026-12-12', 'next after today');
  eq(P.E.nextPay, '2026-12-21'); ok(!P.D, 'no supplier');
});
// ── sales orders: typed free-style, sent to the dispatch group; bill + bilty photos tracked
const { parseOrderText, orderReady } = await import('../../src/orderText.mjs');
await t('order text: party from the first line, items with qty / peti / rate, unclear lines listed', () => {
  const r = sRows()(), parties = r['data:parties'], items = r['data:items'];
  const p = parseOrderText('Regular Ramesh\nprestige 3b 4\nbutterfly 2b 2 peti @2300\nhawkins x6, sunflame brass 3\nkuch bhi 2\ntransport: Shree Roadlines', { parties, items, rateFor: (pt, it) => it.sale });
  eq(p.party.id, 'R'); eq(p.transport, 'Shree Roadlines');
  eq(p.lines.map(l => [l.item.id, l.qty, l.rate]), [['G2', 4, 3200], ['G1', 4, 2300], ['C1', 6, 1500], ['G3', 3, 4100]], 'peti = 2 × peti of 2; given rate kept; list rate otherwise');
  eq(p.unmatched.map(u => u.raw), ['kuch bhi 2']); ok(!orderReady(p));
  ok(orderReady(parseOrderText('order old om\nhawkins 5l 2', { parties, items })), 'ready when everything is clear');
});
const orderRows = (orders) => () => ({ ...sRows()(), 'data:orders': orders() });
await t('order via WhatsApp "message yourself": read back, "ok" saves it in the ERP, then it goes to the dispatch group and number', async () => {
  let orders = []; const saved = [];
  const b = await build({ cfg: cfgBase({ ...SP, dayPlan: true }), rowsFn: orderRows(() => orders), erpWriter: { addOrder: async o => { saved.push(o); orders = [o, ...orders]; return true; } } });
  await b.agent.tick(); b.agent.applySettings({ orderAlerts: { groups: ['Upkaran Dispatch Group'], phones: ['9329102358'] } });
  const own = b.cfg.ownerPhone, me = text => b.agent.handleInbound({ phone: own, text, ts: b.clock.t, fromMe: true, selfChat: true });
  let r = await me('order Regular Ramesh\nprestige 3b 4\nhawkins 5l 2'); eq(r.action, 'self-order-check');
  const rb = b.transport.sent.at(-1); ok(rb.phone === own && /Regular Ramesh/.test(rb.text) && /Prestige 3B Steel × 4/.test(rb.text) && /Reply \*ok\*/.test(rb.text) && /Upkaran Dispatch Group, \+919329102358/.test(rb.text), rb.text);
  eq(saved.length, 0, 'nothing saved before ok');
  r = await me('ok'); eq(r.action, 'self-order-saved'); eq(saved.length, 1);
  const o = saved[0]; eq(o.partyId, 'R'); eq(o.status, 'pending'); eq(o.items.map(l => [l.itemId, l.qty]), [['G2', 4], ['C1', 2]]); eq(o.total, o.items.reduce((a, l) => a + l.amount, 0));
  const g = b.transport.sent.find(m => m.group === 'Upkaran Dispatch Group'); ok(g && /DISPATCH ORDER/.test(g.text) && /Regular Ramesh/.test(g.text) && /x 4 pcs/.test(g.text), JSON.stringify(g));
  ok(b.transport.sent.some(m => m.phone === '919329102358' && /DISPATCH ORDER/.test(m.text)), 'and to the number');
  r = await me('note to self: call CA'); eq(r.action, 'self', 'your own notes are left alone');
  r = await me('order xyz unknown\nblah 2'); eq(r.action, 'self-order-unclear'); ok(/Not clear yet/.test(b.transport.sent.at(-1).text));
  await me('help'); ok(/Agent commands/.test(b.transport.sent.at(-1).text));
});
await t('an order you post in the dispatch group is saved as a Sales Order by itself (not posted back to that group); chatter, unclear and repeated posts are not', async () => {
  let orders = []; const saved = [];
  const b = await build({ cfg: cfgBase({ ...SP, dayPlan: true }), rowsFn: orderRows(() => orders), erpWriter: { addOrder: async o => { saved.push(o); orders = [o, ...orders]; return true; } } });
  await b.agent.tick(); b.agent.applySettings({ orderAlerts: { groups: ['Upkaran Dispatch Group'], phones: ['9329102358'] } });
  const own = b.cfg.ownerPhone, G = 'Upkaran Dispatch Group', post = (text, id) => b.agent.handleInbound({ phone: own, text, ts: b.clock.t, fromMe: true, id, orderGroup: G });
  let r = await post('Regular Ramesh\nprestige 3b 4 @900\nSamta Roadways', 'g1'); eq(r.action, 'group-order-saved'); eq(saved.length, 1);
  const o = saved[0]; eq(o.partyId, 'R'); eq(o.status, 'pending'); eq(o.transport, 'Samta Roadways'); eq(o.items.map(l => [l.itemId, l.qty, l.rate]), [['G2', 4, 900]]);
  ok(!b.transport.sent.some(m => m.group === G), 'not posted back into the group it came from');
  ok(b.transport.sent.some(m => m.phone === '919329102358' && /DISPATCH ORDER/.test(m.text)), 'the number still gets the dispatch message');
  ok(b.transport.sent.some(m => m.phone === own && /Saved from Upkaran Dispatch Group/.test(m.text) && /Regular Ramesh/.test(m.text)), 'you are told in "message yourself"');
  r = await post('Regular Ramesh\nprestige 3b 4 @900\nSamta Roadways', 'g2'); eq(r.action, 'group-order-duplicate'); eq(saved.length, 1, 'the same order again is not saved twice');
  r = await post('ok bhai\nkal aa jana', 'g3'); eq(r.action, 'group-chatter'); r = await post('Regular Ramesh ka maal gaya', 'g4'); eq(r.action, 'group-chatter');
  r = await post('Regular Ramesh\nprestige 3b', 'g5'); eq(r.action, 'group-order-unclear'); eq(saved.length, 1); ok(/nothing was saved/.test(b.transport.sent.at(-1).text), b.transport.sent.at(-1).text);
  r = await post('*DISPATCH ORDER*\nParty: Regular Ramesh\n• Prestige 3B x 4 pcs', 'g6'); eq(r.action, 'group-chatter');
  b.agent.applySettings({ orderAlerts: { groups: [G], phones: [], fromGroup: false } });
  r = await post('Regular Ramesh\nhawkins 5l 2', 'g7'); eq(r.action, 'group-chatter'); eq(saved.length, 1, 'switched off: nothing is read');
});
const { parseCommand, parseWhen } = await import('../src/selfCommands.js');
await t('"message yourself" words: follow-up / photos / payment / note / balance / hold, dates forward (kal = tomorrow) and back for money (kal = yesterday)', () => {
  const T = '2026-12-06', P = s => parseCommand(s, { todayYmd: T });
  eq(P('follow up Mahaveer Balod 10 dec'), { cmd: 'followup', type: 'payment', ymd: '2026-12-10', partyText: 'Mahaveer Balod', note: '' });
  eq(P('sales follow up Dev Emporium monday: new range').ymd, '2026-12-07'); eq(P('sales follow up Dev monday: new range').note, 'new range'); eq(P('Ratan ka follow up 3 din baad').ymd, '2026-12-09');
  eq(P('send gas stove photos to Mahaveer'), { cmd: 'photos', whatText: 'gas stove', partyText: 'mahaveer' }); eq(P('Mahaveer ko cooker ki photo bhejo').whatText, 'cooker');
  eq(P('mm 5000'), { cmd: 'pay', account: 'mm', amount: 5000, ymd: null, partyText: '' }); eq(P('upkaran 12,000 Shiv Shakti kal').ymd, '2026-12-05'); eq(P('received 5000 from Mahaveer in mm on 5 dec').ymd, '2026-12-05'); eq(P('cash 2.5k vivek').amount, 2500);
  eq(P('note Mahaveer: diwali ke baad dega'), { cmd: 'note', partyText: 'Mahaveer', note: 'diwali ke baad dega' }); eq(P('note to self: call CA'), null);
  eq(P('balance Mahaveer').cmd, 'balance'); eq(P('mahaveer kitna baaki').partyText, 'mahaveer'); eq(P('hold mahaveer till 15 dec').ymd, '2026-12-15'); eq(P('stop mahaveer').cmd, 'stopParty'); eq(P('stop agent'), null); eq(P('kal bank jana hai'), null);
  eq(parseWhen('15th', T).ymd, '2026-12-15'); eq(parseWhen('5th', T).ymd, '2027-01-05'); eq(parseWhen('5th', T, { past: true }).ymd, '2026-12-05'); eq(parseWhen('10/1', T).ymd, '2027-01-10'); eq(parseWhen('on 2026-12-09', T).ymd, '2026-12-09');
});
await t('"message yourself": follow-up and note go into the ERP; payment is read back, "ok" records it (linking a matching bank credit); photos sent; balance; hold', async () => {
  const rows = sRows()(); rows['data:txns'] = [{ id: 'TB1', date: TODAY, type: 'receipt', account: 'mm', amount: 7000, importDesc: 'UPI/RAMESH TRADERS/123', createdAt: 'x' }];
  const writes = []; const erpWriter = { update: async (key, change) => { const next = change(rows[key] || []); if (!next) return false; rows[key] = next; writes.push(key); return true; }, addOrder: async () => true };
  const b = await fetchStub(() => build({ cfg: cfgBase({ ...SP, dayPlan: true }), rowsFn: () => rows, erpWriter }));
  await fetchStub(() => b.agent.tick());
  const own = b.cfg.ownerPhone, me = text => fetchStub(() => b.agent.handleInbound({ phone: own, text, ts: b.clock.t, fromMe: true, selfChat: true })), last = () => b.transport.sent.at(-1).text;
  let r = await me('follow up Regular Ramesh'); eq(r.action, 'self-unclear', 'no date: asked'); ok(/On which date/.test(b.transport.sent.at(-1).text));
  r = await me('follow up ramesh 3 din baad: bill bheja'); eq(r.action, 'self-followup');
  const fu = rows['data:followups'][0]; eq([fu.partyId, fu.followUpDate, fu.wa, fu.type, fu.response], ['R', addDays(TODAY, 3), true, 'payment', 'bill bheja']); ok(/follow-up set: \*Regular Ramesh\*/.test(last()), last());
  r = await me('follow up Zzz Nobody kal'); eq(r.action, 'self-unclear'); ok(/No party called/.test(last()), last());
  r = await me('follow up Ramesh Kamal kal'); eq(r.action, 'self-unclear'); ok(/\*1\* — /.test(last()), last()); r = await me('1'); eq(r.action, 'self-followup', 'a number picks the party');
  r = await me('note old om: diwali ke baad'); eq(r.action, 'self-note'); eq([rows['data:followups'][0].partyId, rows['data:followups'][0].tags[0]], ['O', 'note']);
  // payment: "mm 7000" after Ramesh's screenshot → matches the unlinked MM bank credit → linked, not added twice
  b.store.st.payTold.pr = b.clock.t; await b.agent.handleInbound({ phone: '919811100001', text: '', media: 'photo', ts: b.clock.t }); ok(b.transport.sent.filter(m => m.phone === (b.cfg.alertPhone || own)).some(m => /\*mm <amount>\*/.test(m.text)), 'the screenshot alert says how to record it');
  const nTx = rows['data:txns'].length;
  r = await me('mm 7000'); eq(r.action, 'self-pay-check'); ok(/Regular Ramesh/.test(last()) && /linked/.test(last()) && /Reply \*ok\*/.test(last()), last()); eq(writes.filter(k => k === 'data:txns').length, 0, 'nothing written before ok');
  r = await me('ok'); eq(r.action, 'self-pay-saved'); eq(rows['data:txns'].length, nTx, 'linked, not added');
  const tb = rows['data:txns'].find(t => t.id === 'TB1'); eq([tb.type, tb.partyId], ['party_payment', 'R']); const pm = rows['data:payments'][0]; eq([pm.txnId, pm.partyId, pm.amount, pm.account], ['TB1', 'R', 7000, 'mm']); ok(/Recorded: \*₹7,000\*/.test(last()), last());
  r = await me('upkaran 1500 old om kal'); eq(r.action, 'self-pay-check'); r = await me('cancel'); eq(r.action, 'self-cancel'); eq(rows['data:payments'].length, 5, 'cancel saves nothing');
  r = await me('cash 1500 old om kal'); r = await me('ok'); eq(r.action, 'self-pay-saved'); const t2 = rows['data:txns'][0]; eq([t2.type, t2.account, t2.amount, t2.partyId, t2.date], ['party_payment', 'cash', 1500, 'O', addDays(TODAY, -1)]); eq(rows['data:payments'][0].txnId, t2.id);
  // photos, balance, hold
  r = await me('send gas stove photos to regular ramesh'); eq(r.action, 'self-photos'); ok(r.n >= 2, JSON.stringify(r)); ok(b.transport.sent.filter(m => m.phone === '919811100001' && m.image).length >= 2 || b.store.st.log.filter(e => e.phone === '919811100001' && e.kind === 'card').length >= 2, 'cards to Ramesh');
  r = await me('balance old om'); eq(r.action, 'self-balance'); ok(/Old Om/.test(last()) && /Balance/.test(last()) && /Last payment: ₹1,500/.test(last()), last());
  r = await me('hold old om till ' + '15 ' + ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'][+addDays(TODAY, 20).slice(5, 7) - 1]); eq(r.action, 'self-hold'); ok(b.store.st.holds['payment:O'].until && b.store.st.holds['sales:O'].until);
  r = await me('stop old om'); ok(b.store.st.holds['payment:O'].stop); r = await me('unhold old om'); ok(!b.store.st.holds['payment:O']);
  r = await me('help'); ok(/follow up/.test(last()) && /mm 5000/.test(last()), last());
});
await t('photos in price order (cheapest first); you typing "Showing all models of gas stove 👇" in a customer chat sends them; a question or a payment talk does not', async () => {
  const b = await fetchStub(() => sBuild({}, sRows({ g2: { sale: 1000 } })));
  const book = b.agent.salesBook ? b.agent.salesBook() : null;
  let r = await fetchStub(() => b.agent.handleInbound({ phone: '919811100001', text: 'Showing all models of gas stove 👇', ts: b.clock.t, fromMe: true }));
  const cards = b.store.st.log.filter(e => e.phone === '919811100001' && e.kind === 'card').map(e => e.itemId); eq(cards, ['G2', 'G1'], 'cheapest first');
  const n = b.store.st.log.filter(e => e.kind === 'card').length;
  await fetchStub(() => b.agent.handleInbound({ phone: '919811100004', text: 'dekhiye gas stove ka payment kab tak', ts: b.clock.t, fromMe: true }));
  await fetchStub(() => b.agent.handleInbound({ phone: '919811100004', text: 'gas stove ki photo chahiye?', ts: b.clock.t, fromMe: true }));
  eq(b.store.st.log.filter(e => e.kind === 'card').length, n, 'nothing sent');
  await fetchStub(() => b.agent.handleInbound({ phone: '919811100004', text: '#cooker', ts: b.clock.t, fromMe: true })); eq(b.store.st.log.filter(e => e.phone === '919811100004' && e.kind === 'card').map(e => e.itemId), ['C1']);
});
await t('categories offered = categories with a ready product card (Spares with stock but no card is not offered)', async () => {
  const rf = () => { const r = sRows()(); r['data:items'].find(i => i.id === 'S1').waOn = false; return r; };
  const b = await fetchStub(() => sBuild({}, rf));
  await fetchStub(() => b.agent.handleInbound({ phone: '919811100001', text: 'kya kya hai', ts: b.clock.t }));
  const m = toP(b, '919811100001').at(-1).text; ok(/Hamare paas yeh sab hai/.test(m) && /cooker/i.test(m) && /gas stove/i.test(m), m); ok(!/spares/i.test(m), 'no Spares: ' + m);
});
await t('WhatsApp catalogue: ready cards become products (no rates), changes update, not-ready cards are removed; a cart from the catalogue is an order', async () => {
  let R = sRows()(); const b = await fetchStub(() => sBuild({ catalog: 1 }, () => structuredClone(R)));
  let r;   // the first tick already synced
  eq(b.transport.catalogOps.map(o => o.op).join(), 'create,create,create,create'); eq(b.transport.catalog.map(p => p.retailerId).sort(), ['C1', 'G1', 'G2', 'S1']);
  const g1 = b.transport.catalog.find(p => p.retailerId === 'G1'); eq(g1.name, 'Butterfly 2B Glass Top'); ok(/achha model/.test(g1.description) && /Rate aur order ke liye/.test(g1.description) && !/₹|2,?500/.test(g1.description), g1.description); ok(g1.image);
  eq((await b.agent.syncCatalog()).action, 'skip', 'not again within 15 minutes');
  b.clock.t += 16 * 60000; r = await fetchStub(() => b.agent.syncCatalog()); eq(r.changes, 0, 'nothing changed → nothing sent');
  // a description changes → that product is updated; G1 sold out → removed
  R['data:items'].find(i => i.id === 'G2').waDesc = 'Naya steel body'; R['data:items'].find(i => i.id === 'G1').stock = 0; await b.agent.refresh(true);
  const nOps = b.transport.catalogOps.length; b.clock.t += 16 * 60000; await fetchStub(() => b.agent.syncCatalog());
  eq(b.transport.catalogOps.slice(nOps).map(o => o.op + ':' + (o.retailerId || o.ids.length)), ['delete:1', 'update:G2']); ok(!b.transport.catalog.some(p => p.retailerId === 'G1'));
  // a product deleted on the phone comes back; the app sees the count and the link
  b.transport.catalog = b.transport.catalog.filter(p => p.retailerId !== 'C1'); b.clock.t += 16 * 60000; await fetchStub(() => b.agent.syncCatalog());
  ok(b.transport.catalog.some(p => p.retailerId === 'C1'), 'C1 added again');
  const v = b.agent.publicPlan().catalogue.wa; eq([v.on, v.count, v.pending, v.err], [true, 3, 0, null]); ok(/^https:\/\/wa\.me\/c\/\d+$/.test(v.link), v.link);
  // a cart sent from the catalogue: "order noted" to them, the order (with quantities) to you
  const pid = b.transport.catalog.find(p => p.retailerId === 'C1').id;
  r = await b.agent.handleInbound({ phone: '919811100004', text: 'jaldi bhejna', ts: b.clock.t, cart: { orderId: 'O1', count: 3, items: [{ productId: pid, name: 'x', qty: 3 }] } });
  eq(r.intent, 'order', JSON.stringify(r)); ok(/Order note kar liya/.test(toP(b, '919811100004').at(-1).text));
  const e = b.store.st.escalations.at(-1); ok(e.kind === 'order' && /Hawkins 5L Cooker × 3/.test(e.text) && /jaldi bhejna/.test(e.text), JSON.stringify(e));
  ok(b.transport.sent.some(m => m.phone === b.cfg.ownerPhone && /Hawkins 5L Cooker × 3/.test(m.text)), 'you are told');
  r = await b.agent.handleInbound({ phone: '919899999999', text: '', ts: b.clock.t + 1000, cart: { orderId: 'O2', count: 2, items: [] } });
  eq(r.action, 'lead-catalogue-order'); ok(b.transport.sent.some(m => /\+919899999999 \(not in your parties\)/.test(m.text) && /2 item/.test(m.text)));
  // switched off in Settings → no sync
  const off = await fetchStub(() => sBuild({ catalog: 0 })); off.clock.t += 16 * 60000; eq((await off.agent.syncCatalog()).action, 'skip');
});
await t('polls: no poll after a payment reminder; a tap works like typing; photos go as one album + "Aage kya karein?"; chats get WhatsApp Business labels', async () => {
  const b = await fetchStub(() => sBuild());
  await act(b, 'approve', null, null, TODAY);
  await fetchStub(async () => { for (let i = 0; i < 14; i++) { await b.agent.tick(); b.clock.t += 6 * 60000; } });
  ok(b.store.st.log.some(e => e.kind === 'payment' && e.phone === '919811100005'), 'the reminder itself');
  ok(!b.transport.polls.some(p => p.phone === '919811100005'), 'no poll after a payment reminder (owner does not want it): ' + JSON.stringify(b.transport.polls.map(p => p.phone)));
  let r = await b.agent.handleInbound({ phone: '919811100005', poll: { id: 'nope', option: 'x' }, ts: b.clock.t }); eq(r.action, 'poll-unknown');
  b.store.st.promises.D = TODAY;            // (a promise for the 'Promised' label below)
  // photos: one album, then the "what next" poll (no "more" when nothing is left)
  const nA = b.transport.albums.length, nP = b.transport.polls.length;
  r = await fetchStub(() => b.agent.handleInbound({ phone: '919811100001', text: 'gas stove dikhao', ts: b.clock.t }));
  eq(b.transport.albums.slice(nA), [{ phone: '919811100001', n: 2 }]); eq(b.store.st.log.filter(e => e.phone === '919811100001' && e.kind === 'card' && e.album).map(e => e.itemId), ['G1', 'G2']);
  const cp = b.transport.polls[nP]; eq([cp.phone, cp.name, cp.options], ['919811100001', 'Aage kya karein? 👇', ['🛒 Order dena hai', '📂 Dusri cheezein dikhaiye']]);
  b.clock.t += 120000; r = await b.agent.handleInbound({ phone: '919811100001', poll: { id: cp.id, option: '🛒 Order dena hai' }, ts: b.clock.t });
  eq(r.intent, 'order'); ok(b.store.st.escalations.some(e => e.kind === 'order' && e.phone === '919811100001'));
  b.clock.t += 120000; r = await b.agent.handleInbound({ phone: '919811100001', poll: { id: cp.id, option: '📂 Dusri cheezein dikhaiye' }, ts: b.clock.t }); eq(r.intent, 'categories');
  // labels: made once, put on chats the agent has talked in; a second run within 20 minutes does nothing
  b.clock.t += 21 * 60000; const lr = await b.agent.syncLabels(); ok(lr.changes > 0, JSON.stringify(lr));
  eq(Object.values(b.transport.labelsMade).sort(), ['90+ days', 'Lighter buyer', 'New lead', 'Payment due', 'Promised']);
  const idOf = n => Object.entries(b.transport.labelsMade).find(([, x]) => x === n)[0], on = ph => b.transport.labelOps.filter(o => o.phone === ph && o.on).map(o => b.transport.labelsMade[o.labelId]).sort();
  eq(on('919811100005'), ['Payment due', 'Promised']); ok(!b.transport.labelOps.some(o => o.phone === '919811100003' && /Payment/.test(b.transport.labelsMade[o.labelId])));
  eq((await b.agent.syncLabels()).action, 'skip');
  // the promise passes → "Promised" comes off
  b.store.st.promises.D = addDays(TODAY, -1); b.clock.t += 21 * 60000; await b.agent.syncLabels();
  ok(b.transport.labelOps.some(o => o.phone === '919811100005' && !o.on && o.labelId === idOf('Promised')), 'label removed');
  // switched off → nothing
  b.agent.applySettings({ limits: { polls: 0, albums: 0 } }); const n2 = b.transport.polls.length;
  await fetchStub(() => b.agent.handleInbound({ phone: '919811100004', text: 'gas stove dikhao', ts: b.clock.t })); eq(b.transport.polls.length, n2); ok(b.transport.sent.filter(m => m.phone === '919811100004' && m.image && !m.album).length >= 1);
});
await t('group names: Dispatch/Despatch, capitals, spaces and a trailing "Group" do not matter; two matches are refused', async () => {
  const { findGroup } = await import('../src/groupMatch.js');
  const L = [{ id: 'a', subject: 'Upkaran despatch' }, { id: 'b', subject: 'Family' }, { id: 'c', subject: 'Raipur Traders A' }, { id: 'd', subject: 'Raipur Traders B' }];
  for (const n of ['Upkaran Dispatch', 'upkaran despatch', 'Upkaran Dispatch Group', ' UPKARAN  DISPATCH ']) eq(findGroup(L, n).group?.id, 'a', n);
  eq(findGroup(L, 'Raipur Traders'), { group: null, many: true }); eq(findGroup(L, 'Nothing here'), { group: null, many: false }); eq(findGroup(L, '').group, null);
});
await t('a recommendation of 2–3 products goes as one album, the message (with every model and rate) under the photos', async () => {
  const rf = () => { const r = sRows()(); r['data:items'] = r['data:items'].map(i => i.id === 'G3' ? card('G3', 'Gas Stove', 'Sunflame 4B Brass', 4100) : i); return r; };
  const b = await fetchStub(() => sBuild({}, rf));
  const r = salesItems(b, 'R')[0]; eq(r.cand.tpl, 'recommend'); eq([r.cand.itemId, r.cand.more.map(m => m.itemId)], ['G2', ['G3']]);
  ok(/Hamare kuchh popular models jo aap order kar sakte hain/.test(r.text) && /1️⃣ \*Prestige 3B Steel\* — ₹3,200/.test(r.text) && /2️⃣ \*Sunflame 4B Brass\* — ₹4,100/.test(r.text), r.text);
  ok(checkDraft(r.text, { ...r.cand, balance: 0, bills: [] }).ok, 'both rates allowed');
  const pv = b.agent.publicPlan().days.flatMap(d => d.items).find(i => i.key === r.key); eq(pv.mediaMore, ['https://img.example/G3.jpg']);
  b.clock.t = TUE_11 + 7 * 864e5; await fetchStub(() => b.agent.refresh(true)); b.agent.calendar.rebuild(); await act(b, 'approve', null, null, addDays(TODAY, 7));
  await fetchStub(async () => { for (let i = 0; i < 14; i++) { await b.agent.tick(); b.clock.t += 6 * 60000; } });
  eq(b.transport.albums.filter(a => a.phone === '919811100001'), [{ phone: '919811100001', n: 2 }]);
  const al = b.transport.sent.filter(m => m.phone === '919811100001' && m.album); ok(/Hamare kuchh popular models jo aap order kar sakte hain/.test(al[0].text) && /Sunflame/.test(al[1].text), JSON.stringify(al.map(m => m.text)));
  ok(b.store.st.log.some(e => e.kind === 'sales' && e.phone === '919811100001' && e.itemId === 'G2' && e.status === 'sent'));
  ok(b.store.st.salesShown.R.G2 && b.store.st.salesShown.R.G3, 'both marked as shown');
  const b2 = await fetchStub(() => sBuild({ albums: 0 }, rf)); const r2 = salesItems(b2, 'R')[0]; eq([r2.cand.itemId, r2.cand.more], ['G2', undefined], 'albums off → one product'); ok(/Hamare kuchh popular models/.test(r2.text));
});
await t('no rates for Infrared / Lakdi Chulha / Lighter (rates keep changing): photos, recommendations and replies show none', async () => {
  const rf = () => { const r = sRows()(); r['data:items'].push(card('I1', 'Infrared', 'Infrared Cooker 2000W', 1800), card('LC', 'Lakdi Chulha', 'Lakdi Chulha Big', 900)); r['data:items'] = r['data:items'].map(i => i.id === 'L1' ? { ...i, waOn: true, photos: ['https://img.example/L1.jpg'] } : i); return r; };
  const b = await fetchStub(() => sBuild({}, rf)); const book = b.agent.salesBook ? b.agent.salesBook() : null;
  await fetchStub(() => b.agent.handleInbound({ phone: '919811100001', text: 'infrared dikhao', ts: b.clock.t }));
  const inf = b.transport.sent.filter(m => m.phone === '919811100001' && m.image).at(-1); ok(/Infrared Cooker/.test(inf.text) && !/₹|Rate/.test(inf.text), inf.text);
  b.clock.t += 3600e3; await fetchStub(() => b.agent.handleInbound({ phone: '919811100001', text: 'lighter ka rate', ts: b.clock.t }));
  const li = b.transport.sent.filter(m => m.phone === '919811100001' && m.image).at(-1); ok(/Lighter/.test(li.text) && !/₹|Rate/.test(li.text), li.text);
  b.clock.t += 3600e3; await fetchStub(() => b.agent.handleInbound({ phone: '919811100001', text: 'cooker dikhao', ts: b.clock.t }));
  ok(/Rate: ₹1,500/.test(b.transport.sent.filter(m => m.phone === '919811100001' && m.image).at(-1).text), 'other categories keep their rate');
  const s = sanitizeSales({ categories: [{ cat: 'Lighter', keywords: ['lighter'], noRates: true }, { cat: 'Gas Stove', keywords: ['gas'] }] }); eq(s.categories.map(c => !!c.noRates), [true, false]);
  eq(sanitizeSales(null).categories.filter(c => c.noRates).map(c => c.cat), ['Infrared', 'Lakdi Chulha', 'Lighter']);
});
const { buyerGroups, stripRates } = await import('../../src/agentRules.mjs');
await t('Status audiences: lighter buyers / other products, minus people you untick, plus numbers you add; daily captions without rates', async () => {
  const R = sRows()(), S = { parties: R['data:parties'], sales: R['data:sales'], items: R['data:items'] }, g = buyerGroups(S, { todayYmd: TODAY });
  const ctx = { groups: g, audiences: { lighter: { exclude: [], extra: [{ phone: '919700000001', name: 'New Shop' }] }, main: { exclude: ['919811100004'], extra: [] } } };
  eq(audienceParties(S.parties, { set: 'lighter' }, [], ctx).map(p => p.name), ['Lighter Kamal', 'New Shop']);
  const main = audienceParties(S.parties, { set: 'main' }, [], ctx).map(p => p.name); ok(!main.includes('Lighter Kamal') && !main.includes('Old Om') && main.includes('Regular Ramesh'), JSON.stringify(main));
  const b = await build({ cfg: cfgBase({ mode: 'live' }), rowsFn: sRows() }); b.agent.applySettings({ statusAudiences: ctx.audiences });
  const { cloud } = fakePosts([{ audience: { set: 'lighter' } }]); await b.agent.tickStatus(cloud, async () => okImg());
  eq(b.transport.statuses[0].jids.sort(), ['919700000001@s.whatsapp.net', '919811100002@s.whatsapp.net']);
  eq(stripRates('*GAS STOVE*\n🔥 Mini\n\n💰 Rate\n⚙️ Plating Top : ₹500/-\n⚙️ Brass Top : ₹550/-'), '*GAS STOVE*\n🔥 Mini\n\n⚙️ Plating Top\n⚙️ Brass Top');
  eq(stripRates('🔥 2 Burner\n💰 Rate: ₹725/-'), '🔥 2 Burner'); eq(stripRates('✨ Cookstar\n1️⃣ 2L – 💰 ₹475/-'), '✨ Cookstar\n1️⃣ 2L');
});
await t('a Sales Order made in the app goes to the dispatch group once; existing orders are not re-sent; a missing group is reported to you', async () => {
  let orders = [{ id: 'O0', date: TODAY, partyId: 'R', partyName: 'Regular Ramesh', items: [{ itemId: 'G1', itemName: 'Butterfly', qty: 1, rate: 2400 }], total: 2400, status: 'pending', createdAt: new Date(TUE_11 - 3600e3).toISOString() }];
  const b = await build({ cfg: cfgBase({ ...SP, dayPlan: true }), rowsFn: orderRows(() => orders) }); await b.agent.tick();
  b.agent.applySettings({ orderAlerts: { groups: ['Upkaran Dispatch Group', 'Old Group'], phones: ['9329102358'] } });
  await b.agent.ordersChanged(); eq(b.transport.sent.filter(m => /DISPATCH ORDER/.test(m.text)).length, 0, 'orders already there are not sent');
  orders = [{ id: 'O1', date: TODAY, partyId: 'O', partyName: 'Old Om', transport: 'Shree', items: [{ itemId: 'C1', itemName: 'Hawkins 5L', dispatchName: 'HK 5L', qty: 3, rate: 1500, amount: 4500 }], total: 4500, status: 'pending', createdAt: new Date(TUE_11).toISOString() }, ...orders];
  await b.agent.ordersChanged(); await b.agent.ordersChanged();
  const d = b.transport.sent.filter(m => /DISPATCH ORDER/.test(m.text)); eq(d.length, 2, 'group + number, once'); ok(/• HK 5L x 3 pcs @ ₹1,500 = ₹4,500/.test(d[0].text) && /\*Transport:\* Shree/.test(d[0].text), d[0].text);
  ok(b.transport.sent.some(m => m.phone === b.cfg.ownerPhone && /not in a group called "Old Group"/.test(m.text)), 'you are told the group is missing');
});
await t('a dispatch order is kept and sent later when WhatsApp is still connecting (not dropped)', async () => {
  let orders = [];
  const b = await build({ cfg: cfgBase({ ...SP, dayPlan: true }), rowsFn: orderRows(() => orders) }); await b.agent.tick();
  b.agent.applySettings({ orderAlerts: { groups: ['Upkaran Dispatch Group'], phones: ['9329102358'] } });
  orders = [{ id: 'O9', date: TODAY, partyId: 'O', partyName: 'Old Om', items: [{ itemId: 'C1', itemName: 'Hawkins 5L', dispatchName: 'HK 5L', qty: 3, rate: 1500, amount: 4500 }], total: 4500, status: 'pending', createdAt: new Date(TUE_11).toISOString() }];
  let down = true; const real = b.transport.sendToGroup.bind(b.transport); b.transport.sendToGroup = async (n, t) => { if (down) throw new Error('WhatsApp is not connected'); return real(n, t); };
  await b.agent.ordersChanged(); eq(b.transport.sent.filter(m => /DISPATCH ORDER/.test(m.text)).length, 0, 'nothing could be sent yet');
  ok(b.store.st.orderQueue.length === 1, 'the order is still waiting'); ok(!b.transport.sent.some(m => /Could not send the order/.test(m.text || '')), 'no false alarm');
  down = false; await b.agent.ordersChanged();
  eq(b.transport.sent.filter(m => /DISPATCH ORDER/.test(m.text)).length, 2, 'group + number once connected'); eq(b.store.st.orderQueue.length, 0);
});
await t('sales results: messages that led to a sale within 14 days, by message type and category', async () => {
  let extra = []; const rf = () => sRows({ sales: extra })(); const b = await fetchStub(() => sBuild({}, rf));
  await act(b, 'approve', null, null, TODAY); await fetchStub(async () => { for (let i = 0; i < 10; i++) { await b.agent.tick(); b.clock.t += 6 * 60000; } });
  ok(b.store.st.log.some(e => e.kind === 'sales' && e.partyId === 'K'), 'K got the lighter message');
  extra = [sl('k2', 'K', -2, 'L1', 'Lighter', 2600, 3)]; await b.agent.refresh(true); b.clock.t += 3 * 864e5;
  const rep = b.agent.publicPlan().salesReport; const lt = rep.byTpl.find(x => x.key === 'lighter'); eq(lt.ordered, 1); eq(lt.value, 7800); ok(rep.total.sent >= 2);
});

// ── slow first week, daily mix, priority order
await t('slow first week: the day-1 limit holds for rampHoldDays, then grows by rampStep to the ceiling', async () => {
  const cfg = cfgBase({ maxNewPerDay: 45, rampStart: 10, rampStep: 5, rampHoldDays: 7 }), st = { firstOutreachYmd: TODAY, log: [] };
  eq([0, 3, 6, 7, 8, 12, 13, 20].map(n => dailyLimit(cfg, st, Date.parse(addDays(TODAY, n) + 'T05:30:00Z'))), [10, 10, 10, 15, 20, 40, 45, 45]);
  eq(dailyLimit(cfg, { log: [] }, TUE_11), 10, 'nothing sent yet');
  const p = await xProject(xRows(), xSt(), { maxNewPerDay: 45, rampStart: 10, rampStep: 5, rampHoldDays: 7 });
  eq(p.days.slice(0, 9).map(d => d.limit), [10, 10, 10, 10, 10, 10, 10, 15, 20], 'the week counts from the first sending day');
  eq(dailyLimit(cfgBase({ maxNewPerDay: 45, rampStart: 10, rampStep: 5, rampHoldDays: 0 }), st, Date.parse(addDays(TODAY, 1) + 'T05:30:00Z')), 15, 'no hold: grows from day 2');
  const one = cfgBase({ maxNewPerDay: 45, rampStart: 10, rampStep: 5, rampHoldDays: 1 }); eq([0, 1, 2, 6, 7, 20].map(d => dailyLimit(one, st, Date.parse(addDays(TODAY, d) + 'T05:30:00Z'))).join(','), '10,15,20,40,45,45', 'owner: 10 on day 1, then +5 a day to 45');
});
const mixRows = (paidRecently = false) => () => {
  const parties = [], sales = [], payments = [];
  for (let i = 1; i <= 6; i++) {
    parties.push({ id: 'P' + i, name: 'Pay ' + i, type: 'customer', phone: '98300000' + (10 + i), ob: 0, credit: 30 }); sales.push({ id: 'ps' + i, partyId: 'P' + i, date: addDays(TODAY, -40), total: 5000 + i * 1000, items: [{ itemName: 'W', qty: 1 }] });
    parties.push({ id: 'S' + i, name: 'Shop ' + i, type: 'customer', phone: '98400000' + (10 + i), ob: 0, credit: 30 }); sales.push({ id: 'ss' + i, partyId: 'S' + i, date: addDays(TODAY, -40), total: 1000, items: [{ itemName: 'W', qty: 1 }] });
    payments.push({ id: 'sp' + i, partyId: 'S' + i, date: addDays(TODAY, paidRecently && i === 1 ? -1 : -35), amount: 1000 });
  }
  return { 'data:parties': parties, 'data:sales': sales, 'data:payments': payments, 'data:followups': [], 'data:txns': [] };
};
await t('daily mix: 40% sales → payment, payment, sales, payment, sales; a side with nobody due gives its slots to the other', async () => {
  const kinds = async over => (await xProject(mixRows(), xSt(), { maxNewPerDay: 10, rampStart: 10, ...over })).days[0].items.map(i => i.kind[0].toUpperCase()).join('');
  eq(await kinds({ salesSharePct: 40 }), 'PPSPSPPSPS');
  eq(await kinds({ salesSharePct: 0 }), 'PPPPPPSSSS', 'payment first, then sales fill what is left');
  eq(await kinds({ salesSharePct: 50 }), 'PSPSPSPSPS');
});
await t('sales check-in waits 3 days after a payment (the thank-you goes first)', async () => {
  const p = await xProject(mixRows(true), xSt(), { maxNewPerDay: 20, rampStart: 20, salesSharePct: 40 });
  eq(placements(p, 'S1', 'sales')[0], addDays(TODAY, 2)); eq(placements(p, 'S2', 'sales')[0], TODAY);
});
await t('payment priority: promise day first; fresh overdue money before 90+ days; no-reply customers after those who answer', async () => {
  const rf = () => ({
    'data:parties': ['A', 'B', 'C', 'E'].map((id, i) => ({ id, name: { A: 'Fresh Arun', B: 'Old Bablu', C: 'Silent Chetan', E: 'Promise Elan' }[id], type: 'customer', phone: '98500000' + (10 + i), ob: 0, credit: 30 })),
    'data:sales': [['A', 40, 10000], ['B', 120, 10000], ['C', 40, 10000], ['E', 40, 1000]].map(([pid, ago, total]) => ({ id: 's' + pid, partyId: pid, date: addDays(TODAY, -ago), total, items: [{ itemName: 'W', qty: 1 }] })),
    'data:payments': [], 'data:followups': [], 'data:txns': [] });
  const st = xSt({ unanswered: { '919850000012': 4 }, promises: { E: TODAY } });
  const p = await xProject(rf, st, { maxNewPerDay: 4, rampStart: 4, salesSharePct: 0 });
  eq(p.days[0].items.map(i => i.name), ['Promise Elan', 'Fresh Arun', 'Old Bablu', 'Silent Chetan']);
  const p2 = await xProject(rf, st, { maxNewPerDay: 1, rampStart: 1, salesSharePct: 0 });
  const firstDay = pid => placements(p2, pid)[0]; ok(firstDay('C') <= addDays(TODAY, 12), 'whoever waits climbs up: Silent Chetan gets a turn within 12 days, got ' + firstDay('C'));
});
await t('sales priority: lighter customers, then lapsed (under 90 days before 90+), introductions last', async () => {
  const b = await sBuild({ maxNewPerDay: 4, rampStart: 4, salesSharePct: 100 });
  eq(calDay(b).items.filter(i => i.kind === 'sales').map(i => i.name), ['Lighter Kamal', 'Old Om', 'Winback Wasim', 'New Naresh']);
});

// ── variant groups
const grpRows = () => { const r = sRows({ sales: [sl('o2', 'O', 40, 'SR3', '3ltr Sunrise Handi', 650)] })();
  const g = { waGroup: 'Sunrise Pressure Cooker' };
  r['data:items'].push(card('SR2', 'Pressure Cooker', '2ltr Sunrise Chiku', 500, { ...g, waDesc: 'ISI mark, 5 saal guarantee' }), card('SR3', 'Pressure Cooker', '3ltr Sunrise Handi', 675, { ...g, waOn: false, photos: [], stock: 9 }),
    card('SR5', 'Pressure Cooker', '5ltr Sunrise Chiku Induction', 830, { ...g, waOn: false, photos: [], stock: 0 }));
  return r; };
await t('variant groups: one card for the group — one photo, every variant in stock with the customer\'s own rate', async () => {
  const b = await sBuild({}, grpRows); const ph = '919811100004', inb = text => fetchStub(() => b.agent.handleInbound({ phone: ph, text, ts: b.clock.t }));
  let r = await inb('sunrise cooker 3 ltr'); eq(r.intent, 'product'); let imgs = toP(b, ph).filter(x => x.image);
  eq(imgs.length, 1, 'one photo for the whole group'); const c = imgs[0].text;
  ok(/\*Sunrise Pressure Cooker\*/.test(c) && /ISI mark/.test(c), c); ok(/2 ltr Chiku – ₹500/.test(c) && /3 ltr Handi – ₹650/.test(c), 'list rate, and his own last rate: ' + c); ok(!/5 ltr/.test(c), 'out of stock variant left out');
  r = await inb('cooker dikhao'); eq(r.intent, 'category'); imgs = toP(b, ph).filter(x => x.image); ok(imgs.length === 2 && /Hawkins/.test(imgs[1].text), 'the group already shown is not sent again: ' + imgs.map(x => x.text.split('\n')[0]).join());
});
await t('variant groups: bought any variant = bought the group (not recommended again); new numbers see the sizes without rates', async () => {
  const erp = await loadErp(grpRows()), cfg = cfgBase(SP), book = createSalesBook({ erp, cfg, sales: sanitizeSales({}), todayYmd: TODAY });
  const grp = book.cardsIn('Pressure Cooker').find(x => x.group); ok(grp && grp.id === 'g:sunrise-pressure-cooker', 'group card ready via its main item');
  const om = book.profile(erp.state.parties.find(p => p.id === 'O')); ok(book.bought(om, grp), 'Om bought the 3 ltr'); ok(!book.recommendFor(om, new Set([])) || book.recommendFor(om).id !== grp.id);
  const ram = book.profile(erp.state.parties.find(p => p.id === 'R')); ok(!book.bought(ram, grp));
  const t0 = book.cardText(grp, null); ok(/• 2 ltr Chiku\n• 3 ltr Handi/.test(t0) && !/₹/.test(t0), t0);
  eq(book.ratesOf(book.rateFor(om, grp)), [500, 650]);
});

// ── 7 Dec round: "paid" → you are asked to record it, thank-you ask + offer, 90+ series, sign-off, extra numbers, hot buyers
await t('a customer says "paid" with an amount: you are asked to record it; ok saves; a corrected line replaces the proposal', async () => {
  const rows = xRows({ payments: [{ id: 'p0', partyId: 'X', date: addDays(TODAY, -40), amount: 500, account: 'mm' }] })();
  const writes = []; const erpWriter = { update: async (key, change) => { const next = change(rows[key] || []); if (!next) return false; rows[key] = next; writes.push(key); return true; }, addOrder: async () => true };
  const b = await fetchStub(() => build({ cfg: cfgBase({ ...NEW_PACE, dayPlan: true }), rowsFn: () => rows, erpWriter })); await fetchStub(() => b.agent.tick());
  const own = b.cfg.ownerPhone, mine = () => b.transport.sent.filter(m => m.phone === own), me = text => fetchStub(() => b.agent.handleInbound({ phone: own, text, ts: b.clock.t, fromMe: true, selfChat: true }));
  await fetchStub(() => b.agent.handleInbound({ phone: ph9, text: '4000 ka payment kar diya', ts: b.clock.t }));
  const ask = mine().find(m => /record it\?/.test(m.text)); ok(ask, 'asked: ' + mine().map(m => m.text).join(' | '));
  ok(/\*₹4,000\* recvd from \*Xena Steel\* in \*MM \(Mahamaya\)\*/.test(ask.text) && /Balance now ₹9,500 → after ₹5,500/.test(ask.text) && /e\.g\. \*4000 recvd from xena steel in cash\*/.test(ask.text), ask.text);
  eq(writes.filter(k => k !== 'data:followups').length, 0, 'no payment saved before your ok (the reply itself is noted in the follow-ups)');
  let r = await me('4000 recvd from xena steel in cash'); eq(r.action, 'self-pay-check'); ok(/in \*Cash\*|into \*Cash\*/.test(mine().at(-1).text), mine().at(-1).text);
  r = await me('ok'); eq(r.action, 'self-pay-saved'); const pm = rows['data:payments'][0]; eq([pm.partyId, pm.amount, pm.account], ['X', 4000, 'cash']);
  const before = mine().length; await fetchStub(() => b.agent.handleInbound({ phone: ph9, text: 'bhej diya 4000', ts: b.clock.t + 1000 }));
  ok(!mine().slice(before).some(m => /record it\?/.test(m.text)), 'not asked again for something already recorded or asked in the last hours');
});
await t('screenshot amounts: the ₹ sign read as a digit is corrected against what they owe; nothing is guessed without a number', async () => {
  const { amountFromText, pickAmount } = await import('../src/ocr.js');
  eq(pickAmount(amountFromText('Payment Successful\n317,000\nPaid to SHREE BAJRANG'), 18600), 17000); eq(pickAmount(amountFromText('₹ 4,500.00 paid'), 9000), 4500);
  eq(pickAmount(amountFromText('Rs. 12,000 sent to X'), 9000), null, 'more than they owe: not proposed'); eq(amountFromText('Thank you for banking with us'), null);
});
await t('thank-you: asks for the rest; paid half or more → a second message with their regular items and the way to explore; less → no sales talk', async () => {
  const mk = async (amt) => { let payments = []; const sales = [{ id: 'x0', partyId: 'X', date: addDays(TODAY, -120), total: 3000, items: [{ itemName: 'Kadhai', qty: 3 }] }, { id: 'x2', partyId: 'X', date: addDays(TODAY, -60), total: 3000, items: [{ itemName: 'Kadhai', qty: 3 }] }];
    const b = await planBuild({ ...NEW_PACE, thankYou: 1 }, () => xRows({ payments, sales })()); await b.agent.tick();
    payments = [{ id: 'p1', partyId: 'X', date: TODAY, amount: amt }]; await b.agent.refresh(true); b.clock.t += 21 * 60000; await b.agent.tick(); b.clock.t += 5 * 60000; await b.agent.tick(); return b; };
  const half = await mk(8000), th = toX(half).find(m => /payment mil gaya/.test(m.text)); ok(th && /Baaki amount bhi dekh ke thoda jaldi kara dijiyega plz\. Funds ki zaroorat hai/.test(th.text) && !/Pratik, Upkaran/.test(th.text), th && th.text);
  const offer = toX(half).filter(m => /Namaste Bhaiya/.test(m.text) && /naam likhiye: /.test(m.text)); eq(offer.length, 1, toX(half).map(m => m.text).join('\n---\n')); ok(/Agla order|regular items/.test(offer[0].text), offer[0].text);
  const low = await mk(2000); eq(toX(low).filter(m => /payment mil gaya/.test(m.text)).length, 1); eq(toX(low).filter(m => /naam likhiye: /.test(m.text)).length, 0, 'under half: no offer');
  const full = await mk(16000); ok(!/Funds ki zaroorat/.test(toX(full).find(m => /payment mil gaya/.test(m.text)).text), 'nothing left to ask for'); eq(toX(full).filter(m => /naam likhiye: /.test(m.text)).length, 1, 'paid in full → offer');
});
await t('payment pace: weekly from a month, every 2nd day from 90 days; the 90+ series builds step by step and carries no product lines', async () => {
  const { payStage } = await import('../src/variants.js'); const c = loadConfig({}); eq([10, 29, 30, 89, 90].map(a => payStage(a, c)), ['early', 'early', 'weekly', 'weekly', 'frequent']); eq([c.payWeeklyFromDays, c.payWeeklyGapDays, c.payFrequentGapDays], [30, 7, 2]);
  const b = await fetchStub(() => sBuild()); const d = b.agent.calendar.view.days.flatMap(x => x.items).find(i => i.partyId === 'D' && i.kind === 'payment');
  const seq = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => b.brain.templateOutreach({ ...d.cand, stage: 'frequent', round: i + 1, frRound: i }));
  eq(new Set(seq.slice(0, 8)).size, 8, 'eight different messages'); ok(seq.every(x => /^(Namaste Bhaiya|Bhaiya namaste) 🙏/.test(x)), 'always polite'); ok(seq.every(x => !/Hamare products dekhne|Pratik, Upkaran/.test(x)));
  ok(seq.every((x, i) => i === 0 || x !== seq[i - 1]) && seq.every(x => !HARSH.test(x)), 'never the same twice in a row, never harsh');
});
await t('sign-off: none for existing customers (also in wording saved earlier); "-Pratik Agrawal, Upkaran- Raipur" for introductions and new numbers', async () => {
  const b = await fetchStub(() => sBuild()); const n = salesItems(b, 'N')[0]; ok(/-Pratik Agrawal, Upkaran- Raipur$/.test(n.text) && !/— Pratik/.test(n.text), n.text);
  eq(salesItems(b, 'O')[0].text.includes('Pratik, Upkaran'), false);
  let sales = []; const c = await planBuild({ ...NEW_PACE, dispatchMsg: 1, thankYou: 0 }, () => xRows({ sales })()); await c.agent.tick();
  c.agent.applySettings({ ...sanitizeSettings({}), sales: { templates: { dispatch: 'Namaste Bhaiya 🙏 Maal dispatch ho gaya:\n{items}\n— Pratik, Upkaran' } } });
  sales = [{ id: 's1', partyId: 'X', date: TODAY, total: 500, items: [{ itemName: 'Tawa', qty: 5 }] }]; await c.agent.refresh(true); c.clock.t += 16 * 60000; await c.agent.tick();
  const d = toX(c).find(m => /dispatch ho gaya/.test(m.text)); ok(d && !/Pratik, Upkaran/.test(d.text), d && d.text);
});
await t('two numbers for one customer: messages go to both, a reply from either is the same customer', async () => {
  let payments = []; const rf = () => { const r = xRows({ payments })(); r['data:parties'][0].phone2 = '9876500000, 98765 00001'; return r; };
  const b = await planBuild({ ...NEW_PACE, thankYou: 1 }, rf); await b.agent.tick(); payments = [{ id: 'p1', partyId: 'X', date: TODAY, amount: 4000 }]; await b.agent.refresh(true); b.clock.t += 21 * 60000; await b.agent.tick();
  for (const ph of ['919877777777', '919876500000', '919876500001']) ok(b.transport.sent.some(m => m.phone === ph && /payment mil gaya/.test(m.text)), 'sent to ' + ph);
  eq(b.store.st.log.filter(e => e.kind === 'thanks').length, 1, 'one thank-you; the copies are logged apart'); eq(b.store.st.log.filter(e => e.kind === 'alt').length, 2);
  const r = await b.agent.handleInbound({ phone: '919876500000', text: 'abhi paise nahi hain bhaiya', ts: b.clock.t + 1000 }); ok(!/^lead/.test(r.action) && !b.store.st.leads?.['919876500000'], 'known, not a new lead: ' + JSON.stringify(r));
});
await t('hot buyers: lakdi chulha customers get their own 15-day message and go first', async () => {
  const lk = card('LK', 'Lakdi Chulha', 'Lakdi Chulha Big', 2000, { waOn: false, photos: [] }); const rf = () => { const r = sRows({ sales: [sl('lk1', 'O', 20, 'LK', 'Lakdi Chulha Big', 2000)] })(); r['data:items'].push(lk); return r; };
  const b = await fetchStub(() => sBuild({}, rf)); const o = salesItems(b, 'O')[0]; eq(o.cand.tpl, 'lakdi'); ok(/Lakdi chulha mein koi requirement\?\n([^\n]*ka season hai[^\n]*\n)?Kitne pc bhej dein\?$/.test(o.text), o.text); ok(/Lakdi chulha customer/.test(o.originLabel), o.originLabel);
  const today = calDay(b).items.filter(i => i.kind === 'sales').map(i => i.partyId); ok(today.indexOf('O') >= 0 && today.indexOf('O') <= today.indexOf('R') || today.indexOf('R') < 0, 'hot buyers ahead: ' + today);
});
await t('status stickers: Lighter → Huge Demand, 2B mini body 1.8kg → Best Seller, VS2 → Most Popular, Lava → Premium Quality; the label is drawn on the photo', async () => {
  const { stickerFor, DEFAULT_STICKERS, sanitizeStickers } = await import('../../src/agentRules.mjs'), S = sanitizeStickers(undefined);
  eq(S.length, 4); eq(DEFAULT_STICKERS.length, 4);
  eq(stickerFor(S, ['Gas Lighter', 'Lighter']).text, 'Huge Demand'); eq(stickerFor(S, ['2B Mini Body 1.8 Kg', 'Gas Stove']).text, 'Best Seller'); eq(stickerFor(S, ['Surya VS2 Glass Top']).text, 'Most Popular');
  eq(stickerFor(S, ['*GAS STOVE Steel*', 'Lava Burner Series']).text, 'Premium Quality'); eq(stickerFor(S, ['Prestige 3B Steel']), null, 'no match, no sticker'); eq(stickerFor(S, ['2B Mini Body 2.2kg']), null, 'all the words must be there');
  const sharp = (await import('sharp')).default, base = await sharp({ create: { width: 600, height: 600, channels: 3, background: '#eee' } }).jpeg().toBuffer();
  const { addSticker } = await import('../src/stickers.js'), out = await addSticker(base, { text: 'Huge Demand', color: '#d32f2f' });
  const px = await sharp(out).extract({ left: 34, top: 44, width: 4, height: 4 }).raw().toBuffer(); ok(px[0] > 150 && px[1] < 90, 'red label in the corner: ' + [...px.slice(0, 3)]);
});
await t('lakdi chulha is pushed: first in every category list (with its demand tag) and the first suggestion, even to "kaafi din ho gaye" customers', async () => {
  const lk = card('LK', 'Lakdi Chulha', 'Jeevan Sigdi', 2000, {}); const rf = () => { const r = sRows()(); r['data:items'].push(lk); return r; };
  const b = await fetchStub(() => sBuild({}, rf)); const o = salesItems(b, 'O')[0];
  ok(/\n🪵 Lakdi Chulha — abhi demand zyada hai 🔥\n/.test(o.text) && o.text.indexOf('Lakdi Chulha') < o.text.indexOf('Gas Stove'), o.text);
  const erp = await loadErp(rf()), book = createSalesBook({ erp, cfg: cfgBase(SP), sales: sanitizeSales({}), todayYmd: TODAY });
  eq(book.recommendFor(book.profile(erp.state.parties.find(p => p.id === 'R')), new Set()).id, 'LK', 'a regular gas-stove buyer is suggested the lakdi chulha first');
});

await t('customer standing: big buyers get patience and sales, small late payers get recovery, small amounts get light sales', async () => {
  const { createStanding } = await import('../src/standing.js'), day = realDay;
  const r = { 'data:parties': ['KEY', 'REG', 'SML', 'TINY'].map(id => ({ id, name: id, type: 'customer', phone: '', ob: 0, credit: 30 })), 'data:sales': [], 'data:payments': [], 'data:followups': [] };
  const sale = (id, d, total) => r['data:sales'].push({ id: 's' + r['data:sales'].length, partyId: id, date: day(d), total, items: [{ itemName: 'X', qty: 1 }] });
  for (let i = 0; i < 8; i++) sale('KEY', 20 + i * 40, 25000);   // 200k a year, one 25k bill 20 days old
  r['data:payments'].push({ id: 'k1', partyId: 'KEY', date: day(10), amount: 175000 });
  sale('SML', 80, 9000); sale('SML', 200, 8000); sale('TINY', 70, 2500);
  const e = await loadErp(r), sd = createStanding({ erp: e, cfg: cfgBase(), st: {}, todayYmd: realDay(0) }), by = id => sd.of(e.state.parties.find(p => p.id === id));
  const k = by('KEY'); eq(k.value, 'key'); eq(k.stance, 'cooperative'); eq(k.salesMode, 'push'); ok(k.gapNew >= k.gapNow, 'patient with a key buyer');
  const s = by('SML'); eq(s.value, 'small'); eq(s.stance, 'recovery'); eq(s.salesMode, 'none'); ok(s.gapNew <= s.gapNow, 'chases a small late payer at least as often');
  const tn = by('TINY'); eq(tn.stance, 'light-sales'); eq(tn.salesMode, 'light');
  const st2 = createStanding({ erp: e, cfg: cfgBase(), st: { unanswered: {} }, todayYmd: realDay(0) });
  ok(st2.of(e.state.parties.find(p => p.id === 'SML')).reason.length > 5, 'there is always a reason');
});

await t('recovery / sales rules: a key buyer is chased gently (every 10 days) and still gets sales while overdue; a small late payer is chased faster and gets no sales — unless they reply', async () => {
  const big = []; for (let i = 0; i < 8; i++) big.push({ id: 'bk' + i, partyId: 'X', date: addDays(TODAY, -(60 + i * 30)), total: 25000, items: [{ itemName: 'Kadhai', qty: 10 }] });
  const keyRows = xRows({ age: 70, sales: big, payments: [{ id: 'kp', partyId: 'X', date: addDays(TODAY, -40), amount: 175000 }] });
  const p = await xProject(keyRows, xSt(), { standingOn: 1, afterPaymentDays: 0 }), ds = placements(p);
  ok(ds.length >= 2 && Math.round((Date.parse(ds[1]) - Date.parse(ds[0])) / 864e5) >= 10, 'key buyer: gaps of 10+ days: ' + ds.slice(0, 4));
  const first = p.days.find(d => d.day === ds[0]).items.find(i => i.partyId === 'X' && i.kind === 'payment'); eq(first.cand.stance, 'cooperative'); eq(first.cand.tone, 'gentle');
  ok(placements(p, 'X', 'sales').length > 0, 'a key buyer still gets sales check-ins while a bill is overdue');
  const smallRows = xRows({ age: 100, payments: [] }), q = await xProject(smallRows, xSt(), { standingOn: 1, afterPaymentDays: 0 }), qs = placements(q);
  ok(qs.length >= 3 && Math.round((Date.parse(qs[1]) - Date.parse(qs[0])) / 864e5) <= 2, 'small late payer: every 2 days at 90+');
  eq(placements(q, 'X', 'sales').length, 0, 'no sales for a small late payer');
  const rep = xSt({ log: [{ ts: Date.parse(TODAY + 'T05:00:00Z') - 5 * 864e5, phone: '919877777777', dir: 'in', text: 'dekhte hain' }] });
  const r = await xProject(xRows({ age: 70, payments: [] }), rep, { standingOn: 1, afterPaymentDays: 0, chatQuietDays: 0 }); ok(placements(r, 'X', 'sales').length > 0, 'a customer who replies keeps a little sales');
  const r100 = await xProject(smallRows, rep, { standingOn: 1, afterPaymentDays: 0, chatQuietDays: 0 }); eq(placements(r100, 'X', 'sales').length, 0, 'but not when the money is 90+ days old, even if they reply');
});

await t('sales desk: enquiries are logged, converted when ordered, open then lost otherwise; what was asked for is suggested first; regulars get a next-order date', async () => {
  const { createSalesDesk, recordEnquiry } = await import('../src/salesDesk.js');
  const lk = card('LK', 'Lakdi Chulha', 'Jeevan Sigdi', 2000, {}); const rf = () => { const r = sRows()(); r['data:items'].push(lk); return r; };
  const erp = await loadErp(rf()), st = { enquiries: [] };
  const p = erp.state.parties.find(x => x.id === 'R'); ok(p, 'party R');
  recordEnquiry(st, { ts: 1, ymd: addDays(TODAY, -5), phone: '1', partyId: 'R', name: p.name, kind: 'product', itemIds: ['LK'], cat: 'Lakdi Chulha', text: 'lakdi chulha' });
  recordEnquiry(st, { ts: 2, ymd: addDays(TODAY, -5), phone: '1', partyId: 'R', name: p.name, kind: 'product', itemIds: ['LK'], cat: 'Lakdi Chulha', text: 'lakdi chulha' }); eq(st.enquiries.length, 1, 'same ask on the same day is one'); eq(st.enquiries[0].n, 2);
  recordEnquiry(st, { ts: 3, ymd: addDays(TODAY, -40), phone: '1', partyId: 'R', name: p.name, kind: 'category', cat: 'Cooker', text: 'cooker' });
  let book = createSalesBook({ erp, cfg: cfgBase(SP), sales: sanitizeSales({}), todayYmd: TODAY, enquiries: st.enquiries });
  let v = createSalesDesk({ erp, st, book, cfg: cfgBase(SP), todayYmd: TODAY }).view();
  eq(v.enquiries.open.length, 1); eq(v.enquiries.open[0].what.includes('Jeevan') || v.enquiries.open[0].what.length > 0, true); eq(v.enquiries.lost.length, 1, 'the 40-day-old one never converted');
  eq(v.customers.interested.length, 1);
  eq(book.recommendFor(book.profile(p), new Set()).id, 'LK', 'asked for the lakdi chulha → suggested first');
  const st2 = { enquiries: [{ ts: 1, ymd: addDays(TODAY, -5), key: 'k', phone: '1', partyId: 'R', name: 'R', kind: 'product', itemIds: ['LK'], cat: 'Lakdi Chulha', text: '', n: 1 }] };
  const r2 = rf(); r2['data:sales'].push({ id: 'cv', partyId: 'R', date: addDays(TODAY, -2), total: 2000, items: [{ itemId: 'LK', itemName: 'Jeevan Sigdi', qty: 1, rate: 2000 }] });
  const erp2 = await loadErp(r2); v = createSalesDesk({ erp: erp2, st: st2, book: createSalesBook({ erp: erp2, cfg: cfgBase(SP), sales: sanitizeSales({}), todayYmd: TODAY }), cfg: cfgBase(SP), todayYmd: TODAY }).view();
  eq(v.enquiries.converted, 1, 'ordered it two days later → converted'); eq(v.enquiries.open.length, 0);
  ok(Array.isArray(v.margins.top) && Array.isArray(v.customers.due), 'margin and next-order lists exist');
});

await t('replies are written into the ERP follow-up history: a promise stays open on its date, other replies are information only, thanks/ok are not noted, no duplicates', async () => {
  const rows = xRows()(); const erpWriter = { update: async (key, change) => { const next = change(rows[key] || []); if (!next) return false; rows[key] = next; return true; }, addOrder: async () => true };
  const b = await fetchStub(() => build({ cfg: cfgBase({ ...NEW_PACE, dayPlan: true }), rowsFn: () => rows, erpWriter })); await fetchStub(() => b.agent.tick());
  const say = (text, dt = 0) => fetchStub(() => b.agent.handleInbound({ phone: ph9, text, ts: b.clock.t + dt }));
  await say('20 tareekh ko dunga'); const fu = () => (rows['data:followups'] || []).filter(f => f.via === 'whatsapp-reply');
  eq(fu().length, 1); eq(fu()[0].partyId, 'X'); eq(fu()[0].status, 'open'); ok(/^Promised /.test(fu()[0].label) && fu()[0].followUpDate && /20 tareekh ko dunga/.test(fu()[0].response), JSON.stringify(fu()[0]));
  await say('20 tareekh ko dunga', 90000); eq(fu().length, 1, 'the same words the same day: one note');
  await say('thanks bhaiya', 200000); await say('ok', 300000); eq(fu().length, 1, 'thanks / ok are not noted');
  await say('bill me rate galat hai, ye maal wapas karna hai', 400000); const last = fu()[0]; ok(fu().length === 2 && last.status === 'done' && last.followUpDate === null, JSON.stringify(fu().map(f => [f.label, f.status])));
});

await t('quiet entries: sales and payments written up during a quiet window are never messaged, also not later; entries after it are', async () => {
  let payments = [], sales = []; const b = await planBuild({ ...NEW_PACE, thankYou: 1, dispatchMsg: 1 }, () => xRows({ payments, sales })()); await b.agent.tick();
  b.store.st.quietEntries = { from: b.clock.t - 1000, until: b.clock.t + 3600000 };
  payments = [{ id: 'q1', partyId: 'X', date: addDays(TODAY, -1), amount: 4000 }]; sales = [{ id: 'qs', partyId: 'X', date: addDays(TODAY, -1), total: 500, items: [{ itemName: 'Tawa', qty: 5 }] }];
  await b.agent.refresh(true); const n = toX(b).length; b.clock.t += 2 * 3600000; await b.agent.refresh(true); await b.agent.tick(); b.clock.t += 21 * 60000; await b.agent.tick();
  ok(!toX(b).slice(n).some(m => /payment mil gaya|dispatch ho gaya/.test(m.text)), toX(b).slice(n).map(m => m.text).join(' | '));
  payments = [...payments, { id: 'q2', partyId: 'X', date: TODAY, amount: 1000 }]; await b.agent.refresh(true); b.clock.t += 21 * 60000; await b.agent.tick();
  ok(toX(b).slice(n).some(m => /payment mil gaya/.test(m.text)), 'an entry made after the window is thanked as usual');
});

await t('a message cut in the middle of an emoji still saves to the cloud (half characters are replaced)', async () => {
  const { toJson } = await import('../src/json.js'); const cut = 'Namaste 🙏'.slice(0, 9); ok(!cut.isWellFormed(), 'the cut leaves half an emoji');
  const out = JSON.parse(toJson({ a: [cut], b: 'ok 🙏' })); ok(out.a[0].isWellFormed() && out.b === 'ok 🙏');
});

// ── books check (accounting rules) ──
const ACC = [{ id: 'cash', short: 'Cash', ob: 1000 }, { id: 'od', short: 'OD', ob: -5000 }];
const clean = () => ({
  parties: [{ id: 'X', name: 'Xavier', type: 'customer', ob: 0 }, { id: 'S', name: 'Supplier', type: 'supplier', ob: 0 }],
  items: [{ id: 'I', internal: 'Lighter', stock: 7, purch: 10, active: true }],
  stockReconciliations: [{ id: 'R', itemId: 'I', date: '2026-12-01', physicalQty: 5, createdAt: '2026-12-01T10:00:00Z' }],
  purchases: [{ id: 'P1', partyId: 'S', date: '2026-12-02', receivedDate: '2026-12-02', createdAt: '2026-12-02T10:00:00Z', total: 100, items: [{ itemId: 'I', qty: 10, rate: 10, amount: 100 }] }],
  sales: [{ id: 'S1', partyId: 'X', date: '2026-12-03', createdAt: '2026-12-03T10:00:00Z', total: 160, items: [{ itemId: 'I', qty: 8, rate: 20, amount: 160 }] }],
  payments: [{ id: 'p1', partyId: 'X', date: '2026-12-04', amount: 160, account: 'cash', txnId: 't1' }],
  supplierPayments: [{ id: 'sp', partyId: 'S', date: '2026-12-04', amount: 100, account: 'cash', txnId: 't2' }],
  txns: [{ id: 't1', partyId: 'X', date: '2026-12-04', amount: 160, account: 'cash', type: 'party_payment' }, { id: 't2', partyId: 'S', date: '2026-12-04', amount: 100, account: 'cash', type: 'payment' }],
});
const audit = async (change, ignored) => { const { auditBooks } = await import('../../src/booksAudit.mjs'); const d = clean(); change?.(d); return auditBooks(d, { today: '2026-12-08', accounts: ACC, ignored }); };
const titles = r => r.findings.map(f => f.title);

await t('books: a clean set of books has nothing to report (an overdraft account is not "below zero")', async () => { eq(titles(await audit()), []); });
await t('books: stock that did not move with a bill is caught, and a fresh count clears it', async () => {
  eq(titles(await audit(d => { d.items[0].stock = 15; })), ['Stock does not match the bills']);
  eq(titles(await audit(d => { d.items[0].stock = 15; d.stockReconciliations.push({ id: 'R2', itemId: 'I', date: '2026-12-07', physicalQty: 15, createdAt: '2026-12-07T10:00:00Z' }); })), []);
});
await t('books: money entries that do not tie up are caught', async () => {
  eq(titles(await audit(d => { d.txns = d.txns.filter(x => x.id !== 't1'); })), ['Receipt without a cash/bank entry']);
  eq(titles(await audit(d => { d.txns[0].amount = 150; })), ['Receipt and cash/bank entry disagree']);
  eq(titles(await audit(d => { d.payments = []; })), ['Cash/bank entry not in the party account']);
  eq(titles(await audit(d => { d.txns.push({ id: 'e', date: '', amount: 10, account: 'cash', type: 'payment', category: 'office', createdAt: '2026-12-04T00:00:00Z' }); })), ['Entry without a date']);
  ok(titles(await audit(d => { d.txns.push({ id: 'e', date: '2026-12-05', amount: 9000, account: 'cash', type: 'payment', category: 'office' }); })).includes('Cash went below zero'));
});
await t('books: a transfer that was saved as a payment is caught (the cash drop of 20 Dec)', async () => {
  eq(titles(await audit(d => { d.txns.push({ id: 'x1', date: '2026-12-05', amount: 100, account: 'od', toAccount: 'cash', type: 'payment', category: 'transfer', createdAt: '2026-12-05T00:00:00Z' }); })), ['Transfer saved as a payment']);
  eq(titles(await audit(d => { d.txns.push({ id: 'x1', date: '2026-12-05', amount: 100, account: 'od', toAccount: 'cash', type: 'transfer', createdAt: '2026-12-05T00:00:00Z' }); })), []);
});
await t('books: bills that do not add up, repeats, below zero stock, missing bills', async () => {
  eq(titles(await audit(d => { d.sales[0].total = 999; d.payments[0].amount = d.txns[0].amount = 999; })), ['Sale total differs from its lines']);
  ok(titles(await audit(d => { d.sales.push({ ...d.sales[0], id: 'S2' }); d.items[0].stock = -1; })).includes('Same sale bill twice?'));
  ok(titles(await audit(d => { d.payments[0].amount = d.txns[0].amount = 2000; })).includes('Received more than was billed'));
});
await t('books: something marked as fine stays away', async () => {
  const twice = d => { d.txns.push({ id: 'e1', date: '2026-12-05', amount: 1000, account: 'od', type: 'payment', category: 'office' }, { id: 'e2', date: '2026-12-05', amount: 1000, account: 'od', type: 'payment', category: 'office' }); };
  const r = await audit(twice); eq(titles(r), ['Same expense entered twice?']); eq(titles(await audit(twice, [r.findings[0].id])), []);
});
await t('books: the owner gets one message each morning, only new problems are listed again, and "hisab" asks for it', async () => {
  const b = await build({ cfg: cfgBase({ booksReport: 1 }) });
  const sent = () => b.transport.sent.filter(m => /Books —/.test(m.text));
  await b.agent.tick(); await b.agent.tick(); eq(sent().length, 1); ok(sent()[0].text.includes('Sales ₹'), sent()[0].text);
  await b.agent.handleInbound({ phone: b.cfg.ownerPhone, text: 'hisab', ts: b.clock.t, fromMe: true, selfChat: true });
  eq(sent().length, 2); ok(!sent()[1].text.includes('*New ('), 'already reported ones are not repeated');
});

await t('firm reminder: no "last reminder", no threat, and your saved line is not repeated', async () => {
  const brain = createBrain({ cfg: cfgBase(), erp: await loadErp(rows()) });
  const text = brain.templateOutreach({ kind: 'payment', name: 'Alpha', balance: 13900, overdueAmount: 13900, tone: 'firm', round: 3, bills: [{ date: realDay(165), remaining: 13900, daysSince: 165, overdue: 135 }], ownLines: ['*{amount}* ka payment 5 mahine se pending hai.', '.'] });
  ok(!text.split('\n').includes('.'), text);
  eq(text.split('ka payment 5 mahine se pending hai').length - 1, 1, text); ok(!HARSH.test(text) && !/Turant/.test(text), text);
});

await t('wording: Gentle stays gentle, harsh lines are never sent, and what you saw last is not repeated', async () => {
  const brain = createBrain({ cfg: cfgBase(), erp: await loadErp(rows()) });
  const base = { kind: 'payment', partyId: 'A', name: 'Alpha', balance: 5000, overdueAmount: 5000, stage: 'frequent', bills: [{ date: realDay(200), remaining: 5000, daysSince: 200, overdue: 170 }] };
  const gentleAsks = PAY_LINES.ask.gentle;
  let last = '';
  for (let round = 1; round <= 9; round++) {
    const x = brain.templateOutreach({ ...base, tone: 'gentle', round, recent: [last], ownLines: ['Aaj-kal mein karwa dijiye nahi to aage ka maal bhejna mushkil hoga', 'Turant payment kijiye'] });
    ok(gentleAsks.some(a => x.includes(a)), 'gentle ask: ' + x); ok(!HARSH.test(x) && !/turant|se ruka/i.test(x), x); ok(x !== last, 'different from the last one'); last = x;
  }
  const paid = brain.templateOutreach({ ...base, round: 2, since: { paid: 2000 } }); ok(/₹2,000\*/.test(paid) && /dhanyawad/.test(paid), paid);
  const back = [1, 2, 3, 4, 5, 6, 7].map(r => brain.templateOutreach({ ...base, round: r, since: r % 2 ? { lastDate: realDay(10) } : { replied: true } })).join(' ');
  ok(!/silsile|pichhle|dekh nahi paaye|phir (se )?yaad|yaad dila raha|ek baar phir/i.test(back), 'never refers back to the earlier message: ' + back.slice(0, 200));
});
await t('old customers: sales from before the ERP count, so they are not introduced as new', async () => {
  const erp = await loadErp(rows()); erp.PARTY_HISTORY['Zz History Test'] = { s: [['2026-01-10', 30000, [['Lighter', 3, 10000]]], ['2026-02-10', 5000, [['Lighter', 1, 5000]]], ['2026-03-10', 5000, [['Lighter', 1, 5000]]]], p: [] };
  const book = createSalesBook({ erp, cfg: cfgBase(), sales: null, todayYmd: '2026-12-08', enquiries: [] });
  const pr = book.profile({ id: 'H1', name: 'Zz History Test', ob: 0 });
  delete erp.PARTY_HISTORY['Zz History Test'];
  eq([pr.last, pr.count, pr.lighter, pr.value365, pr.good], ['2026-03-10', 3, true, 40000, true]);
});

await t('how long it is pending is worked out from each customer\'s own bills, never copied from a line you typed', async () => {
  const brain = createBrain({ cfg: cfgBase(), erp: await loadErp(rows()) });
  const bill = (age, remaining) => ({ date: realDay(age), remaining, daysSince: age, overdue: Math.max(0, age - 30) });
  const say = (bills, extra = {}) => [1, 2, 3, 4, 5, 6].map(round => brain.templateOutreach({ kind: 'payment', partyId: 'Q', name: 'Q', balance: bills.reduce((a, b) => a + b.remaining, 0), overdueAmount: 1, stage: 'frequent', round, bills, ...extra })).join('\n');
  const typed = { ownLines: ['*{amount}* ka payment 5 mahine se pending hai.'], common: ['*{amount}* ka payment 5 mahine se pending hai.', 'bhaiya {amount} (6 mahine se) pending hai'] };
  ok(!/mahine|kaafi din|kaafi samay/i.test(say([bill(33, 19340)], typed)), 'a 33-day bill is never "months": ' + say([bill(33, 19340)], typed));
  const old = say([bill(95, 8000)], typed); ok(/3 mahine/.test(old) && !/[56] mahine/.test(old), old);
  ok(!/mahine se|mahine ho/.test(say([bill(200, 300), bill(40, 20000)])), 'a small old leftover does not make it all old');
  ok(!/mahine|saal/.test(say([{ date: '1900-01-01', remaining: 5000, daysSince: 46000, overdue: 45970 }], typed)), 'no age for an opening balance');
});

// ── payment screenshots → names on bank statement lines ──
await t('proofs: reference numbers are read from a screenshot, phone numbers and IFSC codes are not', async () => {
  const { refsFromText } = await import('../../src/paymentProofs.mjs');
  eq(refsFromText('UPI transaction ID 429912345678\nTo: +91 98261 29997 919826129997\nIFSC ICIC0001234 UTR ICICR12026121400123'), ['429912345678', 'ICICR12026121400123']);
});
await t('proofs: statement lines get a name by reference, then by amount and date; doubtful ones are only offered', async () => {
  const { matchProofs } = await import('../../src/paymentProofs.mjs');
  const P = (id, who, date, amount, refs = []) => ({ id, partyId: who, partyName: who, date, amount, alts: [], refs, media: 'photo' });
  const rows = [
    { key: 'r1', date: '2026-12-10', desc: 'UPI/429912345678/payment', ref: '', credit: 5000 },
    { key: 'r2', date: '2026-12-10', desc: 'UPI/x', ref: '', credit: 7000 },
    { key: 'r3', date: '2026-12-11', desc: 'UPI/y', ref: '', credit: 900 },
    { key: 'r4', date: '2026-12-13', desc: 'NEFT', ref: '', credit: 1234 },
    { key: 'r5', date: '2026-12-10', desc: 'paid out', ref: '', credit: 0, debit: 7000 },
  ];
  const m = matchProofs(rows, [P('a', 'A', '2026-12-11', null, ['429912345678']), P('b', 'B', '2026-12-10', 7000), P('c', 'C', '2026-12-11', 900), P('d', 'D', '2026-12-11', 900), P('e', 'E', '2026-12-13', null), P('f', 'F', '2026-12-01', 1234)]);
  eq([m.r1.level, m.r1.partyId], ['sure', 'A']); eq([m.r2.level, m.r2.partyId], ['likely', 'B']);
  eq(m.r3.level, 'pick'); eq(m.r3.choices.map(c => c.partyId), ['C', 'D']); eq(m.r4.choices.map(c => c.partyId), ['E']); eq(m.r5, undefined);
});
await t('proofs: a photo from a party is noted in the ERP once, with what could be read from it', async () => {
  const saved = [];
  const erpWriter = { update: async (key, change) => { if (key !== 'data:paymentProofs') return true; const next = change(saved); if (!next) return false; saved.splice(0, saved.length, ...next); return true; } };
  const store = openState(tmp()), transport = createFakeTransport(), cfg = cfgBase(), clock = { t: TUE_11 };
  const agent = createAgent({ cfg, loadRows: async () => rows(), loadErp, transport, brain: createBrain({ cfg, erp: await loadErp(rows()), client: null }), store, erpWriter, now: () => clock.t, rnd: () => 0.5,
    readImage: async () => 'Payment successful ₹5,000 UPI transaction ID 429912345678' });
  const msg = { phone: '919811111111', text: '', media: 'photo', id: 'w1', ts: TUE_11, getMedia: async () => Buffer.from('x') };
  await agent.handleInbound(msg); await agent.handleInbound(msg);
  eq(saved.length, 1); eq([saved[0].partyId, saved[0].amount, saved[0].refs], ['A', 5000, ['429912345678']]);
});

await t('proofs: a screenshot from an unsaved number whose amount is exactly one customer\'s balance is matched to them, never answered', async () => {
  const saved = [], erp0 = await loadErp(rows()), A = erp0.state.parties.find(x => x.id === 'A'), bal = Math.round(erp0.getCustomerBal('A'));
  const erpWriter = { update: async (key, change) => { if (key !== 'data:paymentProofs') return true; const next = change(saved); if (!next) return false; saved.splice(0, saved.length, ...next); return true; } };
  const store = openState(tmp()), transport = createFakeTransport(), cfg = cfgBase(), clock = { t: TUE_11 };
  const agent = createAgent({ cfg, loadRows: async () => rows(), loadErp, transport, brain: createBrain({ cfg, erp: erp0, client: null }), store, erpWriter, now: () => clock.t, rnd: () => 0.5,
    readImage: async () => 'Payment successful ₹' + bal.toLocaleString('en-IN') + ' UPI transaction ID 429912345678' });
  const r = await agent.handleInbound({ phone: '919800000042', text: '', media: 'photo', id: 'u1', ts: TUE_11, getMedia: async () => Buffer.from('x') });
  ok(bal > 100, 'test needs a balance'); eq(r.action, 'lead-payment-match'); eq(saved.map(x => [x.partyId, x.amount]), [['A', bal]]); eq(transport.sent.filter(m => m.phone === '919800000042').length, 0, 'nothing sent to the unknown number'); ok(transport.sent.length >= 1, 'you are told');
});
await t('unsaved number\'s screenshot: "this is received from <party>, save that number under that party" re-aims the proposal; ok records it, moves the screenshot and keeps the number', async () => {
  const R = rows(), had0 = (R['data:payments'] || []).length, erp0 = await loadErp(R), bal = Math.round(erp0.getCustomerBal('A'));
  const erpWriter = { update: async (key, change) => { const next = change(R[key] || []); if (!next) return false; R[key] = next; return true; } };
  const store = openState(tmp()), transport = createFakeTransport(), cfg = cfgBase(), clock = { t: TUE_11 };
  const agent = createAgent({ cfg, loadRows: async () => R, loadErp, transport, brain: createBrain({ cfg, erp: erp0, client: null }), store, erpWriter, now: () => clock.t, rnd: () => 0.5,
    readImage: async () => 'Payment successful ₹' + bal.toLocaleString('en-IN') + ' UPI transaction ID 429912345678' });
  const own = cfg.ownerPhone, me = text => agent.handleInbound({ phone: own, text, ts: clock.t, fromMe: true, selfChat: true });
  await agent.handleInbound({ phone: '919800000042', text: '', media: 'photo', id: 'u9', ts: TUE_11, getMedia: async () => Buffer.from('x') });
  ok(bal > 100 && /Alpha Traders/.test(transport.sent.at(-1).text), 'proposed for the party whose balance matches');
  let r = await me('This is received from Beta Stores\nSave that number under that party'); eq(r.action, 'self-pay-check');
  ok(/Beta Stores/.test(transport.sent.at(-2).text) && /also saved under Beta Stores/.test(transport.sent.at(-1).text), transport.sent.at(-2).text);
  const had = (R['data:payments'] || []).length; eq(had, had0, 'nothing recorded before ok');
  r = await me('ok'); eq(r.action, 'self-pay-saved');
  eq((R['data:payments'] || []).length, had + 1); eq([R['data:payments'][0].partyId, R['data:payments'][0].amount], ['B', bal]);
  const b = R['data:parties'].find(x => x.id === 'B'); eq([b.phone, b.phone2], ['9822222222', '9800000042']);
  eq((R['data:paymentProofs'] || []).map(x => x.partyId), ['B'], 'the screenshot now belongs to Beta Stores');
});
await t('drafts: screenshots not yet in the books wait for approval, with bank, amount and balance filled in', async () => {
  const { paymentDrafts, draftEntries, accountFromText } = await import('../../src/paymentProofs.mjs');
  eq([accountFromText('Paid to MAHAMAYA Traders'), accountFromText('to Upkaran'), accountFromText('Washing machine'), accountFromText('Mahamaya Upkaran')], ['mm', 'upkaran', null, null]);
  const P = (id, partyId, o) => ({ id, partyId, date: '2026-12-10', amount: null, alts: [], refs: [], account: null, media: 'photo', ...o });
  const data = { parties: [{ id: 'A', name: 'Alpha', type: 'customer' }, { id: 'B', name: 'Beta', type: 'customer' }, { id: 'C', name: 'Gamma', type: 'customer' }],
    payments: [{ id: 'x', partyId: 'B', date: '2026-12-11', amount: 700, account: 'upkaran' }], txns: [],
    paymentProofs: [P('a', 'A', { amount: 317000, alts: [17000], account: 'mm', refs: ['429912345678'] }), P('a2', 'A', { amount: 17000, refs: ['429912345678'] }),
      P('b', 'B', { amount: 700 }), P('c', 'C', {}), P('PRF-log-1', 'C', {}), P('old', 'A', { amount: 5, date: '2026-10-01' }), P('no', 'A', { amount: 900, status: 'rejected' })] };
  const r = paymentDrafts(data, { today: '2026-12-12', balanceOf: id => ({ A: 20000, B: 0, C: 500 })[id] });
  eq(r.ready.map(d => [d.id, d.amount, d.account, d.accountSure]), [['a', 17000, 'mm', true]]);   // repeat, already booked, old and rejected ones are left out
  eq(r.other.map(d => [d.id, d.account]), [['c', 'mm']]);
  let n = 0; const e = draftEntries(r.ready[0], { amount: 17000, account: 'mm', date: '2026-12-10' }, { uid: p => p + (++n), nowIso: 'now' });
  eq([e.txn.type, e.txn.proofId, e.payment.txnId === e.txn.id, e.payment.amount], ['party_payment', 'a', true, 17000]);
});
await t('drafts: a receipt approved from a screenshot is not imported again when the bank dates it differently', async () => {
  const { findDuplicates } = await import('../../src/bankStatement.js');
  const rows = [{ key: 'k', date: '2026-12-12', debit: 0, credit: 17000, desc: 'NEFT' }];
  const t1 = { id: 't', date: '2026-12-10', type: 'party_payment', account: 'mm', amount: 17000, partyName: 'Alpha' };
  eq(findDuplicates(rows, 'mm', [t1]).k, undefined); eq(findDuplicates(rows, 'mm', [{ ...t1, proofId: 'a' }]).k.kind, 'existing');
});

await t('tone Standard: the first-reminder template every time, whatever the message number or your typed lines', async () => {
  const b = await planBuild();
  const first = item(b, 'Eta Both'); await b.agent.applyPlanActions([{ op: 'tone', key: 'G', text: 'standard' }]);
  eq(b.store.st.partyTone.G.tone, 'standard');
  const say = round => b.brain.templateOutreach({ ...item(b, 'Eta Both').cand, round, stage: round ? 'frequent' : 'due', ownLines: ['Please thoda dekhiye'] });
  ok(/outstanding balance/.test(say(0)) && say(0) === say(4) && !/thoda dekhiye/.test(say(4)), say(4)); eq(b.agent.publicPlan().days[0].items.find(i => i.partyId === 'G').tone, 'standard');
  ok(first, 'was planned');
});

await t('a sale written with 3 days credit is due in 3 days even for a customer whose usual terms are 30', async () => {
  const mk = () => { const r = rows(); r['data:parties'].push({ id: 'L1', name: 'Lighter Terms', type: 'customer', phone: '9877000001', ob: 0, credit: 30 }, { id: 'L2', name: 'Usual Terms', type: 'customer', phone: '9877000002', ob: 0, credit: 30 });
    r['data:sales'].push({ id: 'sl1', partyId: 'L1', date: realDay(6), total: 21200, creditDays: 3, items: [{ itemName: 'Lighter', qty: 4 }] }, { id: 'sl2', partyId: 'L2', date: realDay(6), total: 21200, creditDays: 30, items: [{ itemName: 'Widget', qty: 4 }] }); return r; };
  const erp = await loadErp(mk()), bill = id => erp.getPartyBills(erp.state.parties.find(p => p.id === id)).find(b => b.remaining > 0);
  eq(bill('L1').credit, 3); ok(bill('L1').overdue > 0, 'overdue by the sale\'s 3 days: ' + bill('L1').overdue); eq(bill('L2').overdue, 0);
  const b = await planBuild({}, mk);
  ok(names(b).includes('Lighter Terms'), 'first reminder planned for the 3-day sale: ' + names(b).join(', '));
  ok(!names(b).includes('Usual Terms'), 'a 30-day sale 6 days old is not due');
});

await t('payment reminders for a short-terms (lighter) bill go twice a week: 3 and 4 days apart', async () => {
  const mk = () => { const r = rows(); r['data:parties'].push({ id: 'L1', name: 'Lighter Terms', type: 'customer', phone: '9877000001', ob: 0, credit: 30 });
    r['data:sales'].push({ id: 'sl1', partyId: 'L1', date: realDay(6), total: 21200, creditDays: 3, items: [{ itemName: 'Lighter', qty: 4 }] }); return r; };
  const b = await planBuild({}, mk);
  const days = b.agent.calendar.view.days.filter(d => d.items.some(i => i.name === 'Lighter Terms' && i.kind === 'payment')).map(d => d.day);
  ok(days.length >= 3, 'planned on: ' + days.join(' '));
  const gaps = days.slice(1).map((d, i) => Math.round((Date.parse(d) - Date.parse(days[i])) / 86400000));
  ok(gaps.every(g => g === 3 || g === 4) && new Set(gaps).size === 2, 'gaps ' + gaps.join(','));
});

await t('lighter customers are not pitched other products (no season line for another product, no product words on reminders)', async () => {
  const brain = createBrain({ cfg: cfgBase(), erp: await loadErp(rows()) });
  const book = createSalesBook({ erp: await loadErp(rows()), cfg: cfgBase(), sales: { seasons: [{ name: 'Thand', from: '01-01', to: '12-31', cats: ['Lakdi Chulha', 'Infrared'], line: 'Thand ka season hai — lakdi chulha ki demand achhi hai' }] }, todayYmd: TODAY, enquiries: [] });
  for (const tpl of ['lighter']) ok(!/lakdi|thand/i.test(book.render({ kind: 'sales', tpl, round: 0, day: TODAY })), 'lighter text: ' + book.render({ kind: 'sales', tpl, round: 0, day: TODAY }));
  brain.setSalesBook(book);
  const cand = { kind: 'payment', partyId: 'A', name: 'Alpha', balance: 5000, overdueAmount: 5000, round: 0, bills: [{ date: realDay(40), remaining: 5000, daysSince: 40, overdue: 10 }] };
  ok(!/lakdi|stove|thand/i.test(brain.templateOutreach({ ...cand, lighter: true })), 'reminder to a lighter customer');
});

await t('pausing stops reminders and sales, but Status posts keep going unless Settings says the pause covers them', async () => {
  const c = cfgBase(), paused = { ...baseSt(), paused: true }, fromApp = { ...baseSt(), appPaused: true };
  ok(!canSendOutreach({ cand: { kind: 'payment', phone: '9811111111', balance: 5000, overdueAmount: 5000, bills: [] }, now: TUE_11, cfg: c, st: paused }).ok, 'messages stop');
  ok(canPostStatus({ now: TUE_11, cfg: c, st: paused }).ok && canPostStatus({ now: TUE_11, cfg: c, st: fromApp }).ok, 'Status posts continue by default');
  ok(!canPostStatus({ now: TUE_11, cfg: { ...c, pauseStopsStatus: 1 }, st: paused }).ok && !canPostStatus({ now: TUE_11, cfg: { ...c, pauseStopsStatus: 1 }, st: fromApp }).ok, 'setting: the pause covers Status posts');
  ok(!canReply({ phone: '9811111111', now: TUE_11, cfg: c, st: paused }).ok, 'replies stop by default');
  ok(canReply({ phone: '9811111111', now: TUE_11, cfg: { ...c, pauseStopsReplies: 0 }, st: paused }).ok, 'setting: replies keep going');
});

await t('a photo queue file posts into the named WhatsApp group once, then is marked done', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gq-')) + '/';
  const b = await build({ cfg: cfgBase({ stateDir: dir }) });
  b.transport.groups = ['November Catalogue']; const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
  fs.writeFileSync(dir + 'group-queue.json', JSON.stringify([{ group: 'November Catalogue', posts: [{ image: 'http://x/a.jpg', caption: '*Card A*' }, { image: 'http://x/b.jpg', caption: '*Card B*' }] }]));
  try { await b.agent.tick(); await b.agent.tick(); } finally { globalThis.fetch = orig; }
  const g = b.transport.sent.filter(m => m.group === 'November Catalogue');
  ok(g.length === 2 && g[0].text === '*Card A*' && g[1].text === '*Card B*', JSON.stringify(g));
  ok(!fs.existsSync(dir + 'group-queue.json') && fs.existsSync(dir + 'group-queue.done.json'), 'queue file marked done');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
