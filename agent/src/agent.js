// The agent's day-to-day loop, written so it can be tested without WhatsApp, the AI or the cloud.
import { buildCandidates, pickNext, inr } from './plan.js';
import { canSendOutreach, canReply, nextGapMs, checkDraft, dailyLimit, canPostStatus } from './policy.js';
import { pushConvo } from './agentState.js';
import { normPhone, jidOf } from './phone.js';
import { sanitizeSettings, audienceParties, DEFAULT_AUDIENCE } from '../../src/agentRules.mjs';
import { ist } from './time.js';
import { createDayPlan } from './dayplan.js';

export function createAgent({ cfg, loadRows, loadErp, transport, brain, store, now = () => Date.now(), rnd = Math.random, log = () => {} }) {
  const { st, save, event } = store;
  st.promises ||= {};
  let erp = null, cands = { payment: [], sales: [] }, refreshedAt = 0, nextSendAt = 0, failures = 0, lastTickAt = 0, dirty = false;
  const startedAt = now();
  const dp = createDayPlan({ cfg, st, save, event, brain, now, getErp: () => erp });
  // everything that changes the day's list or sends a message runs one at a time
  let chain = Promise.resolve(), tickRunning = false;
  const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const revalidateIfNew = async () => { if (dirty) { dirty = false; await dp.revalidate(); } };

  // switching shadow → live must not inherit "contacted 2 days ago" from pretend sends
  if (st.modeSeen && st.modeSeen !== cfg.mode) { st.lastOut = {}; st.unanswered = {}; st.firstOutreachYmd = null; event({ ts: now(), type: 'mode-change', from: st.modeSeen, to: cfg.mode });
    if (st.plan) { st.plan.approvedAt = null; for (const i of st.plan.items) if (i.status === 'queued') i.ok = false; }   // an approval given in shadow mode must not carry over to real sending
  }
  st.modeSeen = cfg.mode;

  // Limits / rules / instructions saved in the app (clamped to hard ceilings) override the .env defaults.
  function applySettings(raw, announce = true) {
    const s = sanitizeSettings(raw);
    Object.assign(cfg, s.limits); brain.setRules?.(s.rules); brain.setInstructions?.(s.instructions);
    st.settings = raw; if (announce) { event({ ts: now(), type: 'settings', note: 'settings updated from the app' }); save(); }
  }
  if (st.settings) applySettings(st.settings, false);

  async function refresh(force = false, maxAgeMs = cfg.refreshMinutes * 60000) {
    if (!force && erp && now() - refreshedAt < maxAgeMs) return;
    erp = await loadErp(await loadRows());
    brain.setErp?.(erp);
    cands = buildCandidates(erp, cfg, now(), { promises: st.promises });
    refreshedAt = now(); dirty = true;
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
    if (tickRunning) return { action: 'busy' };
    tickRunning = true;
    try { return await serial(() => cfg.dayPlan ? tickPlan() : tickDirect()); } finally { tickRunning = false; }
  }

  // The normal way: send from the day's list, but only what you approved, re-checked against the latest data.
  async function tickPlan() {
    lastTickAt = now();
    await refresh(); await revalidateIfNew(); await dp.ensurePlan();
    await maybeSummary();
    if (now() < nextSendAt) return { action: 'waiting' };
    const plan = st.plan, today = ist(now()).ymd;
    if (!plan || plan.day !== today) return { action: 'idle', reason: plan ? `list is for ${plan.day}` : 'no list yet' };
    if (!plan.approvedAt) return { action: 'idle', reason: 'waiting for your approval of the list' };
    for (let guard = 0; guard < 12; guard++) {
      const it = dp.nextItem(plan);
      if (!it) return { action: 'idle', reason: 'list finished' };
      const gate = canSendOutreach({ cand: dp.candOf(it), now: now(), cfg, st });
      if (!gate.ok) {
        if (dp.HARD.includes(gate.reason)) return { action: 'idle', reason: gate.reason };
        dp.drop(it, gate.reason); const c = dp.candsFor(plan); if (c) await dp.fill(plan, c, true); save(); continue;
      }
      if (now() - refreshedAt > cfg.sendRefreshMinutes * 60000) {          // last look at the latest numbers before this message goes out
        await refresh(true); await revalidateIfNew();
        if (dp.nextItem(plan) !== it) continue;
      }
      const ok = dp.draftCheck(it, it.text);
      if (!ok.ok) { event({ ts: now(), type: 'draft-rejected', name: it.name, reason: ok.reason }); it.status = 'review'; it.note = 'This message was held: ' + ok.reason; save(); continue; }
      it.status = 'sending'; save();
      const sent = await deliver({ phone: it.phone, text: it.text, kind: it.kind, cand: { partyId: it.partyId, name: it.name } });
      if (sent) { it.status = 'sent'; it.sentAt = now(); it.sentMode = cfg.mode; it.tag = null; }
      else { it.status = 'queued'; it.fails = (it.fails || 0) + 1; if (it.fails >= 2) { it.status = 'review'; it.note = 'Sending failed twice — check the number'; } }
      save();
      nextSendAt = now() + nextGapMs(cfg, rnd);
      return sent ? { action: 'sent', to: it.name, kind: it.kind, source: it.edited ? 'edited by you' : it.source } : { action: 'failed', to: it.name };
    }
    return { action: 'idle', reason: 'nobody eligible' };
  }

  async function tickDirect() {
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
    if (d.optout || d.promiseDate) dirty = true;           // takes them off today's list at the next check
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

  // Status posts (photo + caption) that you approved in the app. One at a time, within hours, daily cap and gap.
  async function tickStatus(cloud, fetchImpl = fetch) {
    if (cfg.mode === 'off') return { action: 'off' };
    await refresh();
    const g = canPostStatus({ now: now(), cfg, st });
    if (!g.ok) return { action: 'idle', reason: g.reason };
    const post = ((await cloud.duePosts()) || [])[0];
    if (!post) return { action: 'none' };
    if (!(await cloud.claimPost(post.id))) return { action: 'claimed-elsewhere' };
    const iso = () => new Date(now()).toISOString();
    const fail = async error => { await cloud.finishPost(post.id, { status: 'failed', error }); event({ ts: now(), type: 'status', status: 'failed', text: post.caption, note: error, postId: post.id }); return { action: 'failed', error }; };
    const caption = String(post.caption || '').trim();
    if (!post.image_url || !/^https:\/\//.test(post.image_url)) return fail('This post has no photo');
    if (caption.length > 1000) return fail('The caption is too long');
    const audience = post.audience || DEFAULT_AUDIENCE;
    let phones = audienceParties(erp.state.parties, audience, st.optouts).map(p => p.phone);
    if (audience.mode === 'all' && cfg.mode === 'live' && transport && transport.knownContacts) phones = [...new Set([...phones, ...transport.knownContacts().filter(x => !st.optouts.includes(x))])];
    if (!phones.length) return fail('Nobody in the chosen audience has a usable WhatsApp number');
    st.statusLog ||= [];
    if (cfg.mode !== 'live') {                                  // shadow: show what would have been posted, touch nothing
      await cloud.finishPost(post.id, { status: 'would-post', viewers: phones.length, posted_at: iso() });
      st.statusLog.push({ ts: now(), mode: cfg.mode }); event({ ts: now(), type: 'status', status: 'would-post', text: caption, postId: post.id, viewers: phones.length, mode: cfg.mode }); save();
      return { action: 'would-post', viewers: phones.length };
    }
    let buf;
    try {
      const res = await fetchImpl(post.image_url); if (!res.ok) throw new Error('HTTP ' + res.status);
      const type = (res.headers && res.headers.get && res.headers.get('content-type')) || ''; if (type && !/^image\//.test(type)) throw new Error('that link is not an image');
      buf = Buffer.from(await res.arrayBuffer()); if (buf.length > 8000000) throw new Error('the image is over 8 MB');
    } catch (e) { return fail('Could not download the photo: ' + (e.message || e)); }
    try { await transport.sendStatus({ image: buf, caption, jids: phones.map(jidOf) }); }
    catch (e) { return fail('WhatsApp did not accept the post: ' + (e.message || e)); }
    await cloud.finishPost(post.id, { status: 'posted', viewers: phones.length, posted_at: iso() });
    st.statusLog.push({ ts: now(), mode: cfg.mode }); event({ ts: now(), type: 'status', status: 'posted', text: caption, postId: post.id, viewers: phones.length, mode: cfg.mode }); save();
    return { action: 'posted', viewers: phones.length };
  }

  // skip / edit / approve ... coming from the app's list
  async function applyPlanActions(list) {
    return serial(async () => {
      let n = 0;
      for (const a of list) {
        if (a.op === 'refresh') { await refresh(true); await revalidateIfNew(); n++; continue; }
        try { if (await dp.applyAction(a)) n++; } catch (e) { event({ ts: now(), type: 'plan', status: 'action-failed', note: String(e.message || e).slice(0, 120) }); }
      }
      return n;
    });
  }

  // what the app's Agent screen shows at the top
  function snapshot() {
    const today = ist(now()).ymd, mine = st.log.filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today && e.status !== 'failed');
    return {
      v: 1, mode: cfg.mode, plan: dp.summary(), paused: !!(st.paused || st.appPaused), pausedBy: st.appPaused ? 'app' : st.paused ? 'owner/auto' : null,
      startedAt: new Date(startedAt).toISOString(), lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      candidates: { payment: cands.payment.filter(c => c.phone).length, sales: cands.sales.filter(c => c.phone).length },
      today: { payment: mine.filter(e => e.dir === 'out' && e.kind === 'payment').length, sales: mine.filter(e => e.dir === 'out' && e.kind === 'sales').length,
        replies: mine.filter(e => e.dir === 'out' && e.kind === 'reply').length, inbound: mine.filter(e => e.dir === 'in').length },
      postsToday: (st.statusLog || []).filter(e => e.mode === cfg.mode && ist(e.ts).ymd === today).length, postLimit: cfg.maxPostsPerDay,
      limitToday: dailyLimit(cfg, st, now()), waitingForYou: st.escalations.filter(e => !e.done).length,
    };
  }
  function applyCommand(cmd) {
    if (cmd === 'pause') st.appPaused = true;
    else if (cmd === 'resume') { st.appPaused = false; st.paused = false; failures = 0; }
    else return;
    event({ ts: now(), type: 'control', note: `${cmd} from the app` }); save();
  }

  return { refresh, tick, tickStatus, handleInbound, applyPlanActions, publicPlan: dp.publicPlan, get plan() { return st.plan; }, statusText, snapshot, applyCommand, applySettings, get cands() { return cands; }, st };
}
