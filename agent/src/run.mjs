// Starts the agent. MODE=shadow (default) never touches WhatsApp: it only writes what it WOULD send to state/outbox.jsonl.
import fs from 'node:fs';
import { loadConfig } from './config.js';
import { loadErp, fetchCloudRows } from './erpData.js';
import { createBrain } from './brain.js';
import { openState } from './agentState.js';
import { createAgent } from './agent.js';

const cfg = loadConfig();
const log = (...a) => console.log(new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }), '|', ...a);
if (!fs.existsSync(new URL('../dist/erp-core.mjs', import.meta.url))) { console.error('Run "npm run build:core" first.'); process.exit(1); }

const loadRows = async () => {
  if (cfg.exportFile) { const d = JSON.parse(fs.readFileSync(cfg.exportFile, 'utf8')); return d.data || d; }
  if (!cfg.supabaseUrl || !cfg.serviceKey) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in agent/.env');
  return fetchCloudRows({ url: cfg.supabaseUrl, serviceKey: cfg.serviceKey, userId: cfg.ownerUserId });
};

let transport = null;
if (cfg.mode === 'live') {
  if (!cfg.ownerPhone) { console.error('MODE=live needs OWNER_PHONE (it receives escalations and can pause the agent).'); process.exit(1); }
  const { createBaileysTransport } = await import('./transport/baileys.js');
  transport = createBaileysTransport({ log });
}
const store = openState(cfg.stateDir);
const brain = createBrain({ cfg });
const agent = createAgent({ cfg, loadRows, loadErp, transport, brain, store, log });
log(`agent starting — mode=${cfg.mode}, AI=${brain.hasAI ? cfg.model : 'off (using your templates)'}, paused=${store.st.paused}`);

if (transport) await transport.start(m => agent.handleInbound(m).catch(e => log('inbound error', e.message)));
const loop = async () => {
  try { const r = await agent.tick(); if (r.action === 'sent') log(`${cfg.mode === 'live' ? 'sent' : 'would send'} ${r.kind} message to ${r.to} (${r.source})`); }
  catch (e) { log('tick error:', e.message); }
};
await loop();
setInterval(loop, 30000);
process.on('SIGINT', async () => { log('stopping'); await transport?.stop(); process.exit(0); });
