// The follow-up calendar: the next 2 weeks of WhatsApp messages (payment reminders and sales check-ins, mixed), day by day.
// The agent places customers on days by your rules and keeps the calendar in step with the ERP: a payment or a sale, a new
// follow-up date or a scheduled WhatsApp moves people between days automatically, and the figures in each message are worked
// out for the day it will go out. Nothing is sent on a day until you approve that day here.
// The agent writes the calendar (agent_plan); this screen sends it your actions (agent_plan_actions), applied within ~20 s.
import { useState, useEffect, useRef, useCallback } from 'react';
import { C, fmtD } from './constants.js';
import { DB } from './db.js';
import { supabase } from './supabaseClient.js';
import { Btn, Badge, useToast } from './App.jsx';
import { state } from './store.js';
import PartyLink from './PartyLink.jsx';
import { SalesResults, NewNumbers, LearnCard } from './AgentSales.jsx';

const card = { background: C.surf, border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 16, marginBottom: 14 };
const inr = v => '₹' + Math.round(v || 0).toLocaleString('en-IN');
const timeOf = iso => { try { return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const dowOf = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();
const dateShort = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayName = (ymd, today) => ymd === today ? 'Today' : ymd === addDays(today, 1) ? 'Tomorrow' : new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' });
const isMissing = e => !!e && /42P01|PGRST205|does not exist|schema cache/i.test((e.code || '') + ' ' + (e.message || ''));
const LIVE = ['queued', 'sending', 'review'];

// What the screen will show straight after you tap, before the agent has confirmed (mirrors the agent's own rules).
export function applyOptimistic(plan, a) {
  if (!plan || !plan.days) return plan;
  if (a.op === 'resume') return { ...plan, held: (plan.held || []).filter(h => h.key !== a.key) };
  const i = plan.days.findIndex(d => d.day === a.day); if (i < 0) return plan;
  const d = { ...plan.days[i], items: plan.days[i].items.map(x => ({ ...x })), skipped: (plan.days[i].skipped || []).map(x => ({ ...x })) };
  const it = d.items.find(x => x.key === a.key), sk = d.skipped.find(x => x.key === a.key);
  if (a.op === 'approve') { d.approvedAt = d.approvedAt || new Date().toISOString(); d.items.forEach(x => { if (x.status === 'queued') x.ok = true; }); }
  else if (a.op === 'unapprove') { d.approvedAt = null; d.items.forEach(x => { if (x.status !== 'sent') x.ok = false; }); }
  else if (a.op === 'approveItem' && it && it.status === 'queued') it.ok = true;
  else if (a.op === 'skip' && it && ['queued', 'review'].includes(it.status)) {
    const o = a.text || '', to = /^\d+$/.test(o) ? addDays(a.day, +o) : o.startsWith('date:') ? o.slice(5) : null;
    d.items = d.items.filter(x => x !== it);
    d.skipped.push({ ...it, status: o ? 'dropped' : 'skipped', reason: o === 'stop' ? 'Stopped by you' : to ? 'Moved by you to ' + dateShort(to) : 'Skipped by you' });
  }

  else if (a.op === 'move' && (it || sk)) { const x = it || sk, to = String(a.text || '').replace(/^date:/, ''); d.items = d.items.filter(y => y !== x); d.skipped = d.skipped.filter(y => y !== x); d.skipped.push({ ...x, status: 'dropped', reason: 'Rescheduled by you to ' + dateShort(to) }); }
  else if (a.op === 'unskip' && sk && sk.status === 'skipped') { d.skipped = d.skipped.filter(x => x !== sk); d.items.push({ ...sk, status: 'queued', ok: !!d.approvedAt, reason: null }); }
  else if (a.op === 'edit' && it && ['queued', 'review'].includes(it.status) && a.text) { it.text = a.text; it.edited = true; it.status = 'queued'; it.note = null; }
  else if (a.op === 'keep' && it && it.status === 'review') { it.status = 'queued'; it.note = null; }
  const days = [...plan.days]; days[i] = d; return { ...plan, days };
}

// Status posts that will go out on a day: the active daily set for that weekday, plus one-time posts timed for that day.
// Customers better phoned than messaged (no reply to several reminders, or a broken payment promise), grouped by city.
export function CallList({ list }) {
  const [open, setOpen] = useState(false);
  if (!list || !list.length) return null;
  const byCity = {};
  for (const c of list) (byCity[c.city || 'No city'] ||= []).push(c);
  const cities = Object.keys(byCity).sort((a, b) => byCity[b].reduce((s, c) => s + c.balance, 0) - byCity[a].reduce((s, c) => s + c.balance, 0));
  const shown = open ? cities : cities.slice(0, 3);
  return <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>📞 Call list <Badge v={list.length} color="red" /></div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>Better to phone these customers: WhatsApp reminders are not working with them. Total {inr(list.reduce((s, c) => s + c.balance, 0))}.</div>
    {shown.map(city => <div key={city} style={{ marginTop: 8 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .3 }}>{city} · {byCity[city].length}</div>
      {byCity[city].map(c => { const ph = String((state.parties.find(p => p.id === c.partyId) || {}).phone || '').replace(/[^\d+]/g, '');
        return <div key={c.partyId} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', padding: '7px 0', borderTop: `1px solid ${C.bdr}` }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <PartyLink id={c.partyId} name={c.name} style={{ fontSize: 13 }} /> <span style={{ fontSize: 12, fontWeight: 700 }}>{inr(c.balance)}</span>{c.oldestDays != null && <span style={{ fontSize: 11, color: C.sub }}> · oldest bill {c.oldestDays} days</span>}
            <div style={{ fontSize: 12, color: C.red }}>{c.reasons.join(' · ')}</div>
          </div>
          {ph ? <a href={'tel:' + ph} style={{ textDecoration: 'none', background: C.green || '#16a34a', color: '#fff', borderRadius: 7, padding: '6px 12px', fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap' }}>📞 Call</a> : <span style={{ fontSize: 11, color: C.sub }}>no number</span>}
        </div>; })}
    </div>)}
    {cities.length > 3 && <button onClick={() => setOpen(v => !v)} style={{ all: 'unset', cursor: 'pointer', fontSize: 12, color: C.blue, fontWeight: 600, marginTop: 8 }}>{open ? '▲ Fewer cities' : `▼ All ${cities.length} cities`}</button>}
  </div>;
}

const STANCE_COLOR = { recovery: '#c62828', cooperative: '#16a34a', 'light-sales': '#d97706', standard: '#6b7280' };
const VALUE_WORD = { key: 'Key buyer', regular: 'Regular', small: 'Small' }, HABIT_WORD = { prompt: 'pays on time', slow: 'pays a bit late', chronic: 'pays very late', unknown: 'no history' };
// Recovery desk + how each customer is treated: from what they buy and how they pay (Settings → Payment reminders → standing).
const deskRow = r => <div key={r.partyId} style={{ padding: '5px 0', borderTop: `1px dashed ${C.bdr}` }}><PartyLink id={r.partyId} name={r.name} style={{ fontSize: 13 }} /> <span style={{ fontSize: 12, fontWeight: 700 }}>{inr(r.bal)}</span>{r.call && <span style={{ fontSize: 11, color: C.red }}> · 📞 call</span>}<div style={{ fontSize: 11, color: C.sub }}>{r.reason}</div></div>;
function DeskGroup({ title, hint, rows }) {
  const [o, setO] = useState(false);
  if (!rows || !rows.length) return null;
  return <div style={{ borderTop: `1px solid ${C.bdr}`, padding: '6px 0' }}><button onClick={() => setO(v => !v)} style={{ all: 'unset', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', width: '100%', fontSize: 13, fontWeight: 700 }}><span>{title} · {rows.length}</span><span style={{ color: C.sub, fontWeight: 600 }}>{inr(rows.reduce((a, r) => a + r.bal, 0))} {o ? '▲' : '▼'}</span></button><div style={{ fontSize: 11, color: C.sub }}>{hint}</div>{o && rows.map(deskRow)}</div>;
}
export function StandingCard({ standing }) {
  const [open, setOpen] = useState(null);
  if (!standing || !standing.rows || !standing.rows.length) return null;
  const order = ['recovery', 'cooperative', 'light-sales', 'standard'], labels = standing.labels || {};
  return <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>🧭 Recovery desk {!standing.applied && <Badge v="off" color="gray" />}</div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>Customers are treated by what they buy and how they pay: big buyers get patient reminders and keep getting sales; small late payers are chased faster with no sales (unless they reply). {standing.applied ? '' : 'Switched off in Settings — this is only a preview.'}</div>
    {standing.desk && <div style={{ fontSize: 13, margin: '4px 0 6px' }}>Last 30 days: <b>{inr(standing.desk.recovered)}</b> came in from {standing.desk.recoveredFrom} customers we chased · promises kept {standing.desk.promisesKept}, broken {standing.desk.promisesBroken} · total due {inr(standing.desk.owed)}</div>}
    {standing.desk && <><DeskGroup title="Much delayed, not responding" hint="Recovery first — better to call or visit" rows={standing.desk.stuck} /><DeskGroup title="Big buyers running late" hint="Patient and polite; a personal call works better than reminders" rows={standing.desk.keyLate} /><DeskGroup title="Delayed, small amounts" hint="Gentle reminder; a little sales goes on so they keep buying" rows={standing.desk.small} /></>}
    <div style={{ fontSize: 12, fontWeight: 700, margin: '8px 0 2px' }}>Everyone, by treatment</div>
    {order.filter(k => standing.counts[k]).map(k => { const rows = standing.rows.filter(r => r.stance === k), isOpen = open === k;
      return <div key={k} style={{ borderTop: `1px solid ${C.bdr}`, padding: '6px 0' }}>
        <button onClick={() => setOpen(isOpen ? null : k)} style={{ all: 'unset', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', width: '100%', fontSize: 13, fontWeight: 700 }}>
          <span><span style={{ color: STANCE_COLOR[k] }}>●</span> {labels[k] || k} · {rows.length}</span><span style={{ color: C.sub, fontWeight: 600 }}>{inr(rows.reduce((a, r) => a + r.bal, 0))} {isOpen ? '▲' : '▼'}</span>
        </button>
        {isOpen && rows.map(r => <div key={r.partyId} style={{ padding: '6px 0', borderTop: `1px dashed ${C.bdr}` }}>
          <PartyLink id={r.partyId} name={r.name} style={{ fontSize: 13 }} /> <span style={{ fontSize: 12, fontWeight: 700 }}>{inr(r.bal)}</span>{r.call && <span style={{ fontSize: 11, color: C.red }}> · 📞 call</span>}
          <div style={{ fontSize: 11, color: C.sub }}>{VALUE_WORD[r.value]} ({inr(r.y1)}/yr) · {HABIT_WORD[r.habit]}{r.paceAge ? ` · oldest ${r.paceAge} days` : ''}{r.nDelayed ? ` · ${r.nDelayed} late bills` : ''}</div>
          <div style={{ fontSize: 12 }}>{r.reason}</div>
          <div style={{ fontSize: 11, color: C.sub }}>Reminder every {r.gapNew} days (was {r.gapNow}) · tone {r.tone} · sales {r.salesMode}</div>
        </div>)}
      </div>; })}
  </div>;
}

// Sales desk: what earns well, what customers are asking about, enquiries that did not turn into orders, who is about to re-order.
function DeskList({ title, hint, n, children }) {
  const [o, setO] = useState(false);
  if (!n) return null;
  return <div style={{ borderTop: `1px solid ${C.bdr}`, padding: '6px 0' }}><button onClick={() => setO(v => !v)} style={{ all: 'unset', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', width: '100%', fontSize: 13, fontWeight: 700 }}><span>{title} · {n}</span><span style={{ color: C.sub }}>{o ? '▲' : '▼'}</span></button><div style={{ fontSize: 11, color: C.sub }}>{hint}</div>{o && children}</div>;
}
const dLine = { padding: '4px 0', borderTop: `1px dashed ${C.bdr}`, fontSize: 12 };
export function SalesDeskCard({ desk }) {
  if (!desk) return null;
  const { margins: m, enquiries: q, customers: c } = desk;
  return <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>📈 Sales desk</div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>Margins use the cost of each piece actually sold (last 12 months). Enquiries are what customers ask for in WhatsApp; an enquiry counts as converted when they order it within {21} days. What a customer asked for and did not order is suggested to them first.</div>
    <DeskList title="Products worth pushing" hint={`Good margin per piece, in stock, bought by several customers (median margin ${m.medianPct}%)`} n={m.push.length}>
      {m.push.map(r => <div key={r.id} style={dLine}><b>{r.name}</b> <span style={{ color: C.sub }}>{r.cat}</span><div style={{ color: C.sub }}>₹{r.perPc}/pc · {r.pct}% · sold {r.qty12} in 12 months to {r.buyers} customers · stock {r.stock}{!r.card ? ' · no product card yet' : ''}</div></div>)}
    </DeskList>
    <DeskList title="Biggest earners (12 months)" hint="Profit = pieces sold × margin per piece" n={m.top.length}>
      {m.top.map(r => <div key={r.id} style={dLine}><b>{r.name}</b> <span style={{ fontWeight: 700 }}>{inr(r.profit12)}</span><div style={{ color: C.sub }}>{r.qty12} sold · ₹{r.perPc}/pc · {r.costMissing ? 'cost looks missing in the item' : r.pct + '%'} · stock {r.stock}</div></div>)}
    </DeskList>
    <DeskList title="Selling a lot at a thin margin" hint="Check the rate or the cost" n={m.lowMargin.length}>
      {m.lowMargin.map(r => <div key={r.id} style={dLine}><b>{r.name}</b><div style={{ color: C.sub }}>{r.qty12} sold · ₹{r.perPc}/pc · {r.pct}%</div></div>)}
    </DeskList>
    <DeskList title="Being asked about now (30 days)" hint={`${q.total} enquiries, ${q.converted} turned into orders`} n={q.interest.length}>
      {q.interest.map((r, i) => <div key={i} style={dLine}><b>{r.what}</b> <span style={{ color: C.sub }}>{r.people} customer{r.people === 1 ? '' : 's'} · asked {r.asks}× · ordered {r.converted}</span></div>)}
    </DeskList>
    <DeskList title="Enquiries waiting for an order" hint="Asked in the last 3 weeks, not ordered yet" n={q.open.length}>
      {q.open.map((r, i) => <div key={i} style={dLine}><PartyLink id={r.partyId} name={r.name} style={{ fontSize: 12 }} /> — {r.what} <span style={{ color: C.sub }}>({r.age === 0 ? 'today' : r.age + ' days ago'})</span></div>)}
    </DeskList>
    <DeskList title="Enquiries that did not convert" hint="Asked, no order within 3 weeks — worth a call or a better rate" n={q.lost.length}>
      {q.lost.map((r, i) => <div key={i} style={dLine}><PartyLink id={r.partyId} name={r.name} style={{ fontSize: 12 }} /> — {r.what} <span style={{ color: C.sub }}>({dateShort(r.ymd)})</span></div>)}
    </DeskList>
    <DeskList title="Customers and what they asked for" hint="Suggested to them first in their next message" n={c.interested.length}>
      {c.interested.map(r => <div key={r.partyId} style={dLine}><PartyLink id={r.partyId} name={r.name} style={{ fontSize: 12 }} /> — {r.interests.join(', ')}</div>)}
    </DeskList>
    <DeskList title="Regulars due to re-order" hint="By their own buying rhythm — what they usually take" n={c.due.length}>
      {c.due.map(r => <div key={r.partyId} style={dLine}><PartyLink id={r.partyId} name={r.name} style={{ fontSize: 12 }} /> <span style={{ color: r.inDays < 0 ? C.red : C.sub }}>{r.inDays < 0 ? `${-r.inDays} days late` : r.inDays === 0 ? 'due today' : `in ${r.inDays} days`}</span> <span style={{ color: C.sub }}>(every ~{r.cycle} days){r.usual.length ? ' · usual: ' + r.usual.join(', ') : ''}</span></div>)}
    </DeskList>
    <DeskList title="Regulars who went quiet" hint="They used to order often and have gone well past their usual gap" n={c.slipping.length}>
      {c.slipping.map(r => <div key={r.partyId} style={dLine}><PartyLink id={r.partyId} name={r.name} style={{ fontSize: 12 }} /> <span style={{ color: C.red }}>{r.quiet} days quiet</span> <span style={{ color: C.sub }}>(usually every ~{r.cycle}){r.usual.length ? ' · usual: ' + r.usual.join(', ') : ''}</span></div>)}
    </DeskList>
  </div>;
}

export function postsOn(posts, ymd, today) {
  return (posts || []).filter(p => p.status === 'approved' && (p.repeat
    ? p.active !== false && (!p.repeat.days?.length || p.repeat.days.includes(dowOf(ymd))) && !(ymd === today && p.last_day === today)
    : p.schedule_at ? new Date(Date.parse(p.schedule_at) + 5.5 * 3600e3).toISOString().slice(0, 10) === ymd : ymd === today));
}

const kindBadge = k => <Badge v={k === 'payment' ? 'Payment' : 'Sales'} color={k === 'payment' ? 'amber' : 'purple'} />;
function statusBadge(i, day, mode) {
  if (i.status === 'sent') return mode === 'live' ? <Badge v={`Sent ${timeOf(i.sentAt)}`} color="green" /> : <Badge v={`Would send ${timeOf(i.sentAt)}`} color="amber" />;
  if (i.status === 'skipped') return <Badge v="Skipped" color="gray" />;
  if (i.status === 'dropped') return <Badge v="Taken off" color="gray" />;
  if (i.status === 'review') return <Badge v="Needs your look" color="red" />;
  return i.ok ? <Badge v="Approved" color="green" /> : <Badge v={day.approvedAt ? 'Not approved' : 'To review'} color="amber" />;
}
const infoLine = i => !i.info ? '' : i.kind === 'payment'
  ? `${inr(i.info.overdueAmount)} overdue${i.info.maxOverdueDays ? ` · ${i.info.maxOverdueDays} days` : ''} · total pending ${inr(i.info.balance)}${i.info.promiseDue ? ` · follow-up ${fmtD(i.info.promiseDue)}` : ''}`
  : `Last bought ${i.info.lastItem || 'an item'}${i.info.daysSince ? ` · ${i.info.daysSince} days ago` : ''}`;

export default function AgentQueue({ shadow }) {
  const { toast, TC } = useToast();
  const [row, setRow] = useState(null);                 // { plan, updated_at } | null
  const [posts, setPosts] = useState([]);
  const [missing, setMissing] = useState(false);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState(null);
  const [edit, setEdit] = useState(null);               // { key, text }
  const [skipFor, setSkipFor] = useState(null);         // { key, date } — the skip choices are open for this customer
  const [moveFor, setMoveFor] = useState(null);         // { key, date } — the reschedule choices are open for this message
  const [showDone, setShowDone] = useState(false);
  const [, bump] = useState(0);
  const pending = useRef([]);                           // my actions not yet confirmed by the agent: { op, key, text, day, at }
  const stamp = useRef('');

  const load = useCallback(async (onlyIfChanged = false) => {
    if (!supabase) return;
    const pr = await supabase.from('agent_posts').select('id, status, repeat, active, last_day, schedule_at').eq('status', 'approved').limit(100);
    if (!pr.error) setPosts(pr.data || []);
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

  const send = async (op, key, text, day) => {
    const s = await DB.getSession(); if (!s) { toast('Sign in again first', 'error'); return false; }
    const a = { op, key: key || null, text: text || null, day: day || null };
    const { error } = await supabase.from('agent_plan_actions').insert({ user_id: s.user.id, ...a });
    if (error) { toast(error.message, 'error'); return false; }
    pending.current.push({ ...a, at: Date.now() }); bump(n => n + 1); watch(); return true;
  };
  // after a tap, look for the agent's answer every 2 seconds (for up to 45) instead of waiting for the 30-second round
  const watching = useRef(0);
  const watch = () => {
    const end = Date.now() + 45000; if (watching.current) { watching.current = end; return; } watching.current = end;
    const s0 = stamp.current;
    const t = setInterval(async () => { if (Date.now() > watching.current || stamp.current !== s0) { clearInterval(t); watching.current = 0; return; } await load(true); bump(n => n + 1); }, 2000);
  };

  if (missing) return <div style={{ ...card, borderColor: C.amber, background: C.amberSoft }}><b>One-time setup needed for the follow-up calendar.</b> Run the updated <code>supabase/agent_tables.sql</code> in the Supabase SQL editor (it is safe to run again), restart the agent, then reload this page.</div>;
  if (err) return <div style={{ ...card, borderColor: C.red, background: C.redSoft, color: C.red }}>{err}</div>;

  pending.current = pending.current.filter(a => Date.now() - a.at < 90000);      // if the agent never confirms (not running), show the real state again
  let plan = row && row.plan;
  if (plan && plan.v !== 2) plan = null;                                          // an older agent's single-day list: wait for the new one
  if (plan) for (const a of pending.current) plan = applyOptimistic(plan, a);

  const tests = (plan && plan.tests) || [];
  const testCard = tests.length > 0 && <div style={{ ...card, borderColor: C.purple + '66' }}>
    <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 2 }}>🧪 Test customers</div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>No hours, days, gaps or limits apply to them, and they never appear in the calendar. Build a case in the ERP (sale, payment, follow-up), wait ~20 s, then <b>Send now</b>. Their replies are handled at any hour.</div>
    {tests.map(r => <div key={r.partyId} style={{ padding: '10px 0', borderTop: `1px solid ${C.bdr}` }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <PartyLink id={r.partyId} name={r.name} style={{ fontSize: 14 }} />{r.phoneEnd && <span style={{ fontSize: 12, color: C.sub }}>…{r.phoneEnd}</span>}{r.kind && kindBadge(r.kind)}
        {r.lastSentAt && <span style={{ fontSize: 11, color: C.sub }}>last sent {timeOf(r.lastSentAt)}</span>}
      </div>
      {r.kind && r.info && <div style={{ fontSize: 12, color: C.sub, marginTop: 3 }}>{infoLine(r)}</div>}
      {r.reason ? <div style={{ fontSize: 12, color: C.amber, fontWeight: 600, marginTop: 4 }}>Nothing to send right now: {r.reason}</div>
        : <div style={{ marginTop: 6, padding: '8px 10px', background: C.bg, borderRadius: 7, fontSize: 13, whiteSpace: 'pre-wrap' }}>{r.text}</div>}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
        <Btn size="sm" variant="success" disabled={!!r.reason} onClick={async () => { if (await send('testSend', r.partyId)) toast(shadow ? 'Sent to the agent — in shadow mode it only records "would send"' : 'Sending — it reaches WhatsApp within about 20 seconds'); }}>Send now</Btn>
        <Btn size="sm" variant="secondary" onClick={async () => { if (await send('refresh')) toast('Re-reading the ERP…'); }}>Re-check</Btn>
        <Btn size="sm" variant="ghost" onClick={async () => { if (await send('testReset', r.partyId)) toast('Clearing opt-out, promises and conversation for ' + r.name); }}>Reset test customer</Btn>
      </div>
    </div>)}
  </div>;

  if (!plan || !plan.days || !plan.days.length) return <div><TC />{testCard}<div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 4 }}>📅 Follow-up calendar</div>
    <div style={{ fontSize: 13, color: C.sub }}>No calendar yet. It appears here once the agent is running with the updated code (it builds the next 2 weeks within a minute of starting).</div>
  </div></div>;

  const today = plan.today || plan.days[0].day;
  const mode = plan.mode || (shadow ? 'shadow' : 'live');
  // today while it is still open; otherwise (evening, Sunday) the next day that has people lined up
  const firstUseful = plan.days.find(d => d.day === today && !d.off && !d.closed) || plan.days.find(d => d.day > today && !d.off && d.items.some(i => LIVE.includes(i.status))) || plan.days.find(d => !d.off) || plan.days[0];
  const day = plan.days.find(d => d.day === sel) || firstUseful;
  const n = (d, s) => d.items.filter(i => i.status === s).length;
  const waiting = d => d.items.filter(i => LIVE.includes(i.status)).length;
  const toApprove = day.items.filter(i => i.status === 'queued' && !i.ok).length;
  const past = day.day < today;
  const dayPosts = postsOn(posts, day.day, today);

  const approve = async count => {
    const q = typeof count === 'number' ? count : n(day, 'queued');
    if (!window.confirm(`Approve ${q} message${q === 1 ? '' : 's'} for ${dayName(day.day, today)}, ${dateShort(day.day)}?${shadow ? '\n\nThe agent is in shadow mode: it will only record "would send".' : '\n\nThey go out one by one on that day, within your hours and limits. If a payment or sale comes in first, the list and messages update by themselves.'}`)) return;
    if (await send('approve', null, null, day.day)) toast('Approved — messages go out on ' + dateShort(day.day));
  };
  const saveEdit = async () => {
    const text = (edit.text || '').trim();
    if (!text) { toast('The message cannot be empty', 'error'); return; }
    if (text.length > 1000) { toast('Please keep it under 1000 characters', 'error'); return; }
    if (await send('edit', edit.key, text, day.day)) { setEdit(null); toast('Message saved'); }
  };

  const skipTo = async (i, opt) => { const okk = await send('skip', i.key, opt, day.day); if (okk) setSkipFor(null); return okk; };

  const renderItem = (i, idx) => {
    const dim = ['skipped', 'dropped'].includes(i.status), canAct = !past && !dim && i.status !== 'sent';
    const editing = edit && edit.key === i.key;
    const ind = dim ? 0 : 26;
    return <div key={i.key} style={{ padding: '12px 0', borderTop: `1px solid ${C.bdr}`, opacity: dim ? 0.65 : 1 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {!dim && <span style={{ fontSize: 12, color: C.sub, minWidth: 18 }}>{idx + 1}.</span>}
        <PartyLink id={i.partyId} name={i.name} style={{ fontSize: 14 }} />{kindBadge(i.kind)}{statusBadge(i, day, mode)}
        {i.tag === 'new' && <Badge v="Joined after approval" color="blue" />}{i.tag === 'reworded' && <Badge v="Wording changed" color="amber" />}{i.tag === 'updated' && <Badge v="Updated" color="blue" />}{i.edited && <Badge v="Your message" color="gray" />}
      </div>
      {(i.originLabel || i.movedFrom) && <div style={{ fontSize: 12, color: C.sub, margin: `3px 0 0 ${ind}px` }}>{i.originLabel}{i.movedFrom ? `${i.originLabel ? ' · ' : ''}moved from ${dateShort(i.movedFrom)} (that day was full or closed)` : ''}</div>}
      {infoLine(i) && <div style={{ fontSize: 12, color: C.sub, margin: `2px 0 0 ${ind}px` }}>{infoLine(i)}</div>}
      {!dim && !past && i.kind === 'payment' && i.tone && <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: `4px 0 0 ${ind}px`, fontSize: 12 }}>
        <span style={{ color: C.sub }}>Tone for {i.name.split(/[ ,]/)[0]}:</span>
        {['standard', 'gentle', 'normal', 'firm'].map(t => <button key={t} onClick={async () => { if (t !== i.tone && await send('tone', i.partyId, t)) toast(`${i.name}: ${t} tone from now on — the message updates in a few seconds`); }}
          style={{ padding: '2px 10px', borderRadius: 12, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, border: `1.5px solid ${i.tone === t ? (t === 'firm' ? C.red : t === 'gentle' ? C.green : C.blue) : C.bdr}`, background: i.tone === t ? (t === 'firm' ? C.redSoft : t === 'gentle' ? C.greenSoft || '#F0FDF4' : C.blue + '12') : 'transparent', color: i.tone === t ? C.txt : C.sub, fontWeight: i.tone === t ? 700 : 400 }}>{t === 'standard' ? 'Standard' : t === 'gentle' ? 'Gentle' : t === 'normal' ? 'Normal' : 'Firm'}</button>)}
        {i.toneBy === 'edit' && i.tone === 'firm' && <span style={{ color: C.sub }}>(from the firm words in your edit)</span>}
      </div>}
      {!dim && !past && i.kind === 'payment' && i.ownLines && i.ownLines.length > 0 && <div style={{ margin: `4px 0 0 ${ind}px`, fontSize: 12, color: C.sub }}>
        ✍️ Learnt from your last edit (used in turn, so messages don't repeat): {i.ownLines.map((l, k) => <i key={k}>“{l}” </i>)}
        <button onClick={async () => { if (await send('words', i.partyId)) toast('Your lines will no longer be added for ' + i.name); }} style={{ all: 'unset', cursor: 'pointer', color: C.blue, fontWeight: 600, marginLeft: 4 }}>Stop adding them</button>
      </div>}
      {!dim && i.chat && <details style={{ margin: `4px 0 0 ${ind}px`, fontSize: 12 }}><summary style={{ cursor: 'pointer', color: C.blue }}>Last conversation ({i.chat.length})</summary>
        {i.chat.map((c, k) => <div key={k} style={{ margin: '3px 0', color: C.sub }}><b style={{ color: C.txt }}>{c.who === 'them' ? i.name.split(/[ ,]/)[0] : c.who === 'you' ? 'You' : 'Agent'}</b>{c.at ? ` · ${new Date(c.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}: {c.text}</div>)}
      </details>}
      {dim && <div style={{ fontSize: 12, color: i.status === 'dropped' ? C.amber : C.sub, fontWeight: i.status === 'dropped' ? 600 : 400 }}>{i.status === 'dropped' ? 'Taken off: ' : ''}{i.reason}</div>}
      {i.note && !dim && <div style={{ fontSize: 12, color: i.status === 'review' ? C.red : C.amber, fontWeight: 600, margin: `3px 0 0 ${ind}px` }}>{i.note}</div>}
      {!dim && (editing
        ? <div style={{ margin: '8px 0 0 26px' }}>
            <textarea value={edit.text} onChange={e => setEdit({ key: i.key, text: e.target.value })} rows={7} maxLength={1000}
              style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13, resize: 'vertical' }} />
            <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
              <Btn size="sm" onClick={saveEdit}>Save message</Btn>
              <Btn size="sm" variant="secondary" onClick={() => setEdit(null)}>Cancel</Btn>
              {i.edited && <Btn size="sm" variant="ghost" onClick={async () => { if (await send('reset', i.key, null, day.day)) { setEdit(null); toast('Going back to the automatic message'); } }}>Back to automatic message</Btn>}
              <span style={{ fontSize: 11, color: C.sub, alignSelf: 'center' }}>Your own words are sent as written.</span>
            </div>
          </div>
        : i.text ? <div style={{ margin: '6px 0 0 26px', padding: '8px 10px', background: C.bg, borderRadius: 7, fontSize: 13, whiteSpace: 'pre-wrap', display: 'flex', gap: 10, alignItems: 'flex-start' }}>{i.media && <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}><img src={i.media} alt="product photo" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 6 }} />{(i.mediaMore || []).map((m, k) => <img key={k} src={m} alt="product photo" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 6 }} />)}{i.mediaMore && i.mediaMore.length > 0 && <span style={{ fontSize: 10, color: C.sub, textAlign: 'center' }}>one album</span>}</div>}<span>{i.text}</span></div> : null)}
      {!editing && !past && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: `8px 0 0 ${ind}px` }}>
        {canAct && <Btn size="sm" variant="secondary" onClick={() => setEdit({ key: i.key, text: i.text })}>Edit message</Btn>}
        {canAct && i.alts && i.alts.winback && <Btn size="sm" variant="secondary" onClick={async () => { if (await send('edit', i.key, i.alts.winback, day.day)) toast('Win-back message set for ' + i.name); }}>Use win-back message</Btn>}
        {(canAct || i.status === 'skipped') && <Btn size="sm" variant="secondary" onClick={() => { setSkipFor(null); setMoveFor(moveFor && moveFor.key === i.key ? null : { key: i.key, date: '' }); }}>📅 Reschedule</Btn>}
        {canAct && <Btn size="sm" variant="secondary" onClick={() => { setMoveFor(null); setSkipFor(skipFor && skipFor.key === i.key ? null : { key: i.key, date: '' }); }}>Skip…</Btn>}
        {i.status === 'review' && <Btn size="sm" onClick={() => send('keep', i.key, null, day.day)}>Keep my message</Btn>}
        {i.status === 'review' && <Btn size="sm" variant="secondary" onClick={() => send('reset', i.key, null, day.day)}>Use updated message</Btn>}
        {i.status === 'queued' && !i.ok && day.approvedAt && <Btn size="sm" variant="success" onClick={() => send('approveItem', i.key, null, day.day)}>Approve this one</Btn>}
        {i.status === 'skipped' && <Btn size="sm" variant="secondary" onClick={() => send('unskip', i.key, null, day.day)}>Undo skip</Btn>}
      </div>}
      {moveFor && moveFor.key === i.key && <div style={{ margin: `8px 0 0 ${ind}px`, padding: 10, border: `1px solid ${C.blue}55`, borderRadius: 8, background: C.blue + '0d' }}>
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Send {i.name}'s message on another day{i.edited ? ' (your edited text moves with it)' : ''}</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {[[0, 'Today'], [1, 'Tomorrow'], [2, 'In 2 days'], [7, 'In a week']].map(([n, l]) => { const to = addDays(today, n); return to === day.day ? null
            : <Btn key={n} size="sm" variant="secondary" onClick={async () => { if (await send('move', i.key, 'date:' + to, day.day)) { setMoveFor(null); toast(`Rescheduled to ${dateShort(to)} — approve that day for it to go`); } }}>{l}</Btn>; })}
          <input type="date" value={moveFor.date} min={today} onChange={e => setMoveFor({ ...moveFor, date: e.target.value })} style={{ padding: '4px 8px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 12 }} />
          <Btn size="sm" disabled={!moveFor.date || moveFor.date === day.day || moveFor.date < today} onClick={async () => { if (await send('move', i.key, 'date:' + moveFor.date, day.day)) { setMoveFor(null); toast('Rescheduled to ' + dateShort(moveFor.date) + ' — approve that day for it to go'); } }}>Move to this date</Btn>
          <Btn size="sm" variant="ghost" onClick={() => setMoveFor(null)}>Cancel</Btn>
        </div>
        <div style={{ fontSize: 11, color: C.sub, marginTop: 6 }}>It goes on that day (if the day is full, the next one). After it is sent, their reminders follow the usual pace again.</div>
      </div>}
      {canAct && skipFor && skipFor.key === i.key && <div style={{ margin: `8px 0 0 ${ind}px`, padding: 10, border: `1px solid ${C.bdr}`, borderRadius: 8, background: C.bg }}>
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Skip {i.name} — and then?</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {[[7, '1 week'], [14, '2 weeks'], [21, '3 weeks'], [28, '4 weeks']].map(([n, l]) => <Btn key={n} size="sm" variant="secondary" onClick={async () => { if (await skipTo(i, String(n))) toast(`Moved to ${dateShort(addDays(day.day, n))}`); }}>Move {l}</Btn>)}
          <input type="date" value={skipFor.date} min={addDays(day.day, 1)} onChange={e => setSkipFor({ ...skipFor, date: e.target.value })} style={{ padding: '4px 8px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 12 }} />
          <Btn size="sm" variant="secondary" disabled={!skipFor.date || skipFor.date <= day.day} onClick={async () => { if (await skipTo(i, 'date:' + skipFor.date)) toast('Next follow-up on ' + dateShort(skipFor.date)); }}>Set this date</Btn>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
          <Btn size="sm" variant="ghost" onClick={async () => { if (await skipTo(i, '')) toast('Skipped for this day only'); }}>Just this day</Btn>
          <Btn size="sm" variant="ghost" onClick={async () => { if (window.confirm(`Stop ${i.kind === 'payment' ? 'payment reminders' : i.kind === 'sales' ? 'sales check-ins' : 'this scheduled WhatsApp'} for ${i.name}? You can resume them from "On hold" below.`) && await skipTo(i, 'stop')) toast('Stopped — see On hold to resume'); }}>Stop {i.kind === 'payment' ? 'payment reminders' : i.kind === 'sales' ? 'sales check-ins' : 'it'}</Btn>
          <Btn size="sm" variant="ghost" onClick={() => setSkipFor(null)}>Cancel</Btn>
        </div>
      </div>}
    </div>;
  };

  const chip = d => {
    const w = waiting(d), sent = n(d, 'sent'), on = d.day === day.day, pc = postsOn(posts, d.day, today).length;
    const pay = d.items.filter(i => i.kind === 'payment' && LIVE.includes(i.status)).length, sal = w - pay;
    const tone = d.off ? C.sub : d.approvedAt ? C.green : w ? C.amber : C.sub;
    return <button key={d.day} onClick={() => { setSel(d.day); setEdit(null); }} title={d.off ? 'Not a sending day' : `${pay} payment · ${sal} sales${d.approvedAt ? ' · approved' : ''}`}
      style={{ flex: '0 0 auto', minWidth: 74, padding: '7px 8px', borderRadius: 9, cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left',
        border: `${on ? 2 : 1}px solid ${on ? C.blue : d.approvedAt ? C.green + '88' : C.bdr}`, background: on ? C.blue + '12' : d.off ? C.bg : C.surf, opacity: d.off ? 0.6 : 1 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: on ? C.blue : C.txt }}>{dayName(d.day, today)}</div>
      <div style={{ fontSize: 11, color: C.sub }}>{dateShort(d.day)}</div>
      <div style={{ fontSize: 12, fontWeight: 700, color: tone, marginTop: 3 }}>{d.off ? 'Off' : d.approvedAt ? `✓ ${w + sent}` : `${w}`}{!d.off && <span style={{ fontWeight: 500, color: C.sub }}> msg</span>}</div>
      {!d.off && (pay > 0 || sal > 0) && <div style={{ fontSize: 10, color: C.sub }}>💰{pay} · 🛒{sal}</div>}
      {pc > 0 && <div style={{ fontSize: 10, color: C.sub }}>📸 {pc}</div>}
    </button>;
  };

  const live = day.items.filter(i => i.status !== 'sent'), sentItems = day.items.filter(i => i.status === 'sent'), gone = day.skipped || [];
  const approvedDays = plan.days.filter(d => d.approvedAt && waiting(d)).length;

  return <><TC />{testCard}<div style={{ ...card, borderColor: day.approvedAt ? C.green + '66' : C.amber }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
      <div style={{ fontWeight: 800, fontSize: 15 }}>📅 Follow-up calendar <span style={{ fontWeight: 500, fontSize: 12, color: C.sub }}>— next 2 weeks · {approvedDays} day{approvedDays === 1 ? '' : 's'} approved</span></div>
      <Btn size="sm" variant="secondary" onClick={async () => { if (await send('refresh', null, null, today)) toast('Checking the latest payments, sales and follow-ups…'); }}>Re-check with latest data</Btn>
    </div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 8 }}>Payment reminders and sales check-ins, mixed, placed by your rules. A payment, a sale or a follow-up date moves people between days by itself, and each message is worked out for the day it goes out. Approve one day at a time; nothing goes out on a day you haven't approved.</div>
    <div style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 6, marginBottom: 8 }}>{plan.days.map(chip)}</div>

    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', borderTop: `1px solid ${C.bdr}`, paddingTop: 10 }}>
      <div style={{ fontWeight: 800, fontSize: 14 }}>{dayName(day.day, today)}, {new Date(day.day + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })}</div>
      {!past && !day.off && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {n(day, 'queued') > 0 && (!day.approvedAt || toApprove > 0) && <Btn size="sm" variant="success" onClick={approve}>{day.approvedAt ? `Approve ${toApprove} more` : '✓ Approve this day'}</Btn>}
        {day.approvedAt && <Btn size="sm" variant="ghost" onClick={async () => { if (window.confirm('Withdraw approval for this day? Nothing more will be sent on it until you approve again.') && await send('unapprove', null, null, day.day)) toast('Approval withdrawn'); }}>Withdraw approval</Btn>}
      </div>}
    </div>
    <div style={{ fontSize: 13, margin: '4px 0 6px', color: day.off ? C.sub : day.approvedAt ? C.green : C.amber, fontWeight: 600 }}>
      {day.off ? 'Not a sending day (see Settings → days).'
        : day.approvedAt ? `Approved ${new Date(day.approvedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} — sent one by one on this day within your hours and limits.`
        : 'Not approved yet — nothing goes out on this day until you approve it.'}
    </div>
    {!day.off && <div style={{ fontSize: 12, color: C.sub, marginBottom: 4 }}>
      {waiting(day)} waiting · {sentItems.length} {mode === 'live' ? 'sent' : 'would-send'} · {gone.filter(i => i.status === 'skipped').length} skipped · {gone.filter(i => i.status === 'dropped').length} taken off{n(day, 'review') ? ` · ${n(day, 'review')} need your look` : ''} · limit {day.limit}{day.closed && day.day === today ? ' · sending hours are over for today' : ''}
      {dayPosts.length > 0 && ` · 📸 ${dayPosts.length} Status post${dayPosts.length === 1 ? '' : 's'}`}
    </div>}
    {!past && !day.off && day.approvedAt && (() => {
      const added = day.items.filter(i => i.status === 'queued' && i.tag === 'new'), reworded = day.items.filter(i => i.status === 'queued' && i.tag === 'reworded'), updated = day.items.filter(i => i.tag === 'updated' && i.status !== 'sent'), off = gone.filter(i => i.status === 'dropped');
      if (!added.length && !reworded.length && !updated.length && !off.length) return null;
      const line = (c, t, list) => list.length ? <div style={{ fontSize: 12, padding: '2px 0' }}><b style={{ color: c }}>{t}</b> {list.map(i => i.name).join(', ')}</div> : null;
      return <div style={{ margin: '6px 0 8px', padding: '8px 10px', border: `1px solid ${added.length || reworded.length ? C.amber : C.bdr}`, borderRadius: 8, background: added.length || reworded.length ? '#FFFBEB' : C.bg }}>
        <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 2 }}>Changes since you approved this day</div>
        {line(C.amber, `Waiting for your OK — added (${added.length}):`, added)}
        {line(C.amber, `Waiting for your OK — wording changed (${reworded.length}):`, reworded)}
        {line(C.blue, `Figures updated, still approved (${updated.length}):`, updated)}
        {off.length > 0 && <div style={{ fontSize: 12, padding: '2px 0' }}><b style={{ color: C.sub }}>Taken off ({off.length}):</b> {off.map(i => `${i.name} (${i.reason})`).join(' · ')}</div>}
        {(added.length > 0 || reworded.length > 0) && <div style={{ marginTop: 6 }}><Btn size="sm" variant="success" onClick={() => approve(added.length + reworded.length)}>{`Approve these ${added.length + reworded.length} change${added.length + reworded.length === 1 ? '' : 's'}`}</Btn> <span style={{ fontSize: 11, color: C.sub }}>Nothing new goes out on this day until you do. Or approve them one by one below.</span></div>}
      </div>;
    })()}
    {!day.off && !live.length && !sentItems.length && <div style={{ padding: '14px 0', color: C.sub, fontSize: 13 }}>Nobody is lined up for this day{gone.length ? ' (everyone was skipped or taken off)' : ''}.</div>}
    {live.map((i, idx) => renderItem(i, idx))}
    {sentItems.length > 0 && <div style={{ marginTop: 6 }}>{sentItems.map((i, idx) => renderItem(i, live.length + idx))}</div>}
    {gone.length > 0 && <div style={{ marginTop: 6 }}>
      <button onClick={() => setShowDone(v => !v)} style={{ all: 'unset', cursor: 'pointer', fontSize: 12, color: C.blue, fontWeight: 600 }}>{showDone ? '▲ Hide' : '▼ Show'} skipped / taken off ({gone.length})</button>
      {showDone && gone.map((i, idx) => renderItem(i, idx))}
    </div>}
  </div>
  <CallList list={plan.callList} />
  <StandingCard standing={plan.standing} />
  <SalesDeskCard desk={plan.salesDesk} />
  <NewNumbers leads={plan.leads} send={send} toast={toast} />
  <LearnCard learn={plan.learn} send={send} toast={toast} />
  <SalesResults report={plan.salesReport} />
  {(plan.held || []).length > 0 && <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>⏸ On hold <Badge v={plan.held.length} color="gray" /></div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>Customers the agent is not messaging right now, and why. Recent chats clear by themselves; the others wait for you.</div>
    {plan.held.map(h => <div key={h.key + h.reason} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', padding: '8px 0', borderTop: `1px solid ${C.bdr}`, flexWrap: 'wrap' }}>
      <div style={{ minWidth: 0, flex: 1 }}>
        <PartyLink id={h.partyId} name={h.name} style={{ fontSize: 13 }} /> {h.kind && kindBadge(h.kind)}
        <div style={{ fontSize: 12, color: C.sub }}>{h.reason}{h.until ? ` · next on ${dateShort(h.until)}` : ''}</div>
      </div>
      {h.resume && <Btn size="sm" variant="secondary" onClick={async () => { if (await send('resume', h.key)) toast('Resumed — ' + h.name + ' is back in the calendar'); }}>Resume</Btn>}
    </div>)}
  </div>}
  </>;
}
