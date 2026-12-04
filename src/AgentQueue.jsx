// The day's list: the customers the agent will message, with the exact messages. You review it, skip anyone, edit any
// message, and approve — only then do messages start going (within the hours and limits in Settings).
// The agent keeps the list in step with the ERP: someone who pays in full or gets a later follow-up date is taken off and
// the next customer is brought up; someone who pays part gets a message with the new balance.
// The agent writes the list (agent_plan); this screen sends it your actions (agent_plan_actions), which it applies within ~20 s.
import { useState, useEffect, useRef, useCallback } from 'react';
import { C, fmtD } from './constants.js';
import { DB } from './db.js';
import { supabase } from './supabaseClient.js';
import { Btn, Badge, useToast } from './App.jsx';

const card = { background: C.surf, border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 16, marginBottom: 14 };
const inr = v => '₹' + Math.round(v || 0).toLocaleString('en-IN');
const pad = n => String(n).padStart(2, '0');
const localYmd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeOf = iso => { try { return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
const dayLabel = ymd => { const t = localYmd(), tm = localYmd(new Date(Date.now() + 86400000)); return (ymd === t ? "Today's list" : ymd === tm ? "Tomorrow's list" : 'List') + ' · ' + new Date(ymd + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }); };
const isMissing = e => !!e && /42P01|PGRST205|does not exist|schema cache/i.test((e.code || '') + ' ' + (e.message || ''));

// What the screen will show straight after you tap, before the agent has confirmed (mirrors the agent's own rules).
export function applyOptimistic(plan, a) {
  if (!plan) return plan;
  const p = { ...plan, items: plan.items.map(i => ({ ...i })) };
  const it = p.items.find(i => i.key === a.key);
  if (a.op === 'approve') { p.approvedAt = p.approvedAt || new Date().toISOString(); p.items.forEach(i => { if (i.status === 'queued') i.ok = true; }); }
  else if (a.op === 'approveItem' && it && it.status === 'queued') it.ok = true;
  else if (a.op === 'skip' && it && ['queued', 'review'].includes(it.status)) { it.status = 'skipped'; it.reason = 'Skipped by you'; }
  else if (a.op === 'unskip' && it && it.status === 'skipped') { it.status = 'queued'; it.ok = !!p.approvedAt; it.reason = null; }
  else if (a.op === 'edit' && it && ['queued', 'review'].includes(it.status) && a.text) { it.text = a.text; it.edited = true; it.tag = 'edited'; it.status = 'queued'; it.note = null; }
  else if (a.op === 'keep' && it && it.status === 'review') { it.status = 'queued'; it.note = null; }
  return p;
}

const kindBadge = k => <Badge v={k === 'payment' ? 'Payment' : 'Sales'} color={k === 'payment' ? 'amber' : 'purple'} />;
function statusBadge(i, plan) {
  if (i.status === 'sent') return i.sentMode === 'live' ? <Badge v={`Sent ${timeOf(i.sentAt)}`} color="green" /> : <Badge v={`Would send ${timeOf(i.sentAt)}`} color="amber" />;
  if (i.status === 'sending') return <Badge v="Sending…" color="blue" />;
  if (i.status === 'skipped') return <Badge v="Skipped" color="gray" />;
  if (i.status === 'dropped') return <Badge v="Removed" color="gray" />;
  if (i.status === 'review') return <Badge v="Needs your look" color="red" />;
  return i.ok ? <Badge v="Approved" color="green" /> : <Badge v={plan.approvedAt ? 'Not approved' : 'To review'} color="amber" />;
}
const infoLine = i => i.kind === 'payment'
  ? `${inr(i.info?.overdueAmount)} overdue${i.info?.maxOverdueDays ? ` · ${i.info.maxOverdueDays} days` : ''} · total pending ${inr(i.info?.balance)}${i.info?.promiseDue ? ` · promised ${fmtD(i.info.promiseDue)}` : ''}`
  : `Last bought ${i.info?.lastItem || 'an item'}${i.info?.daysSince ? ` · ${i.info.daysSince} days ago` : ''}`;

export default function AgentQueue({ shadow }) {
  const { toast, TC } = useToast();
  const [row, setRow] = useState(null);                 // { plan, updated_at } | null
  const [missing, setMissing] = useState(false);
  const [err, setErr] = useState('');
  const [edit, setEdit] = useState(null);               // { key, text }
  const [showDone, setShowDone] = useState(false);
  const [, bump] = useState(0);
  const pending = useRef([]);                           // my actions not yet confirmed by the agent: { op, key, text, day, at }
  const stamp = useRef('');

  const load = useCallback(async (onlyIfChanged = false) => {
    if (!supabase) return;
    if (onlyIfChanged && stamp.current) {
      const h = await supabase.from('agent_plan').select('updated_at').maybeSingle();
      if (!h.error && h.data && h.data.updated_at === stamp.current) return;
    }
    const { data, error } = await supabase.from('agent_plan').select('plan, updated_at').maybeSingle();
    if (error) { setMissing(isMissing(error)); setErr(isMissing(error) ? '' : error.message); return; }
    setMissing(false); setErr('');
    if (data) {
      if (data.updated_at !== stamp.current) pending.current = pending.current.filter(a => Date.now() - a.at < 40000);   // the agent has moved on: older taps are already in
      stamp.current = data.updated_at;
    }
    setRow(data || null);
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState !== 'hidden') { load(true); bump(n => n + 1); } }, 30000); return () => clearInterval(t); }, [load]);

  const send = async (op, key, text) => {
    const plan = row && row.plan; if (!plan) return;
    const s = await DB.getSession(); if (!s) { toast('Sign in again first', 'error'); return false; }
    const a = { op, key: key || null, text: text || null, day: plan.day };
    const { error } = await supabase.from('agent_plan_actions').insert({ user_id: s.user.id, ...a });
    if (error) { toast(error.message, 'error'); return false; }
    pending.current.push({ ...a, at: Date.now() }); bump(n => n + 1); return true;
  };

  if (missing) return <div style={{ ...card, borderColor: C.amber, background: C.amberSoft }}><b>One-time setup needed for the daily list.</b> Run the updated <code>supabase/agent_tables.sql</code> in the Supabase SQL editor (it is safe to run again), restart the agent, then reload this page.</div>;
  if (err) return <div style={{ ...card, borderColor: C.red, background: C.redSoft, color: C.red }}>{err}</div>;

  pending.current = pending.current.filter(a => Date.now() - a.at < 90000);      // if the agent never confirms (not running), show the real state again
  let plan = row && row.plan;
  if (plan) for (const a of pending.current) if (a.day === plan.day) plan = applyOptimistic(plan, a);
  if (!plan) return <div style={card}>
    <TC /><div style={{ fontWeight: 800, marginBottom: 4 }}>📋 List for the next sending day</div>
    <div style={{ fontSize: 13, color: C.sub }}>No list yet. The agent builds it in the evening (after 6 pm) for the next working day, and you approve it here before any message goes out. It appears once the agent is running with the updated code.</div>
  </div>;

  const items = plan.items;
  const live = items.filter(i => ['queued', 'sending', 'review', 'sent'].includes(i.status));
  const gone = items.filter(i => ['skipped', 'dropped'].includes(i.status));
  const n = s => items.filter(i => i.status === s).length;
  const toApprove = items.filter(i => i.status === 'queued' && !i.ok).length;
  const approve = async () => {
    if (!window.confirm(`Approve ${n('queued')} message${n('queued') === 1 ? '' : 's'} for ${dayLabel(plan.day).replace(/^.*· /, '')}?${shadow ? '\n\nThe agent is in shadow mode: it will only record "would send".' : '\n\nThey go out one by one through the day, within your hours and limits.'}`)) return;
    if (await send('approve')) toast('Approved — messages start when the agent next can send');
  };
  const saveEdit = async () => {
    const text = (edit.text || '').trim();
    if (!text) { toast('The message cannot be empty', 'error'); return; }
    if (text.length > 1000) { toast('Please keep it under 1000 characters', 'error'); return; }
    if (await send('edit', edit.key, text)) { setEdit(null); toast('Message saved'); }
  };

  const renderItem = (i, idx) => {
    const dim = ['skipped', 'dropped'].includes(i.status);
    const editing = edit && edit.key === i.key;
    return <div key={i.key} style={{ padding: '12px 0', borderTop: `1px solid ${C.bdr}`, opacity: dim ? 0.65 : 1 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {!dim && <span style={{ fontSize: 12, color: C.sub, minWidth: 18 }}>{idx + 1}.</span>}
        <b style={{ fontSize: 14 }}>{i.name}</b>{kindBadge(i.kind)}{statusBadge(i, plan)}
        {i.tag === 'new' && <Badge v="Brought up" color="blue" />}{i.tag === 'updated' && <Badge v="Updated" color="blue" />}{i.edited && <Badge v="Your edit" color="gray" />}
      </div>
      <div style={{ fontSize: 12, color: C.sub, margin: '3px 0 0 ' + (dim ? 0 : 26) + 'px' }}>{infoLine(i)}</div>
      {i.status === 'skipped' && <div style={{ fontSize: 12, color: C.sub, marginLeft: 0 }}>Skipped by you</div>}
      {i.status === 'dropped' && <div style={{ fontSize: 12, color: C.amber, fontWeight: 600 }}>Taken off the list: {i.reason}</div>}
      {i.note && !dim && <div style={{ fontSize: 12, color: i.status === 'review' ? C.red : C.amber, fontWeight: 600, margin: '3px 0 0 26px' }}>{i.note}</div>}
      {!dim && (editing
        ? <div style={{ margin: '8px 0 0 26px' }}>
            <textarea value={edit.text} onChange={e => setEdit({ key: i.key, text: e.target.value })} rows={7} maxLength={1000}
              style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13, resize: 'vertical' }} />
            <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              <Btn size="sm" onClick={saveEdit}>Save message</Btn>
              <Btn size="sm" variant="secondary" onClick={() => setEdit(null)}>Cancel</Btn>
              {i.edited && <Btn size="sm" variant="ghost" onClick={async () => { if (await send('reset', i.key)) { setEdit(null); toast('Going back to the automatic message'); } }}>Back to automatic message</Btn>}
              <span style={{ fontSize: 11, color: C.sub, alignSelf: 'center' }}>Your own words are sent as written.</span>
            </div>
          </div>
        : <div style={{ margin: '6px 0 0 26px', padding: '8px 10px', background: C.bg, borderRadius: 7, fontSize: 13, whiteSpace: 'pre-wrap' }}>{i.text}</div>)}
      {!editing && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '8px 0 0 ' + (dim ? 0 : 26) + 'px' }}>
        {['queued', 'review'].includes(i.status) && <Btn size="sm" variant="secondary" onClick={() => setEdit({ key: i.key, text: i.text })}>Edit message</Btn>}
        {['queued', 'review'].includes(i.status) && <Btn size="sm" variant="secondary" onClick={() => send('skip', i.key)}>Skip</Btn>}
        {i.status === 'review' && <Btn size="sm" onClick={() => send('keep', i.key)}>Keep my message</Btn>}
        {i.status === 'review' && <Btn size="sm" variant="secondary" onClick={() => send('reset', i.key)}>Use updated message</Btn>}
        {i.status === 'queued' && !i.ok && plan.approvedAt && <Btn size="sm" variant="success" onClick={() => send('approveItem', i.key)}>Approve this one</Btn>}
        {i.status === 'skipped' && <Btn size="sm" variant="secondary" onClick={() => send('unskip', i.key)}>Undo skip</Btn>}
      </div>}
    </div>;
  };

  return <div style={{ ...card, borderColor: plan.approvedAt ? C.green + '66' : C.amber }}>
    <TC />
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
      <div style={{ fontWeight: 800, fontSize: 15 }}>📋 {dayLabel(plan.day)}</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <Btn size="sm" variant="secondary" onClick={async () => { if (await send('refresh')) toast('Checking the latest payments and follow-ups…'); }}>Re-check with latest data</Btn>
        {n('queued') > 0 && (!plan.approvedAt || toApprove > 0) && <Btn size="sm" variant="success" onClick={approve}>{plan.approvedAt ? `Approve ${toApprove} more` : '✓ Approve list & start sending'}</Btn>}
      </div>
    </div>
    <div style={{ fontSize: 13, marginBottom: 8, color: plan.approvedAt ? C.green : C.amber, fontWeight: 600 }}>
      {plan.approvedAt ? `Approved ${timeOf(plan.approvedAt)} — the agent sends these one by one during business hours.` : 'Waiting for your approval — nothing is sent until you approve.'}
    </div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 4 }}>
      {n('queued') + n('sending')} waiting · {n('sent')} {shadow ? 'would-send' : 'sent'} · {n('skipped')} skipped · {n('dropped')} taken off{n('review') ? ` · ${n('review')} need your look` : ''} · daily limit {plan.limit}.
      {' '}Before each message the agent re-reads your payments and follow-ups: a customer who has paid is removed, one who paid part gets the new balance, and the next customer is brought up.
    </div>
    {!live.length && <div style={{ padding: '14px 0', color: C.sub, fontSize: 13 }}>Nobody is lined up for this day{gone.length ? ' (everyone was skipped or taken off)' : ''}.</div>}
    {live.map((i, idx) => renderItem(i, idx))}
    {gone.length > 0 && <div style={{ marginTop: 6 }}>
      <button onClick={() => setShowDone(v => !v)} style={{ all: 'unset', cursor: 'pointer', fontSize: 12, color: C.blue, fontWeight: 600 }}>{showDone ? '▲ Hide' : '▼ Show'} skipped / taken off ({gone.length})</button>
      {showDone && gone.map((i, idx) => renderItem(i, idx))}
    </div>}
  </div>;
}
