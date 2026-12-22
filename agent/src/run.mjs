// Starts the agent. MODE=shadow (default) never touches WhatsApp: it only writes what it WOULD send to state/outbox.jsonl.
import fs from 'node:fs';
import { loadConfig } from './config.js';
import { loadErp, fetchCloudRows } from './erpData.js';
import { createBrain } from './brain.js';
import { openState } from './agentState.js';
import { createAgent } from './agent.js';
import { createCloud } from './cloud.js';
import { createErpWriter } from './erpWrite.js';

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
const erpWriter = !cfg.exportFile && cfg.supabaseUrl && cfg.serviceKey ? createErpWriter({ url: cfg.supabaseUrl, serviceKey: cfg.serviceKey, userId: cfg.ownerUserId }) : null;
const agent = createAgent({ cfg, loadRows, loadErp, transport, brain, store, erpWriter, log });
log(`agent starting — mode=${cfg.mode}, AI=${brain.hasAI ? cfg.model : 'off (using your templates)'}, paused=${store.st.paused}`);

if (transport) await transport.start(async m => {
  const where = m.selfChat ? '"message yourself"' : m.orderGroup ? 'group ' + m.orderGroup : null;      // what YOU write is traced, so a silent one can be found
  const first = String(m.text || '').split('\n')[0].slice(0, 20);
  if (where) log(`you wrote in ${where}: "${first}" (${String(m.text || '').split('\n').length} line(s))`);
  try { const r = await agent.handleInbound(m); if (where) log(`  handled: ${r && r.action}`); }
  catch (e) { log('inbound error', e.message); }
});
const loop = async () => {
  try { const r = await agent.tick(); if (r.action === 'sent') log(`${cfg.mode === 'live' ? 'sent' : 'would send'} ${r.kind} message to ${r.to} (${r.source})`); }
  catch (e) { log('tick error:', e.message); }
};
await loop();
setInterval(loop, 30000);

// Keep the app's "Agent" screen up to date: upload new activity, send a heartbeat, and obey pause/resume from the app.
if (!cfg.exportFile && cfg.supabaseUrl && cfg.serviceKey) {
  const cloud = createCloud({ url: cfg.supabaseUrl, serviceKey: cfg.serviceKey, userId: cfg.ownerUserId, outboxFile: cfg.stateDir + 'outbox.jsonl', log });
  let lastCloudErr = '', lastSettingsAt = '', settingsErrLogged = false, statusErrLogged = false, planErrLogged = false, lastPlanJson = '';
  cloud.resetStuckPosts().catch(() => {});
  let syncing = false, ordersTok = null;
  // a new Sales Order should reach the dispatch group within seconds: watch just the orders' version (a tiny read)
  const ordersVersion = async () => { const r = await fetch(`${cfg.supabaseUrl.replace(/\/$/, '')}/rest/v1/kv_store?select=updated_at&key=eq.data:orders${cfg.ownerUserId ? `&user_id=eq.${cfg.ownerUserId}` : ''}`, { headers: { apikey: cfg.serviceKey, Authorization: 'Bearer ' + cfg.serviceKey } }); const j = await r.json(); return Array.isArray(j) && j[0] ? j[0].updated_at : null; };                                   // a round (with a Status burst) can outlast the 20-second timer: never run two at once
  // the day's list: apply your skip / edit / approve / tone taps, then publish the list. Also run every few seconds on its own,
  // so a tap in the app shows its result at once instead of at the next full round.
  let planBusy = false;
  const planSync = async () => {
    if (planBusy) return; planBusy = true;
    try {
      const acts = await cloud.takeActions();
      if (acts.length) { const n = await agent.applyPlanActions(acts); await cloud.deleteActions(acts.map(a => a.id)); log(`list: applied ${n} change${n === 1 ? '' : 's'} from the app`); }
      const pub = agent.publicPlan(), json = JSON.stringify(pub);
      if (pub && json !== lastPlanJson) { await cloud.publishPlan(pub); lastPlanJson = json; }
      planErrLogged = false;
    } catch (e) { if (!planErrLogged) { log('list sync problem (the rest keeps working):', cloud.missingTables ? 'run the updated supabase/agent_tables.sql' : String(e.message || e).slice(0, 140)); planErrLogged = true; } }
    finally { planBusy = false; }
  };
  const sync = async () => {
    if (syncing) return; syncing = true;
    try {
      try { const tok = await ordersVersion(); if (tok && tok !== ordersTok) { if (ordersTok) { await agent.ordersChanged(); log('orders changed in the ERP'); } ordersTok = tok; } } catch (e) { log('orders check problem:', String(e.message || e).slice(0, 100)); }
      const cmd = await cloud.takeCommand(); if (cmd) { agent.applyCommand(cmd); log(`command from the app: ${cmd}`); }
      let cs = null;
      try { cs = await cloud.readSettings(); } catch (e) { if (!settingsErrLogged) { log('could not read settings from the app (the rest keeps working):', String(e.message || e).slice(0, 120)); settingsErrLogged = true; } }
      if (cs && cs.settings_at !== lastSettingsAt) { settingsErrLogged = false; if (lastSettingsAt || JSON.stringify(cs.settings) !== JSON.stringify(store.st.settings || null)) { agent.applySettings(cs.settings); log('settings updated from the app'); } lastSettingsAt = cs.settings_at; }
      const next = await cloud.flush(store.st.cloudCursor || 0);
      if (next !== store.st.cloudCursor) { store.st.cloudCursor = next; store.save(); }
      await planSync();
      await cloud.heartbeat(agent.snapshot());
      try {                                                  // Status: one post per round; with 0 minutes between posts, all that are due go out together (a few seconds apart)
        for (let i = 0; i < 40; i++) {
          const r = await agent.tickStatus(cloud); if (['posted', 'would-post', 'failed'].includes(r.action)) log(`status post: ${r.action}${r.viewers ? ' (' + r.viewers + ' people)' : ''}${r.error ? ' — ' + r.error : ''}`);
          if (!['posted', 'would-post', 'failed'].includes(r.action) || cfg.statusGapMinutes > 0) break;
          await new Promise(res => setTimeout(res, 4000 + Math.random() * 4000));
        }
      }
      catch (e) { const m = String(e.message || e); if (!/agent_posts/.test(m) || !statusErrLogged) { log('status check problem (the rest keeps working):', m.slice(0, 140)); statusErrLogged = true; } }
      lastCloudErr = '';
    } catch (e) {
      const m = String(e.message || e);
      if (m !== lastCloudErr) { log('app sync problem (will retry):', cloud.missingTables ? 'the agent tables are missing — run supabase/agent_tables.sql in Supabase' : m); lastCloudErr = m; }
    } finally { syncing = false; }
  };
  setInterval(sync, 20000); sync();
  setInterval(() => { if (!syncing) planSync(); }, 3000);
}
process.on('SIGINT', async () => { log('stopping'); await transport?.stop(); process.exit(0); });
