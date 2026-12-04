import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { loadErp } from '../src/erpData.js';
import { loadConfig } from '../src/config.js';
import { openState } from '../src/agentState.js';
import { createAgent } from '../src/agent.js';
import { createBrain } from '../src/brain.js';
import { createFakeTransport } from '../src/transport/fake.js';
import { canPostStatus, dailyLimit, canSendOutreach, canReply, checkDraft, isStopRequest, needsOwner, withinOutreachHours, amountsIn } from '../src/policy.js';
import { buildCandidates } from '../src/plan.js';
import { normPhone } from '../src/phone.js';
import { parsePromise } from '../src/promise.js';
import { createCloud } from '../src/cloud.js';
import { STARTER_RULES, matchRule, keywordMatches, normText, fillTemplate, sanitizeSettings, audienceParties, normPhone as sharedNormPhone, DEFAULT_AUDIENCE } from '../../src/agentRules.mjs';

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; } catch (e) { fail++; console.log('FAIL', name, '\n   ', e.message); } };
const eq = (a, b, m = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`); };
const ok = (c, m = 'condition') => { if (!c) throw new Error(m); };

// Tuesday 11:00 India time, relative to real "today" for the ERP's own day counting
const realDay = off => new Date(Date.now() - off * 86400000).toISOString().slice(0, 10);
const TUE_11 = Date.parse('2026-12-08T05:30:00Z');
const cfgBase = (over = {}) => ({ ...loadConfig({}), dayPlan: false, mode: 'live', ownerPhone: '919000000001', model: 'x', apiKey: '', ...over });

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
async function build({ cfg = cfgBase(), ai = null, clock = { t: TUE_11 }, rowsFn = rows } = {}) {
  const store = openState(tmp()), transport = createFakeTransport();
  const erpLoader = loadErp, brain = createBrain({ cfg, erp: await loadErp(rowsFn()), client: ai });
  const agent = createAgent({ cfg, loadRows: async () => rowsFn(), loadErp: erpLoader, transport, brain, store, now: () => clock.t, rnd: () => 0.5 });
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
  const c = cfgBase({ maxNewPerDay: 10, rampStart: 3, rampStep: 1 });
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
  ok(/check karke/.test(toCust.text) && !/discount/i.test(toCust.text), 'fixed line only'); ok(/galat hai/.test(toOwner.text), 'owner told');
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
  eq(r.action, 'unknown-number'); eq(b.transport.sent.length, 0);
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
  eq(s.limits.maxNewPerDay, 40); eq(s.limits.hoursStart, 8); ok(s.limits.hoursEnd > s.limits.hoursStart); eq(s.limits.daysOn, [1, 2, 3, 4, 5, 6]); eq(s.limits.gapSecondsMin, 45);
  ok(s.limits.rampStart <= s.limits.maxNewPerDay); eq(s.rules[0].action, 'escalate'); eq(s.rules[0].keywords, ['a', 'b']); eq(s.instructions.length, 3000);
});
await t('rules drive replies without any AI: promise, paid, dispute, thanks, order, custom rule', async () => {
  const run = async text => { const b = await inboundSetup(null); const r = await b.agent.handleInbound({ phone: '919811111111', text }); return { r, b, mine: b.transport.sent.filter(m => m.phone === '919811111111'), owner: b.transport.sent.filter(m => m.phone === '919000000001') }; };
  const dbg = (n, x) => { if (process.env.DBG) console.log(n, JSON.stringify(x.owner.map(o => o.text.slice(0, 60))), JSON.stringify(x.mine.map(o => o.text.slice(0, 40)))); };
  let x = await run('parso tak dunga bhaiya'); dbg('promise', x); eq(x.r.intent, 'promise_to_pay'); ok(/Dhanyawad/.test(x.mine[0].text) && /\d/.test(x.mine[0].text)); eq(x.owner.length, 0, 'no alert for a plain promise');
  x = await run('maine already paid kar diya'); ok(/confirm karte hain/.test(x.mine[0].text)); eq(x.owner.length, 1, 'owner told about a payment claim');
  x = await run('bill galat hai'); ok(/check karke/.test(x.mine[0].text)); eq(x.owner.length, 1);
  x = await run('ok thanks'); dbg('thanks', x); eq(x.mine.length, 0); eq(x.owner.length, 0);
  x = await run('Orders bhej do'); ok(/kya chahiye/.test(x.mine[0].text)); eq(x.owner.length, 1);
  x = await run('hello kaise ho'); eq(x.owner.length, 1, 'unknown text goes to the owner'); ok(/check karke/.test(x.mine[0].text), 'fixed polite line only');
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
  eq(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, paused: true } }).reason, 'paused by owner'); eq(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, appPaused: true } }).reason, 'paused from the app');
  eq(canPostStatus({ now: TUE_11, cfg: { ...c, mode: 'off' }, st }).reason, 'agent is off'); eq(canPostStatus({ now: TUE_11, cfg: { ...c, maxPostsPerDay: 0 }, st }).reason, 'status posts are turned off');
  eq(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 10 * 60000, mode: 'live' }] } }).reason, 'too soon after the last post');
  ok(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 40 * 60000, mode: 'live' }] } }).ok);
  eq(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 90 * 60000, mode: 'live' }, { ts: TUE_11 - 40 * 60000, mode: 'live' }] } }).reason, 'daily post limit reached');
  ok(canPostStatus({ now: TUE_11, cfg: c, st: { ...st, statusLog: [{ ts: TUE_11 - 10 * 60000, mode: 'shadow' }] } }).ok, 'shadow posts do not count against live');
  const any = { ...c, statusAnyTime: 1 };
  ok(canPostStatus({ now: Date.parse('2026-12-08T17:30:00Z'), cfg: any, st }).ok, 'any time: 11 pm is fine'); ok(canPostStatus({ now: Date.parse('2026-12-13T09:00:00Z'), cfg: any, st }).ok, 'any time: Sunday is fine');
  eq(canPostStatus({ now: TUE_11, cfg: { ...any, maxPostsPerDay: 0 }, st }).reason, 'status posts are turned off'); eq(canPostStatus({ now: TUE_11, cfg: any, st: { ...st, paused: true } }).reason, 'paused by owner');
  eq(canPostStatus({ now: TUE_11, cfg: any, st: { ...st, statusLog: [{ ts: TUE_11 - 10 * 60000, mode: 'live' }] } }).reason, 'too soon after the last post');
});
const fakePosts = (list = []) => { const db = { posts: list.map((p, i) => ({ id: i + 1, status: 'approved', caption: 'Naya stock aaya', image_url: 'https://img.example/p.jpg', audience: DEFAULT_AUDIENCE, ...p })), claimed: new Set(), finished: [] };
  const cloud = { duePosts: async () => db.posts.filter(p => p.status === 'approved').slice(0, 1), claimPost: async id => { const p = db.posts.find(x => x.id === id); if (!p || p.status !== 'approved' || db.claimed.has(id)) return false; p.status = 'posting'; db.claimed.add(id); return true; },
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
await t('status: nothing is posted while paused, outside hours (when hours are on), or with posts turned off', async () => {
  for (const [cfg, mut] of [[{}, b => b.agent.applyCommand('pause')], [{ maxPostsPerDay: 0 }, null], [{ statusAnyTime: 0 }, b => { b.clock.t = Date.parse('2026-12-08T17:30:00Z'); }]]) {
    const b = await build({ cfg: cfgBase({ mode: 'live', ...cfg }) }); if (mut) mut(b); const f = fakePosts([{}]); const r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(r.action, 'idle'); eq(b.transport.statuses.length, 0); eq(f.db.posts[0].status, 'approved');
  }
});
await t('status: "everyone" adds the contacts WhatsApp has told the agent about (live only)', async () => {
  const b = await build({ cfg: cfgBase({ mode: 'live' }) }); b.transport.knownContacts = () => ['919700000001', '919822222222']; const f = fakePosts([{ audience: { mode: 'all', roles: ['customer', 'both'] } }]);
  const r = await b.agent.tickStatus(f.cloud, async () => okImg()); eq(r.viewers, 6, '5 ERP people + 1 extra contact (one overlap)'); ok(b.transport.statuses[0].jids.includes('919700000001@s.whatsapp.net'));
});
await t('status: cloud helpers claim atomically and fetch due posts', async () => {
  const calls = []; const cloud = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/x', fetchImpl: async (u, o) => { calls.push(o.method + ' ' + decodeURIComponent(u.replace('https://x.supabase.co/rest/v1', ''))); const txt = o.method === 'PATCH' && /status=eq.approved/.test(u) ? '[{"id":7}]' : '[]'; return { ok: true, status: 200, text: async () => txt }; } });
  eq(await cloud.claimPost(7), true); await cloud.duePosts(); await cloud.finishPost(7, { status: 'posted' }); await cloud.resetStuckPosts();
  ok(calls[0] === 'PATCH /agent_posts?id=eq.7&status=eq.approved', calls[0]); ok(/status=eq.approved&or=\(schedule_at.is.null,schedule_at.lte.\d{4}-/.test(calls[1]) && /limit=1/.test(calls[1]), calls[1]); ok(/status=eq.posting/.test(calls[3]));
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


// ── the day's list: review, approve, skip, edit, and stay in step with new payments ──
const TODAY = '2026-12-08';
const more = n => { const r = rows(); r['data:parties'].push(...Array.from({ length: n }, (_, i) => ({ id: 'P' + (i + 1), name: 'Pay ' + (i + 1), type: 'customer', phone: '98100000' + String(11 + i), ob: 0, credit: 30 })));
  r['data:sales'].push(...Array.from({ length: n }, (_, i) => ({ id: 'ps' + (i + 1), partyId: 'P' + (i + 1), date: realDay(70), total: 1000 * (i + 5), items: [{ itemName: 'W', qty: 1 }] }))); return r; };
const planBuild = async (over = {}, rowsFn = rows) => { const b = await build({ cfg: cfgBase({ dayPlan: true, ...over }), rowsFn }); await b.agent.tick(); return b; };
const names = b => b.store.st.plan.items.filter(i => i.status === 'queued').map(i => i.name);
const act = (b, op, key, text) => b.agent.applyPlanActions([{ op, key, text, day: TODAY }]);

await t('list: built for today, nothing is sent until you approve', async () => {
  const b = await planBuild();
  eq(names(b), ['Alpha Traders', 'Eta Both', 'Zeta Quiet']);       // payment, payment, then the sales check-in
  eq((await b.agent.tick()).action, 'idle'); eq(b.transport.sent.length, 0);
  ok(!b.store.st.plan.approvedAt);
});
await t('list: approve → messages start going, in order, with gaps', async () => {
  const b = await planBuild();
  await act(b, 'approve');
  const r = await b.agent.tick(); eq(r.action, 'sent'); eq(b.transport.sent[0].phone, '919811111111');
  eq((await b.agent.tick()).action, 'waiting');
  b.clock.t += 6 * 60000; await b.agent.tick(); eq(b.transport.sent[1].phone, '919866666666');
  eq(b.store.st.plan.items.filter(i => i.status === 'sent').length, 2);
});
await t('list: skip a customer → the next one in line is brought up automatically', async () => {
  const b = await planBuild({}, () => more(5));
  eq(names(b).length, 3); const first = b.store.st.plan.items[0].key;
  await act(b, 'skip', first);
  const now = b.store.st.plan.items; eq(now.find(i => i.key === first).status, 'skipped');
  eq(names(b).length, 3, 'still 3 lined up'); ok(!names(b).includes(now[0].name));
  ok(now.find(i => i.tag === 'new'), 'replacement is tagged new');
  await act(b, 'unskip', first); eq(b.store.st.plan.items.find(i => i.key === first).status, 'queued');
});
await t('list: skipped customer is never messaged', async () => {
  const b = await planBuild(); const a = b.store.st.plan.items.find(i => i.name === 'Alpha Traders');
  await act(b, 'skip', a.key); await act(b, 'approve');
  await b.agent.tick(); ok(b.transport.sent.every(m => m.phone !== '919811111111'), 'Alpha not messaged'); eq(b.transport.sent[0].phone, '919866666666');
});
await t('list: your edited message goes out exactly as you wrote it', async () => {
  const b = await planBuild(); const a = b.store.st.plan.items[0];
  await act(b, 'edit', a.key, 'Namaste, bas ek chhota sa yaad dilana tha — kal tak ho jayega? 🙏'); await act(b, 'approve');
  await b.agent.tick(); eq(b.transport.sent[0].text, 'Namaste, bas ek chhota sa yaad dilana tha — kal tak ho jayega? 🙏');
  eq(b.store.st.plan.items[0].edited, true);
});
await t('list: an empty or over-long edit is refused', async () => {
  const b = await planBuild(); const a = b.store.st.plan.items[0], before = a.text;
  await act(b, 'edit', a.key, '   '); await act(b, 'edit', a.key, 'x'.repeat(1200)); eq(b.store.st.plan.items[0].text, before);
});
await t('list: paid in full before sending → taken off, next one brought up', async () => {
  let paid = false; const rf = () => { const r = more(5); if (paid) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 12000 }); return r; };
  const b = await planBuild({}, rf); await act(b, 'approve');
  ok(names(b).includes('Alpha Traders')); paid = true; b.clock.t += 20 * 60000;     // data is older than the pre-send check
  const r = await b.agent.tick(); const alpha = b.store.st.plan.items.find(i => i.name === 'Alpha Traders');
  eq(alpha.status, 'dropped'); eq(alpha.reason, 'paid in full'); ok(b.transport.sent.every(m => m.phone !== '919811111111'));
  eq(r.action, 'sent'); ok(b.store.st.plan.items.some(i => i.tag === 'new'), 'a replacement was brought up');
});
await t('list: part payment before sending → message shows the new balance', async () => {
  let part = false; const rf = () => { const r = more(0); if (part) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 4000 }); return r; };
  const b = await planBuild({}, rf); await act(b, 'approve');
  ok(/12,000|12000/.test(b.store.st.plan.items[0].text)); part = true; b.clock.t += 20 * 60000;
  await b.agent.tick(); const m = b.transport.sent[0]; eq(m.phone, '919811111111');
  ok(/8,000|8000/.test(m.text) && !/12,000/.test(m.text), m.text);
  ok(/Payment received/.test(b.store.st.plan.items[0].note || ''), 'note explains why it changed');
});
await t('list: part payment on a message you edited → held for you, not sent, not overwritten', async () => {
  let part = false; const rf = () => { const r = more(3); if (part) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 4000 }); return r; };
  const b = await planBuild({}, rf); const a = b.store.st.plan.items[0];
  await act(b, 'edit', a.key, 'Alpha ji, 12000 ka hisaab bhej dein 🙏'); await act(b, 'approve');
  part = true; b.clock.t += 20 * 60000; await b.agent.tick();
  const it = b.store.st.plan.items.find(i => i.name === 'Alpha Traders'); eq(it.status, 'review'); eq(it.text, 'Alpha ji, 12000 ka hisaab bhej dein 🙏');
  ok(b.transport.sent.every(m => m.phone !== '919811111111'), 'nothing sent to Alpha');
  b.clock.t += 6 * 60000; await b.agent.tick(); ok(b.transport.sent.every(m => m.phone !== '919811111111'), 'still held');
  await act(b, 'reset', it.key); const r = b.store.st.plan.items.find(i => i.name === 'Alpha Traders'); eq(r.status, 'queued'); ok(/8,000|8000/.test(r.text), r.text);
});
await t('list: a later follow-up date set in the app takes them off, with the reason', async () => {
  let fu = false; const rf = () => { const r = more(5); if (fu) r['data:followups'].push({ id: 'fu7', partyId: 'G', partyName: 'Eta Both', date: realDay(0), response: 'pays on 13th', followUpDate: '2026-12-13', type: 'payment', status: 'open' }); return r; };
  const b = await planBuild({}, rf); await act(b, 'approve'); fu = true; b.clock.t += 20 * 60000;
  await b.agent.tick(); const g = b.store.st.plan.items.find(i => i.name === 'Eta Both');
  eq(g.status, 'dropped'); eq(g.reason, 'follow-up set for 13 Dec'); ok(b.transport.sent.every(m => m.phone !== '919866666666'));
});
await t('list: "Refresh" action re-reads the data right away', async () => {
  let paid = false; const rf = () => { const r = more(5); if (paid) r['data:payments'].push({ id: 'p9', partyId: 'A', date: realDay(0), amount: 12000 }); return r; };
  const b = await planBuild({}, rf); paid = true;
  await b.agent.applyPlanActions([{ op: 'refresh', day: TODAY }]);
  eq(b.store.st.plan.items.find(i => i.name === 'Alpha Traders').status, 'dropped');
});
await t('list: a customer who replies "kal dunga" or opts out leaves today\'s list', async () => {
  const b = await planBuild({}, () => more(5)); await act(b, 'approve');
  await b.agent.handleInbound({ phone: '919811111111', text: '16 tareekh ko dunga', ts: b.clock.t });
  await b.agent.handleInbound({ phone: '919866666666', text: 'please stop', ts: b.clock.t });
  b.clock.t += 6 * 60000; await b.agent.tick();
  const by = n => b.store.st.plan.items.find(i => i.name === n).status;
  eq(by('Alpha Traders'), 'dropped'); eq(by('Eta Both'), 'dropped');
});
await t('list: actions for another day are ignored; unknown actions too', async () => {
  const b = await planBuild(); const k = b.store.st.plan.items[0].key;
  eq(await b.agent.applyPlanActions([{ op: 'skip', key: k, day: '2026-12-01' }, { op: 'explode', key: k, day: TODAY }]), 0);
  eq(b.store.st.plan.items[0].status, 'queued');
});
await t('list: after the sending window the next day\'s list is built; Sunday is skipped', async () => {
  const b = await build({ cfg: cfgBase({ dayPlan: true }), clock: { t: Date.parse('2026-12-12T13:00:00Z') } });   // Saturday 18:30 IST
  await b.agent.tick(); eq(b.store.st.plan.day, '2026-12-14');                                                        // Monday
});
await t('list: built even while paused (nothing is sent)', async () => {
  const b = await planBuild({}); b.store.st.paused = true; await act(b, 'approve');
  eq((await b.agent.tick()).reason, 'paused by owner'); eq(b.transport.sent.length, 0);
});
await t('list: published without phone numbers; summary counts', async () => {
  const b = await planBuild(); const p = b.agent.publicPlan();
  ok(!JSON.stringify(p).includes('9811111111')); eq(p.items.length, 3); eq(b.agent.snapshot().plan.queued, 3);
});
await t('list: cloud actions are fetched and removed', async () => {
  const calls = []; const fetchImpl = async (u, o) => { calls.push([o.method, u.replace(/^.*rest\/v1/, '')]); return { ok: true, text: async () => (o.method === 'GET' ? JSON.stringify([{ id: 4, op: 'skip', key: 'payment:A' }]) : '') }; };
  const c = createCloud({ url: 'https://x.supabase.co', serviceKey: 'k', userId: 'u1', outboxFile: '/nope', fetchImpl });
  eq((await c.takeActions()).length, 1); await c.deleteActions([4]); await c.publishPlan({ day: TODAY, items: [] });
  ok(calls.some(x => x[0] === 'DELETE' && /id=in\.\(4\)/.test(x[1]))); ok(calls.some(x => x[0] === 'POST' && /agent_plan\?on_conflict/.test(x[1])));
});
await t('list: approval given in shadow mode does not carry over to live', async () => {
  const b = await planBuild({ mode: 'shadow' }); await act(b, 'approve'); ok(b.store.st.plan.approvedAt);
  const live = createAgent({ cfg: cfgBase({ dayPlan: true, mode: 'live' }), loadRows: async () => rows(), loadErp, transport: createFakeTransport(), brain: b.brain, store: b.store, now: () => b.clock.t, rnd: () => 0.5 });
  ok(!b.store.st.plan.approvedAt && b.store.st.plan.items.every(i => !i.ok), 'must be re-approved'); eq((await live.tick()).action, 'idle');
});
await t('list: DAY_PLAN=0 keeps the old send-straight-away behaviour', async () => {
  const b = await build({ cfg: cfgBase({ dayPlan: false }) }); eq((await b.agent.tick()).action, 'sent');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
