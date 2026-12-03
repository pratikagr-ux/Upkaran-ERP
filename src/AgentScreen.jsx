// ────────────────────────────────────────────────────────────────────────────────
// Agent — what the WhatsApp agent is doing, in one place.
//
//  • Status      is it running, shadow or live, today's counts, pause / resume
//  • Needs you   customers whose reply the agent would not handle (disputes, "already paid", ...)
//  • Promises    dates customers gave; one tap adds them to Follow-ups
//  • Activity    every message it sent / would send / received, by day
//
// The agent runs on the office Mac and writes its activity to the agent_* tables (supabase/agent_tables.sql).
// This screen only READS those tables, except: marking things done, adding promises to Follow-ups here
// (so the app stays the single writer of your Follow-ups), and the pause / resume command.
// Polls once a minute while the tab is visible and fetches only what is new, so it adds almost no data transfer.
// ────────────────────────────────────────────────────────────────────────────────
import { useState, useEffect, useRef, useCallback } from 'react';
import { C, fmtD, uid } from './constants.js';
import { DB } from './db.js';
import { supabase } from './supabaseClient.js';
import { state, save } from './store.js';
import { Btn, Badge, StatCard, Chip, SectionHead, useToast, useIsMobile } from './App.jsx';

const pad = n => String(n).padStart(2, '0');
const localYmd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeOf = iso => { try { return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
const ago = iso => {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 90 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago';
};
const isMissing = e => !!e && /42P01|PGRST205|does not exist|schema cache/i.test((e.code || '') + ' ' + (e.message || ''));
const card = { background: C.surf, border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 16, marginBottom: 14 };

function StatusBadge({ e }) {
  if (e.type !== 'message') return null;
  if (e.dir === 'in') return <Badge v="Received" color="blue" />;
  if (e.status === 'sent') return <Badge v="Sent" color="green" />;
  if (e.status === 'would-send') return <Badge v="Would send" color="amber" />;
  if (e.status === 'failed') return <Badge v="Failed" color="red" />;
  return <Badge v={e.status || '—'} color="gray" />;
}
const KIND = { payment: 'Payment reminder', sales: 'Sales check-in', reply: 'Reply', owner: 'To you' };

export default function AgentModule() {
  const mobile = useIsMobile();
  const { toast, TC } = useToast();
  const [day, setDay] = useState(localYmd());
  const [events, setEvents] = useState([]);
  const [esc, setEsc] = useState([]);
  const [notes, setNotes] = useState([]);
  const [control, setControl] = useState(null);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [open, setOpen] = useState({});
  const [, tick] = useState(0);
  const maxId = useRef(0);

  const range = d => { const a = new Date(d + 'T00:00:00'), b = new Date(a); b.setDate(b.getDate() + 1); return [a.toISOString(), b.toISOString()]; };

  const loadAll = useCallback(async () => {
    if (!supabase) { setErr('Cloud sync is not set up in this build, so the agent screen has nothing to read.'); setLoading(false); return; }
    setLoading(true); setErr('');
    const [from, to] = range(day);
    const [ev, es, nt, ct] = await Promise.all([
      supabase.from('agent_events').select('*').gte('at', from).lt('at', to).order('id', { ascending: false }).limit(400),
      supabase.from('agent_events').select('*').eq('type', 'escalation').eq('done', false).order('at', { ascending: false }).limit(50),
      supabase.from('agent_notes').select('*').eq('status', 'new').order('at', { ascending: false }).limit(100),
      supabase.from('agent_control').select('*').maybeSingle(),
    ]);
    const bad = [ev, es, nt, ct].find(r => r.error);
    if (bad) { setMissing(isMissing(bad.error)); setErr(isMissing(bad.error) ? '' : bad.error.message); setLoading(false); return; }
    setMissing(false);
    setEvents(ev.data || []); maxId.current = Math.max(0, ...(ev.data || []).map(e => e.id));
    setEsc(es.data || []); setNotes(nt.data || []); setControl(ct.data || null); setLoading(false);
  }, [day]);

  // after the first load: only fetch what is new
  const poll = useCallback(async () => {
    if (!supabase || missing || document.visibilityState === 'hidden') return;
    const [from, to] = range(day);
    const isToday = day === localYmd();
    const [ev, es, nt, ct] = await Promise.all([
      isToday ? supabase.from('agent_events').select('*').gt('id', maxId.current).gte('at', from).lt('at', to).order('id', { ascending: true }).limit(200) : Promise.resolve({ data: [] }),
      supabase.from('agent_events').select('*').eq('type', 'escalation').eq('done', false).order('at', { ascending: false }).limit(50),
      supabase.from('agent_notes').select('*').eq('status', 'new').order('at', { ascending: false }).limit(100),
      supabase.from('agent_control').select('*').maybeSingle(),
    ]);
    if (ev.data && ev.data.length) { maxId.current = Math.max(maxId.current, ...ev.data.map(e => e.id)); setEvents(old => [...ev.data.slice().reverse(), ...old]); }
    if (!es.error) setEsc(es.data || []);
    if (!nt.error) setNotes(nt.data || []);
    if (!ct.error) setControl(ct.data || null);
    tick(n => n + 1);
  }, [day, missing]);

  useEffect(() => { loadAll(); }, [loadAll]);
  useEffect(() => { const t = setInterval(poll, 60000); return () => clearInterval(t); }, [poll]);

  const hb = control?.heartbeat || null;
  const running = !!control?.heartbeat_at && Date.now() - Date.parse(control.heartbeat_at) < 3 * 60000;
  const shadow = hb?.mode === 'shadow';

  const sendCommand = async cmd => {
    const s = await DB.getSession();
    if (!s) { toast('Sign in again first', 'error'); return; }
    const { error } = await supabase.from('agent_control').upsert({ user_id: s.user.id, command: cmd, command_at: new Date().toISOString() }, { onConflict: 'user_id' });
    if (error) toast(error.message, 'error'); else toast(`${cmd === 'pause' ? 'Pause' : 'Resume'} sent — the agent picks it up within about 20 seconds`);
  };

  const markDone = async e => {
    const { error } = await supabase.from('agent_events').update({ done: true }).eq('id', e.id);
    if (error) toast(error.message, 'error'); else setEsc(l => l.filter(x => x.id !== e.id));
  };

  const addFollowups = async list => {
    if (!list.length) return;
    const have = new Set((state.followups || []).filter(f => f.type === 'payment' && f.status === 'open').map(f => f.partyId + '|' + f.followUpDate));
    const fresh = list.filter(n => n.party_id && n.follow_up_date && !have.has(n.party_id + '|' + n.follow_up_date));
    const fus = fresh.map((n, i) => ({
      id: uid('FU') + i, partyId: n.party_id, partyName: n.name, date: localYmd(), response: '🤖 ' + (n.response || 'Promise noted by the WhatsApp agent'),
      tags: ['promise'], followUpDate: n.follow_up_date, label: 'Pays ' + fmtD(n.follow_up_date), type: 'payment', status: 'open',
    }));
    if (fus.length) { state.followups = [...fus, ...state.followups]; save.followups(); }
    const ids = list.map(n => n.id);
    const { error } = await supabase.from('agent_notes').update({ status: 'imported' }).in('id', ids);
    if (error) { toast(error.message, 'error'); return; }
    setNotes(l => l.filter(n => !ids.includes(n.id)));
    toast(fus.length ? `Added ${fus.length} follow-up${fus.length > 1 ? 's' : ''}${fus.length < list.length ? ` (${list.length - fus.length} already existed)` : ''}` : 'Already in Follow-ups');
  };
  const dismissNote = async n => {
    const { error } = await supabase.from('agent_notes').update({ status: 'dismissed' }).eq('id', n.id);
    if (error) toast(error.message, 'error'); else setNotes(l => l.filter(x => x.id !== n.id));
  };

  const msgs = events.filter(e => e.type === 'message');
  const problems = events.filter(e => ['send-failed', 'draft-rejected', 'auto-paused'].includes(e.type) || (e.type === 'message' && e.status === 'failed'));
  const shown = events.filter(e => {
    if (filter === 'out') return e.type === 'message' && e.dir === 'out' && e.kind !== 'owner';
    if (filter === 'in') return e.type === 'message' && e.dir === 'in';
    if (filter === 'problems') return problems.includes(e);
    return ['message', 'send-failed', 'draft-rejected', 'auto-paused', 'mode-change', 'control'].includes(e.type);
  });

  return <div>
    <TC />
    <SectionHead title="WhatsApp Agent" sub="What the agent is doing for payment and sales follow-ups"
      action={<div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input type="date" value={day} max={localYmd()} onChange={e => e.target.value && setDay(e.target.value)} style={{ padding: '6px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13 }} />
        <Btn size="sm" variant="secondary" onClick={loadAll}>{loading ? 'Loading…' : 'Refresh'}</Btn>
      </div>} />

    {missing && <div style={{ ...card, borderColor: C.amber, background: C.amberSoft }}>
      <b>One-time setup needed.</b> The agent's tables don't exist in your Supabase project yet. Open <b>Supabase → SQL Editor → New query</b>, paste the contents of <code>supabase/agent_tables.sql</code> (from the Upkaran-ERP repo) and click <b>Run</b>. Then press Refresh.
    </div>}
    {err && <div style={{ ...card, borderColor: C.red, background: C.redSoft, color: C.red }}>{err}</div>}

    {!missing && !err && <>
      {shadow && <div style={{ ...card, background: C.blueSoft, borderColor: C.blue + '55' }}>
        <b>Shadow mode.</b> Nothing is being sent to customers. Lines marked <Badge v="Would send" color="amber" /> show what the agent <i>would</i> have sent — read them, and when you are happy, the agent is switched to live on the Mac.
      </div>}

      <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr 1fr' : 'repeat(4, 1fr)', gap: 12, marginBottom: 14 }}>
        <StatCard label="Agent" value={!control?.heartbeat_at ? 'Never seen' : running ? (hb?.paused ? 'Paused' : 'Running') : 'Not running'}
          color={!control?.heartbeat_at ? C.sub : !running ? C.red : hb?.paused ? C.amber : C.green}
          sub={control?.heartbeat_at ? `${hb?.mode ? hb.mode.toUpperCase() + ' · ' : ''}seen ${ago(control.heartbeat_at)}` : 'start it on the Mac'} />
        <StatCard label="Today" value={hb ? `${hb.today.payment + hb.today.sales} / ${hb.limitToday}` : '—'} color={C.blue}
          sub={hb ? `${hb.today.payment} payment · ${hb.today.sales} sales · ${hb.today.replies} replies` : 'new conversations / daily limit'} />
        <StatCard label="Needs you" value={esc.length} color={esc.length ? C.red : C.green} sub={esc.length ? 'customer replies to handle' : 'nothing waiting'} />
        <StatCard label="Lined up" value={hb ? hb.candidates.payment + hb.candidates.sales : '—'} color={C.purple}
          sub={hb ? `${hb.candidates.payment} overdue · ${hb.candidates.sales} sales check-ins` : ''} />
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' }}>
        {running && (hb?.paused
          ? <Btn variant="success" onClick={() => sendCommand('resume')}>▶ Resume agent</Btn>
          : <Btn variant="amber" onClick={() => sendCommand('pause')}>⏸ Pause agent</Btn>)}
        {hb?.paused && <span style={{ fontSize: 12, color: C.sub }}>Paused {hb.pausedBy === 'app' ? 'from this screen' : 'on the Mac / by WhatsApp command'}.</span>}
        {!running && control?.heartbeat_at && <span style={{ fontSize: 12, color: C.red }}>The agent has not reported for a while — check that the Mac is awake and online.</span>}
      </div>

      {esc.length > 0 && <div style={{ ...card, borderColor: C.red + '66' }}>
        <div style={{ fontWeight: 800, marginBottom: 10 }}>Needs you <Badge v={esc.length} color="red" /></div>
        {esc.map(e => <div key={e.id} style={{ padding: '10px 0', borderTop: `1px solid ${C.bdr}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <b>{e.name || e.phone}</b><span style={{ fontSize: 11, color: C.sub }}>{fmtD(localYmd(new Date(e.at)))} · {timeOf(e.at)}</span>
          </div>
          <div style={{ margin: '6px 0', padding: '8px 10px', background: C.bg, borderRadius: 7, fontSize: 13 }}>“{e.text}”</div>
          {e.note && e.note !== e.text && <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>{e.note}</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {e.phone && <a href={'https://wa.me/' + e.phone} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}><Btn size="sm" variant="success">Open WhatsApp</Btn></a>}
            <Btn size="sm" variant="secondary" onClick={() => markDone(e)}>Mark handled</Btn>
          </div>
        </div>)}
      </div>}

      {notes.length > 0 && <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontWeight: 800 }}>Promises to add to Follow-ups <Badge v={notes.length} color="blue" /></div>
          <Btn size="sm" onClick={() => addFollowups(notes)}>Add all to Follow-ups</Btn>
        </div>
        {notes.map(n => <div key={n.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '8px 0', borderTop: `1px solid ${C.bdr}`, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ minWidth: 0 }}>
            <b>{n.name}</b> <span style={{ color: C.sub, fontSize: 12 }}>will pay on</span> <b>{fmtD(n.follow_up_date)}</b>
            <div style={{ fontSize: 12, color: C.sub }}>“{n.response}”</div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <Btn size="sm" onClick={() => addFollowups([n])}>Add</Btn>
            <Btn size="sm" variant="ghost" onClick={() => dismissNote(n)}>Dismiss</Btn>
          </div>
        </div>)}
      </div>}

      <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontWeight: 800 }}>Activity — {fmtD(day)}</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Chip v={`All`} active={filter === 'all'} onClick={() => setFilter('all')} />
            <Chip v={`To customers (${msgs.filter(e => e.dir === 'out' && e.kind !== 'owner').length})`} active={filter === 'out'} onClick={() => setFilter('out')} />
            <Chip v={`From customers (${msgs.filter(e => e.dir === 'in').length})`} active={filter === 'in'} onClick={() => setFilter('in')} />
            {problems.length > 0 && <Chip v={`Problems (${problems.length})`} active={filter === 'problems'} onClick={() => setFilter('problems')} color={C.red} />}
          </div>
        </div>
        {!shown.length && <div style={{ padding: '18px 0', color: C.sub, fontSize: 13, textAlign: 'center' }}>
          {loading ? 'Loading…' : 'Nothing for this day yet. The agent works 10:00–18:00 IST, Monday to Saturday.'}
        </div>}
        {shown.map(e => e.type === 'message'
          ? <div key={e.id} style={{ padding: '10px 0', borderTop: `1px solid ${C.bdr}` }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: C.sub, minWidth: 44 }}>{timeOf(e.at)}</span>
                <span>{e.dir === 'in' ? '⬅' : '➡'}</span>
                <b style={{ fontSize: 13 }}>{e.kind === 'owner' ? 'To you' : (e.name || e.phone)}</b>
                {e.kind && e.kind !== 'owner' && <Badge v={KIND[e.kind] || e.kind} color={e.kind === 'payment' ? 'amber' : e.kind === 'sales' ? 'purple' : 'gray'} />}
                <StatusBadge e={e} />
              </div>
              <div onClick={() => setOpen(o => ({ ...o, [e.id]: !o[e.id] }))} style={{ marginTop: 6, marginLeft: mobile ? 0 : 52, fontSize: 13, whiteSpace: 'pre-wrap', color: C.txt, cursor: 'pointer',
                  ...(open[e.id] ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }) }}>{e.text}</div>
            </div>
          : <div key={e.id} style={{ padding: '7px 0', borderTop: `1px solid ${C.bdr}`, fontSize: 12, color: e.type === 'auto-paused' || e.type === 'send-failed' ? C.red : C.sub }}>
              {timeOf(e.at)} · {e.type === 'send-failed' ? 'A message failed to send' : e.type === 'draft-rejected' ? `A draft for ${e.name || 'a customer'} was blocked by a safety rule` : e.type === 'auto-paused' ? 'Agent paused itself after repeated failures' : e.type === 'mode-change' ? 'Mode changed' : 'Control'}{e.note ? ` — ${e.note}` : ''}
            </div>)}
      </div>
    </>}
  </div>;
}
