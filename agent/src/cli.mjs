// Read-only helpers. Nothing here sends a message or writes anything.
//   node src/cli.mjs plan <backup.json>   — who would be contacted, and the message (your own templates)
import { loadErp } from './erpData.js';
import { loadConfig } from './config.js';
import { buildCandidates, inr } from './plan.js';
import { createBrain } from './brain.js';
import { readFileSync } from 'node:fs';

const [cmd, file, flag] = process.argv.slice(2);
if (cmd === 'plan') {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  const erp = await loadErp(d.data || d);
  const cfg = flag === '--ai' ? loadConfig() : { ...loadConfig(), apiKey: '' };      // --ai uses the key in .env (sends 3 customers' details to the AI, nothing to WhatsApp)
  const c = buildCandidates(erp, cfg, Date.now());
  const noPhone = c.payment.filter(x => !x.phone).length;
  console.log(`\nCustomers overdue on payment : ${c.payment.length}  (${c.payment.length - noPhone} reachable, ${noPhone} without a valid mobile number)`);
  console.log(`Total overdue amount         : ${inr(c.payment.reduce((a, x) => a + x.overdueAmount, 0))}`);
  console.log(`Sales check-in candidates    : ${c.sales.length}  (${c.sales.filter(x => x.phone).length} reachable)`);
  console.log(`At ${cfg.maxNewPerDay} new messages/day, the payment list alone takes ~${Math.ceil(c.payment.filter(x => x.phone).length / cfg.maxNewPerDay)} working days to work through once.\n`);
  const brain = createBrain({ cfg, erp });
  for (const x of [...c.payment.filter(y => y.phone).slice(0, 3), ...c.sales.filter(y => y.phone).slice(0, 2)]) {
    const m = await brain.composeOutreach(x);
    console.log(`── ${x.kind.toUpperCase()} → ${x.name} [written by: ${m.source}${m.aiError ? ', AI error: ' + m.aiError : ''}${m.aiRejected ? ', AI draft rejected: ' + m.aiRejected : ''}] ──\n${m.text}\n`);
  }
}

// node src/cli.mjs report [YYYY-MM-DD]  — readable view of what the agent did (or would have done) that day
if (cmd === 'report') {
  const { readFileSync, existsSync } = await import('node:fs');
  const { loadConfig: lc } = await import('./config.js');
  const f = lc().stateDir + 'outbox.jsonl';
  if (!existsSync(f)) { console.log('Nothing yet — the agent writes its first line when it sends (or would send) a message, from 10:00 IST on a working day.'); process.exit(0); }
  const day = file || new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => new Date(Date.parse(r.at) + 5.5 * 3600000).toISOString().slice(0, 10) === day);
  const tm = r => new Date(Date.parse(r.at) + 5.5 * 3600000).toISOString().slice(11, 16);
  console.log(`\n=== Agent activity for ${day} (${rows.length} entries) ===`);
  for (const r of rows) {
    if (r.type === 'message') console.log(`\n[${tm(r)}] ${r.dir === 'in' ? '⬅ FROM' : '➡ ' + (r.status === 'would-send' ? 'WOULD SEND to' : r.status === 'sent' ? 'SENT to' : r.status.toUpperCase() + ' to')} ${r.name || r.phone}  (${r.kind || 'incoming'})\n${String(r.text).split('\n').map(x => '     ' + x).join('\n')}`);
    else console.log(`\n[${tm(r)}] · ${r.type}${r.name ? ' — ' + r.name : ''}${r.reason ? ': ' + r.reason : ''}${r.intent ? ' (' + r.intent + ')' : ''}`);
  }
  console.log('');
}
