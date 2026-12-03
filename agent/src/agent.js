// The agent's day-to-day loop, written so it can be tested without WhatsApp, the AI or the cloud.
import { buildCandidates, pickNext, inr } from './plan.js';
import { canSendOutreach, canReply, nextGapMs, checkDraft, dailyLimit } from './policy.js';
import { pushConvo } from './agentState.js';
import { normPhone } from './phone.js';
import { sanitizeSettings } from '../../src/agentRules.mjs';
import { ist } from './time.js';

export function createAgent({ cfg, loadRows, loadErp, transport, brain, store, now = () => Date.now(), rnd = Math.random, log = () => {} }) {
  const { st, save, event } = store;
  st.promises ||= {};
  let erp = null, cands = { payment: [], sales: [] }, refreshedAt = 0, nextSendAt = 0, failures = 0, lastTickAt = 0;
  const startedAt = now();

  // switching shadow → live must not inherit "contacted 2 days ago" from pretend sends
  if (st.modeSeen && st.modeSeen !== cfg.mode) { st.lastOut = {}; st.unanswered = {}; st.firstOutreachYmd = null; event({ ts: now(), type: 'mode-change', from: st.modeSeen, to: cfg.mode }); }
  st.modeSeen = cfg.mode;

  // Limits / rules / instructions saved in the app (clamped to hard ceilings) override the .env defaults.
  function applySettings(raw, announce = true) {
    const s = sanitizeSettings(raw);
    Object.assign(cfg, s.limits); brain.setRules?.(s.rules); brain.setInstructions?.(s.instructions);
    st.settings = raw; if (announce) { event({ ts: now(), type: 'settings', note: 'settings updated from the app' }); save(); }
  }
  if (st.settings) applySettings(st.settings, false);

  async function refresh(force = false) {
    if (!force && erp && now() - refreshedAt < cfg.refreshMinutes * 60000) return;
    erp = await loadErp(await loadRows());
    brain.setErp?.(erp);
    cands = buildCandidates(erp, cfg, now(), { promises: st.promises });
    refreshedAt = now();
    log(`refreshed: ${cands.payment.length} payment and ${cands.sales.length} sales candidates`);
  }

  async function deliver({ phone, text, kind, cand }) {
    const ts = now();
    let status = 'would-send';
    if (cfg.mode === 'live') {
      try { await transport.send(phone, text); status = 'sent'; failures = 0; }
      catch (e) {
        status = 'failed'; failures++;
        event({ ts, type: 'send-failed', phone, error: String(e.message || e) });
        if (failures >= 3) { st.paused = true; event({ ts, type: 'auto-paused', reason: '3 sends failed in a row' }); }
      }
    }
    st.log.push({ ts, phone, kind, dir: 'out', mode: cfg.mode, status, partyId: cand?.partyId, text });
    event({ ts, type: 'message', dir: 'out', kind, mode: cfg.mode, status, phone, name: cand?.name, text });
    if (status !== 'failed') {
      if (kind === 'payment' || kind === 'sales') {
        st.firstOutreachYmd ||= ist(ts).ymd;
        st.outreachSeq = (st.outreachSeq || 0) + 1;
        (st.lastOut[phone] ||= {})[kind] = ts;
        if (kind === 'payment') st.unanswered[phone] = (st.unanswered[phone] || 0) + 1;
      }
      if (kind !== 'owner') pushConvo(st, phone, 'us', text, ts);
    }
    save();
    return status !== 'failed';
  }

  async function notifyOwner(text) {
    if (!cfg.ownerPhone) { event({ ts: now(), type: 'owner-note-unsent', text }); return; }
    await deliver({ phone: cfg.ownerPhone, text, kind: 'owner' });
  }

  // One step of outreach: at most one message, and only when every rule allows it.
  async function tick() {
    if (cfg.mode === 'off') return { action: 'off' };
    lastTickAt = now();
    await refresh();
    await maybeSummary();
    if (now() < nextSendAt) return { action: 'waiting' };
    const { cand, stop, skipped } = pickNext(cands, c => canSendOutreach({ cand: c, now: now(), cfg, st }), { seq: st.outreachSeq || 0, salesEvery: cfg.salesEvery });
    if (!cand) return { action: 'idle', reason: stop || 'nobody eligible', skipped };
    const msg = await brain.composeOutreach(cand);
    const ok = checkDraft(msg.text, cand.kind === 'payment' ? cand : { ...cand, balance: 0, bills: [] });
    if (!ok.ok) { event({ ts: now(), type: 'draft-rejected', name: cand.name, reason: ok.reason }); nextSendAt = now() + 60000; return { action: 'rejected', reason: ok.reason }; }
    await deliver({ phone: cand.phone, text: msg.text, kind: cand.kind, cand });
    nextSendAt = now() + nextGapMs(cfg, rnd);
    return { action: 'sent', to: cand.name, kind: cand.kind, source: msg.source };
  }

  const ownerCommand = async text => {
    const t = text.trim().toLowerCase();
    if (/^(pause|stop agent|rok do)\b/.test(t)) { st.paused = true; save(); await notifyOwner('⏸ Agent paused. Send "resume" to start again.'); return true; }
    if (/^(resume|start agent|chalu)\b/.test(t)) { st.paused = false; failures = 0; save(); await notifyOwner('▶️ Agent resumed.'); return true; }
    if (/^status\b/.test(t)) { await notifyOwner(statusText()); return true; }
    return false;
  };
  function statusText() {
    const today = ist(now()).ymd, mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today);
    return `Agent ${st.paused ? 'PAUSED' : cfg.mode.toUpperCase()}\nToday: ${mine.filter(e => e.dir === 'out' && e.kind === 'payment').length} payment, ${mine.filter(e => e.dir === 'out' && e.kind === 'sales').length} sales, ${mine.filter(e => e.kind === 'reply').length} replies\nWaiting for you: ${st.escalations.filter(e => !e.done).length}`;
  }

  async function handleInbound({ phone, text, ts = now() }) {
    if (cfg.ownerPhone && phone === cfg.ownerPhone) { await ownerCommand(text); return { action: 'owner-command' }; }
    await refresh();
    const party = erp.state.parties.find(p => normPhone(p.phone) === phone);
    st.log.push({ ts, phone, kind: 'inbound', dir: 'in', mode: cfg.mode, text, partyId: party?.id });
    event({ ts, type: 'message', dir: 'in', phone, name: party?.name, text });
    if (!party) { save(); return { action: 'unknown-number' }; }   // never reply to numbers that are not in your parties list
    st.unanswered[phone] = 0;
    pushConvo(st, phone, 'them', text, ts);
    const cand = [...cands.payment, ...cands.sales].find(c => c.partyId === party.id) ||
      { kind: 'payment', partyId: party.id, name: party.name, phone, balance: Math.max(0, erp.getCustomerBal(party.id)), overdueAmount: 0, bills: [] };
    const d = await brain.decideReply({ cand, history: st.convos[phone] || [], inbound: text, now: now() });
    event({ ts: now(), type: 'decision', name: party.name, intent: d.intent, rule: d.rule, promiseDate: d.promiseDate, escalate: d.escalate, note: d.note });
    if (d.optout && !st.optouts.includes(phone)) st.optouts.push(phone);
    if (d.promiseDate) {
      st.promises[party.id] = d.promiseDate; st.notes.push({ ts, partyId: party.id, name: party.name, type: 'payment', response: text, followUpDate: d.promiseDate, status: 'open' });
      event({ ts: now(), type: 'promise', partyId: party.id, name: party.name, phone, response: text, followUpDate: d.promiseDate });
    }
    if (d.reply) {
      const can = d.optout ? { ok: true } : canReply({ phone, now: now(), cfg, st });
      if (can.ok) await deliver({ phone, text: d.reply, kind: 'reply', cand });
      else event({ ts: now(), type: 'reply-blocked', name: party.name, reason: can.reason });
    }
    if (d.escalate) {
      st.escalations.push({ ts, partyId: party.id, name: party.name, phone, text, note: d.note, done: false });
      event({ ts: now(), type: 'escalation', partyId: party.id, name: party.name, phone, text, note: d.note, intent: d.intent });
      await notifyOwner(`⚠️ ${party.name} (+${phone}) wrote:\n"${text}"${d.note && d.note !== text ? '\n\n' + d.note : ''}${cand.balance ? `\n\nOutstanding: ${inr(cand.balance)}` : ''}`);
    }
    save();
    return { action: 'handled', intent: d.intent, escalated: d.escalate, replied: !!d.reply };
  }

  async function maybeSummary() {
    const t = ist(now());
    if (t.hour < 19 || t.hour >= 22 || st.lastSummaryYmd === t.ymd || !cfg.ownerPhone) return;
    st.lastSummaryYmd = t.ymd; save();
    const mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === t.ymd);
    const waiting = st.escalations.filter(e => !e.done);
    await notifyOwner(`📋 Agent summary — ${t.ymd}\nPayment reminders: ${mine.filter(e => e.kind === 'payment' && e.dir === 'out').length}\nSales follow-ups: ${mine.filter(e => e.kind === 'sales' && e.dir === 'out').length}\nCustomer replies: ${mine.filter(e => e.dir === 'in').length}\nPromises noted: ${st.notes.filter(n => ist(n.ts).ymd === t.ymd).length}\nNeed you: ${waiting.length}${waiting.slice(-5).map(w => `\n• ${w.name}: ${w.note || w.text}`).join('')}`);
  }

  // what the app's Agent screen shows at the top
  function snapshot() {
    const today = ist(now()).ymd, mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today && e.status !== 'failed');
    return {
      v: 1, mode: cfg.mode, paused: !!(st.paused || st.appPaused), pausedBy: st.appPaused ? 'app' : st.paused ? 'owner/auto' : null,
      startedAt: new Date(startedAt).toISOString(), lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      candidates: { payment: cands.payment.filter(c => c.phone).length, sales: cands.sales.filter(c => c.phone).length },
      today: { payment: mine.filter(e => e.dir === 'out' && e.kind === 'payment').length, sales: mine.filter(e => e.dir === 'out' && e.kind === 'sales').length,
        replies: mine.filter(e => e.dir === 'out' && e.kind === 'reply').length, inbound: mine.filter(e => e.dir === 'in').length },
      limitToday: dailyLimit(cfg, st, now()), waitingForYou: st.escalations.filter(e => !e.done).length,
    };
  }
  function applyCommand(cmd) {
    if (cmd === 'pause') st.appPaused = true;
    else if (cmd === 'resume') { st.appPaused = false; st.paused = false; failures = 0; }
    else return;
    event({ ts: now(), type: 'control', note: `${cmd} from the app` }); save();
  }

  return { refresh, tick, handleInbound, statusText, snapshot, applyCommand, applySettings, get cands() { return cands; }, st };
}
