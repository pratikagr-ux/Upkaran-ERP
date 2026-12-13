// Sends the agent's activity to the Upkaran cloud database so the "Agent" screen in the app can show it,
// and reads the pause/resume command from that screen. All calls are small; failures are logged and retried
// on the next round — the local outbox.jsonl is the permanent record and nothing is lost if the cloud is down.
import fs from 'node:fs';
import { ist } from './time.js';
import { toJson } from './json.js';

// Is this approved post due now? One-time: no time set, or its time has come. Daily set: active, today is one of its days,
// its start time has passed (IST) and it has not gone out today.
export function isPostDue(p, nowMs) {
  if (p.status !== 'approved') return false;
  if (!p.repeat) return !p.schedule_at || Date.parse(p.schedule_at) <= nowMs;
  const t = ist(nowMs), days = Array.isArray(p.repeat.days) && p.repeat.days.length ? p.repeat.days : [0, 1, 2, 3, 4, 5, 6];
  if (p.active === false || p.last_day === t.ymd || !days.includes(t.dow)) return false;
  const hm = String(t.hour).padStart(2, '0') + ':' + String(t.minute).padStart(2, '0');
  return !p.repeat.time || p.repeat.time <= hm;
}

export function createCloud({ url, serviceKey, userId = '', outboxFile, log = () => {}, fetchImpl = fetch }) {
  const base = url.replace(/\/$/, '') + '/rest/v1';
  const H = (extra = {}) => ({ apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json', ...extra });
  let uid = userId, missingTables = false;

  async function api(method, pathAndQuery, body, prefer) {
    const res = await fetchImpl(base + pathAndQuery, { method, headers: H(prefer ? { Prefer: prefer } : {}), body: body === undefined ? undefined : toJson(body) });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      if (/42P01|does not exist|PGRST205/.test(t)) missingTables = true;
      throw new Error(`cloud ${method} ${pathAndQuery.split('?')[0]} → HTTP ${res.status} ${t.slice(0, 160)}`);
    }
    missingTables = false;
    const txt = await res.text();
    return txt ? JSON.parse(txt) : null;
  }

  async function userIdOf() {
    if (uid) return uid;
    const rows = await api('GET', '/kv_store?select=user_id&key=eq.data:parties&limit=1');
    if (!rows || !rows.length) throw new Error('could not find the owner user in kv_store');
    return (uid = rows[0].user_id);
  }

  const eventRow = (e, line, user_id) => ({
    user_id, line, at: e.at, type: e.type, kind: e.kind ?? null, mode: e.mode ?? null, status: e.status ?? null, dir: e.dir ?? null,
    party_id: e.partyId ?? null, name: e.name ?? null, phone: e.phone ?? null, text: e.text ?? null, intent: e.intent ?? null,
    note: e.note ?? e.reason ?? e.error ?? null,
    data: (() => { const { at, ts, type, kind, mode, status, dir, partyId, name, phone, text, intent, note, ...rest } = e; return Object.keys(rest).length ? rest : null; })(),
  });

  // Upload the outbox lines after `cursor`. Returns the new cursor.
  async function flush(cursor) {
    if (!fs.existsSync(outboxFile)) return cursor;
    const lines = fs.readFileSync(outboxFile, 'utf8').split('\n').filter(Boolean);
    if (lines.length <= cursor) return cursor;
    const user_id = await userIdOf();
    const batch = lines.slice(cursor, cursor + 100).map((l, i) => { try { return { e: JSON.parse(l), line: cursor + i + 1 }; } catch { return null; } }).filter(Boolean);
    if (batch.length) {
      await api('POST', '/agent_events?on_conflict=user_id,line', batch.map(b => eventRow(b.e, b.line, user_id)), 'resolution=ignore-duplicates,return=minimal');
      const notes = batch.filter(b => b.e.type === 'promise').map(b => ({ user_id, line: b.line, at: b.e.at, party_id: b.e.partyId ?? null, name: b.e.name ?? null, response: b.e.response ?? null, follow_up_date: b.e.followUpDate ?? null }));
      if (notes.length) await api('POST', '/agent_notes?on_conflict=user_id,line', notes, 'resolution=ignore-duplicates,return=minimal');
    }
    return Math.min(lines.length, cursor + 100);
  }

  async function heartbeat(snapshot) {
    const user_id = await userIdOf();
    await api('POST', '/agent_control?on_conflict=user_id', [{ user_id, heartbeat: snapshot, heartbeat_at: new Date().toISOString() }], 'resolution=merge-duplicates,return=minimal');
  }

  // Returns 'pause' | 'resume' | null, and clears it so it is applied once.
  async function takeCommand() {
    const user_id = await userIdOf();
    const rows = await api('GET', `/agent_control?select=command,command_at&user_id=eq.${user_id}`);
    const cmd = rows && rows[0] && rows[0].command;
    if (!cmd) return null;
    await api('PATCH', `/agent_control?user_id=eq.${user_id}`, { command: null }, 'return=minimal');
    return ['pause', 'resume'].includes(cmd) ? cmd : null;
  }

  // The app's saved settings (limits, rules, instructions) with the time they were saved.
  async function readSettings() {
    const user_id = await userIdOf();
    const rows = await api('GET', `/agent_control?select=settings,settings_at&user_id=eq.${user_id}`);
    return rows && rows[0] && rows[0].settings ? rows[0] : null;
  }

  // Status posts you approved in the app and that are due now. Claiming is atomic, so a post is never sent twice.
  // Daily-set posts stay 'approved'; claiming one marks today as done (last_day), so it goes out at most once a day.
  async function duePosts(nowMs = Date.now()) {
    const user_id = await userIdOf();
    const rows = (await api('GET', `/agent_posts?select=*&user_id=eq.${user_id}&status=eq.approved&order=created_at.asc&limit=100`)) || [];
    // one-time posts first, then the daily-set posts that went out least recently — so a set bigger than the daily limit takes turns
    return rows.filter(p => isPostDue(p, nowMs)).map((p, i) => [p, i])
      .sort(([a, i], [b, j]) => (!!a.repeat - !!b.repeat) || String(a.last_day || '').localeCompare(String(b.last_day || '')) || i - j).map(([p]) => p);
  }
  async function claimPost(post, nowMs = Date.now()) {
    const id = typeof post === 'object' ? post.id : post;
    if (typeof post === 'object' && post.repeat) {
      const today = ist(nowMs).ymd;
      const rows = await api('PATCH', `/agent_posts?id=eq.${id}&status=eq.approved&or=(last_day.is.null,last_day.neq.${today})`, { last_day: today }, 'return=representation');
      return !!(rows && rows.length);
    }
    const rows = await api('PATCH', `/agent_posts?id=eq.${id}&status=eq.approved`, { status: 'posting' }, 'return=representation');
    return !!(rows && rows.length);
  }
  const finishPost = (id, patch) => api('PATCH', `/agent_posts?id=eq.${id}`, patch, 'return=minimal');
  async function resetStuckPosts() {
    const user_id = await userIdOf();
    await api('PATCH', `/agent_posts?user_id=eq.${user_id}&status=eq.posting`, { status: 'failed', error: 'The agent restarted while posting — check WhatsApp before posting this again' }, 'return=minimal');
  }

  // The day's list (written by the agent, read by the app) and your skip / edit / approve actions (written by the app).
  async function publishPlan(plan) {
    const user_id = await userIdOf();
    await api('POST', '/agent_plan?on_conflict=user_id', [{ user_id, day: plan.today || plan.day || null, plan, updated_at: new Date().toISOString() }], 'resolution=merge-duplicates,return=minimal');
  }
  async function takeActions() {
    const user_id = await userIdOf();
    return (await api('GET', `/agent_plan_actions?select=*&user_id=eq.${user_id}&order=id.asc&limit=50`)) || [];
  }
  const deleteActions = ids => ids.length ? api('DELETE', `/agent_plan_actions?id=in.(${ids.join(',')})`, undefined, 'return=minimal') : Promise.resolve();

  return { publishPlan, takeActions, deleteActions, flush, heartbeat, takeCommand, readSettings, duePosts, claimPost, finishPost, resetStuckPosts, get missingTables() { return missingTables; } };
}
