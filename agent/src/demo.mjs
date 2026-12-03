// "Trailer": plays one working day on your REAL data with a pretend WhatsApp and a temporary memory.
// Nothing is sent to anyone and the real agent's state is untouched.   node src/demo.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { loadConfig } from './config.js';
import { loadErp, fetchCloudRows } from './erpData.js';
import { createBrain } from './brain.js';
import { openState } from './agentState.js';
import { createAgent } from './agent.js';
import { createFakeTransport } from './transport/fake.js';
import { ist } from './time.js';

const base = loadConfig();
const cfg = { ...base, mode: 'live', stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-demo-')) + '/' };
const rows = await fetchCloudRows({ url: cfg.supabaseUrl, serviceKey: cfg.serviceKey, userId: cfg.ownerUserId });
const ymd = ist(Date.now()).ymd;
let clock = Date.parse(`${ymd}T04:30:00Z`);                         // 10:00 IST
const hhmm = () => new Date(clock + 5.5 * 3600000).toISOString().slice(11, 16);
const transport = createFakeTransport();
const store = openState(cfg.stateDir);
const brain = createBrain({ cfg: { ...cfg, apiKey: base.apiKey } });
const agent = createAgent({ cfg, loadRows: async () => rows, loadErp, transport, brain, store, now: () => clock, rnd: () => 0.4 });
const nameOf = p => agent.cands.payment.concat(agent.cands.sales).find(c => c.phone === p)?.name || (p === cfg.ownerPhone ? 'YOU (owner)' : p);
const show = (title, text) => console.log(`\n[${hhmm()}] ${title}\n${text.split('\n').map(l => '    │ ' + l).join('\n')}`);

console.log(`Simulated day: ${ymd}. AI is ${brain.hasAI ? 'ON' : 'OFF (your own templates)'}. Daily limit on day 1: ${cfg.rampStart} new conversations.\n`);
let shown = 0;
const flush = () => { while (shown < transport.sent.length) { const m = transport.sent[shown++]; show(`➡ to ${nameOf(m.phone)}`, m.text); } };

while (clock < Date.parse(`${ymd}T12:30:00Z`)) {                    // until 18:00 IST
  const r = await agent.tick(); flush();
  if (r.action === 'idle' && /limit/.test(r.reason || '')) break;
  clock += 30000;
}
console.log(`\n──── ${hhmm()}: the day's limit is reached — it stops sending (${store.st.log.filter(e => e.dir === 'out' && e.kind === 'payment' || e.kind === 'sales').length} new conversations today) ────`);

const first = store.st.log.filter(e => e.dir === 'out' && (e.kind === 'payment' || e.kind === 'sales')).slice(0, 3);
const replies = ['bhaiya kal tak kar dunga', 'bill galat hai, maine pehle hi payment kar diya tha', 'stop'];
clock = Date.parse(`${ymd}T06:30:00Z`);                              // 12:00 IST — customers answer
console.log('\n──── Customers start replying (scripted examples) ────');
for (let i = 0; i < first.length; i++) {
  show(`⬅ ${nameOf(first[i].phone)} writes`, replies[i]);
  await agent.handleInbound({ phone: first[i].phone, text: replies[i], ts: clock });
  flush(); clock += 120000;
}
clock = Date.parse(`${ymd}T13:35:00Z`);                              // 19:05 IST
await agent.tick(); flush();
console.log(`\n──── What the agent remembers ────\nPromises noted: ${store.st.notes.map(n => `${n.name} → ${n.followUpDate}`).join(', ') || 'none'}\nOpted out: ${store.st.optouts.length}   Waiting for you: ${store.st.escalations.filter(e => !e.done).length}\nCustomers left alone until their promised date: ${Object.keys(store.st.promises).length}`);
fs.rmSync(cfg.stateDir, { recursive: true, force: true });
