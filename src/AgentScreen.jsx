// ────────────────────────────────────────────────────────────────────────────────
// Agent — what the WhatsApp agent is doing, in one place.
//
//  • Status      is it running, shadow or live, today's counts, pause / resume
//  • List        the day's customers + messages: review, skip, edit, approve (AgentQueue.jsx)
//  • Needs you   customers whose reply the agent would not handle (disputes, "already paid", ...)
//  • Promises    dates customers gave; one tap adds them to Follow-ups
//  • Activity    every message it sent / would send / received, by day
//  • Settings    limits and hours, keyword reply rules (with a tester), and instructions for the AI — saved here,
//                picked up by the agent within about 20 seconds (and always kept inside hard safety ceilings)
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
import AgentPosts from './AgentPosts.jsx';
import AgentQueue from './AgentQueue.jsx';
import PartyLink from './PartyLink.jsx';
import { ProductCards, SalesSettings } from './AgentSales.jsx';
import { ACTIONS, STARTER_RULES, DEFAULT_LIMITS, LIMIT_RANGES, sanitizeSettings, matchRule, fillTemplate, normPhone } from './agentRules.mjs';
import { noRateCats } from './salesKit.mjs';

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

// ── Settings: limits, keyword reply rules, instructions ─────────────────────────────────────────────
const inp = { padding: '6px 9px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13, boxSizing: 'border-box' };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LIMIT_FIELDS = [
  ['maxNewPerDay', 'Most new conversations a day', 'the daily ceiling'], ['rampStart', 'Day-1 limit', 'first sending day'], ['rampHoldDays', 'Stay at the day-1 limit for (days)', '1 = grow from day 2'], ['rampStep', 'Then grow by (per day)', 'until it reaches the daily ceiling'],
  ['maxPerHour', 'Most per hour', ''], ['gapSecondsMin', 'Shortest pause between messages (sec)', ''], ['gapSecondsMax', 'Longest pause (sec)', ''],
  ['paymentGapDays', 'Payment reminders every (days), while the oldest bill is young', 'first reminder goes when a bill is due'],
  ['payWeeklyFromDays', 'From this bill age (days since invoice)…', ''], ['payWeeklyGapDays', '…remind every (days)', 'weekly = 7'],
  ['payFrequentFromDays', 'From this bill age (days since invoice)…', ''], ['payFrequentGapDays', '…remind every (days)', '2 ≈ three times a week'],
  ['afterPaymentDays', 'No reminder within this many days of a payment', ''], ['chatQuietDays', 'After any chat with the customer, wait (days)', 'yours or theirs; 0 = don\'t wait'],
  ['standingOn', 'Treat customers by how much they buy and how they pay (big buyers: patient + sales; small late payers: money first)', '1 = yes, 0 = the same pace for everyone'], ['noteReplies', 'Write customers\' replies (promises, disputes, questions, enquiries) into the party\'s follow-up history', '1 = yes, 0 = keep them only in the agent'], ['thankYou', 'Thank the customer when a payment is recorded', '1 = yes, with the new balance'], ['thankOfferPct', 'After the thank-you, offer new sales if they paid at least this % of what was due', '50 = half; 0 = never offer'], ['readScreenshots', 'Read the amount from payment screenshots (on this computer) and ask you to record it', '1 = yes, 0 = no'], ['dispatchMsg', 'Dispatch message when a sale is entered', '1 = yes (15 min after, within hours; wording in Sales messages)'], ['polls', 'Tap-to-answer poll after product photos and "maal mil gaya?" (never after payment reminders)', '1 = yes (a tap works like typing the answer)'], ['albums', 'Send 2 or more product photos as one album', '1 = yes'], ['waLabels', 'Label chats in WhatsApp Business (Payment due, 90+ days, Promised, Lighter buyer, New lead)', '1 = yes'], ['catalog', 'Keep the WhatsApp Business catalogue in sync with Ready product cards', '1 = yes (no rates). Off: WhatsApp does not accept catalogue changes from a linked device right now (tested 6 Dec 2026)'], ['receivedCheckDays', 'Ask "maal mil gaya?" this many days after dispatch', '0 = never; skipped if marked delivered'], ['goodPayerSlow', 'Gentler pace for customers who usually pay on time', '1 = yes'],
  ['monthlyStatement', 'Balance statement on the 1st of every month', '1 = yes, to everyone with a balance (off by default)'],
  ['salesGapDays', 'Sales message to the same customer every (days)', 'target: everyone every 15 days'],
  ['salesCycleDays', 'First sales message this many days after the last purchase', ''], ['lighterGapDays', 'Lighter customers: every (days) after their last order', ''],
  ['cycleNudge', 'Regular customers: message at their own usual order time', '1 = yes (e.g. orders every 20 days → day 18)'], ['introGapDays', 'Never bought: introduction every (days)', '0 = never'],
  ['maxCards', 'Product photos per reply', ''], ['slowDays', 'Slow stock: no sale or purchase for (days)', ''], ['leadReplies', 'Answer new numbers (not in parties, not in your phone)', '0 = only tell me (no reply) · 1 = namaste + photos without rates'], ['salesSharePct', 'Sales share of each day\'s messages (%)', '40 = 2 of every 5; unused slots go to payment'], ['minBalance', 'Skip balances below (₹)', ''], ['smallLeftover', 'Small old leftover (₹)', 'an old bill below this and under 10% of the balance doesn\'t make reminders faster'],
  ['maxUnansweredPayment', 'Stop after this many unanswered reminders', 'then it asks you to call'],
  ['maxPostsPerDay', 'Most Status posts a day', '100 = no limit (everything due goes out), 0 turns Status posts off'], ['statusGapMinutes', 'Minutes between Status posts', '0 = everything due goes out together'], ['statusAnyTime', 'Post Status at any hour or day', '1 = always open, 0 = only in business hours'],
  ['pauseStopsStatus', 'Pause also stops Status posts', '0 = no, Status posts keep going while messages are paused · 1 = yes'], ['pauseStopsReplies', 'Pause also stops automatic replies to customers', '1 = yes · 0 = replies (QR, account, bills…) keep going while reminders are paused'],
  ['autoApproveNext', 'A customer who joins an approved day is approved too', '0 = it waits for your approval (default), 1 = it goes out without asking'],
  ['sendRefreshMinutes', 'Re-read payments before sending if data is older than (min)', 'smaller = fresher, more data use'],
];
const newRule = () => ({ id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: 'New rule', enabled: true, action: 'reply', notify: false, keywords: [], reply: '' });

// Your QR code and bank account details: sent automatically when a customer asks ("QR bhejo", "account number", "kisme karna hai").
function PayInfoEditor({ value, onChange, toast }) {
  const [up, setUp] = useState(false);
  const pick = async e => {
    const file = e.target.files && e.target.files[0]; e.target.value = ''; if (!file) return;
    if (!/^image\//.test(file.type)) { toast('Choose a photo of the QR code', 'error'); return; }
    setUp(true);
    try { const url = await DB.uploadPhoto(file, 'payment'); onChange({ ...value, qrUrl: url }); toast('QR code added — press Save settings'); }
    catch (err) { toast(err.message || 'Could not upload the QR code', 'error'); }
    setUp(false);
  };
  return <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 9, padding: 12, marginBottom: 14 }}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>Payment details</div>
    <div style={{ fontSize: 11, color: C.sub, marginBottom: 8 }}>Sent automatically when a customer asks for the QR code or account number (both for “kisme karna hai”). Reminders also tell customers they can type <b>QR</b>.</div>
    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
      <label style={{ cursor: 'pointer', width: 110, height: 110, border: `1.5px dashed ${C.bdr}`, borderRadius: 9, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', fontSize: 12, color: C.sub, textAlign: 'center', flexShrink: 0 }}>
        <input type="file" accept="image/*" onChange={pick} style={{ display: 'none' }} />
        {value.qrUrl ? <img src={value.qrUrl} alt="QR code" style={{ width: '100%', height: '100%', objectFit: 'contain' }} /> : up ? 'Uploading…' : '＋ QR code photo'}
      </label>
      <div style={{ flex: 1, minWidth: 220 }}>
        <textarea value={value.account} maxLength={600} rows={4} onChange={e => onChange({ ...value, account: e.target.value })}
          placeholder={'Bank account details, sent as written. For example:\nUpkaran\nA/c no: …\nIFSC: …\nBank: …'}
          style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13, resize: 'vertical' }} />
        {value.qrUrl && <button type="button" onClick={() => onChange({ ...value, qrUrl: '' })} style={{ all: 'unset', cursor: 'pointer', fontSize: 12, color: C.red }}>Remove QR code</button>}
      </div>
    </div>
  </div>;
}

// Settings sections (Settings tab) and which fields each one shows
const SETTING_GROUPS = [
  ['pace', 'Sending pace', ['maxNewPerDay', 'rampStart', 'rampHoldDays', 'rampStep', 'maxPerHour', 'gapSecondsMin', 'gapSecondsMax', 'salesSharePct', 'autoApproveNext', 'sendRefreshMinutes']],
  ['payment', 'Payment reminders', ['paymentGapDays', 'payWeeklyFromDays', 'payWeeklyGapDays', 'payFrequentFromDays', 'payFrequentGapDays', 'afterPaymentDays', 'chatQuietDays', 'minBalance', 'smallLeftover', 'maxUnansweredPayment', 'goodPayerSlow', 'standingOn', 'noteReplies', 'thankYou', 'thankOfferPct', 'readScreenshots', 'monthlyStatement']],
  ['sales', 'Sales follow-ups', ['salesGapDays', 'salesCycleDays', 'lighterGapDays', 'cycleNudge', 'introGapDays', 'maxCards', 'slowDays', 'leadReplies']],
  ['orders', 'Orders & dispatch', ['dispatchMsg', 'receivedCheckDays']],
  ['pause', 'When paused', ['pauseStopsStatus', 'pauseStopsReplies']],
  ['status', 'Status posts', ['maxPostsPerDay', 'statusGapMinutes', 'statusAnyTime']],
  ['features', 'Polls, albums, labels, catalogue', ['polls', 'albums', 'waLabels', 'catalog']],
  ['contact', 'Payment details & alerts', []],
  ['wording', 'Sales message wording', []],
];
const groupOf = k => (SETTING_GROUPS.find(g => g[2].includes(k)) || SETTING_GROUPS[0])[0];

function SettingsPanel({ control, toast, onSaved, section = 'settings', onDirty = () => {} }) {
  const [sub, setSub] = useState(() => { try { return localStorage.getItem('agentSettingsSub') || 'pace'; } catch { return 'pace'; } });
  const pickSub = k => { setSub(k); try { localStorage.setItem('agentSettingsSub', k); } catch {} };
  const mobile = useIsMobile();
  const saved = useRef(null);
  const fromControl = () => sanitizeSettings(control?.settings || { limits: DEFAULT_LIMITS, rules: STARTER_RULES, instructions: '' });
  const [draft, setDraft] = useState(fromControl);
  const [kwText, setKwText] = useState(() => Object.fromEntries(fromControl().rules.map(r => [r.id, r.keywords.join(', ')])));
  const [probe, setProbe] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { // the saved copy changed (first load, or saved elsewhere) and there are no edits in progress → follow it
    const next = fromControl(), key = JSON.stringify(control?.settings || null);
    if (saved.current !== key && (saved.current === null || JSON.stringify(draft) === saved.current_draft)) { setDraft(next); setKwText(Object.fromEntries(next.rules.map(r => [r.id, r.keywords.join(', ')]))); saved.current_draft = JSON.stringify(next); }
    saved.current = key;
  }, [control?.settings_at]);   // eslint-disable-line react-hooks/exhaustive-deps

  const setLimit = (k, v) => setDraft(d => ({ ...d, limits: { ...d.limits, [k]: v === '' ? '' : Number(v) } }));
  const toggleDay = i => setDraft(d => ({ ...d, limits: { ...d.limits, daysOn: d.limits.daysOn.includes(i) ? d.limits.daysOn.filter(x => x !== i) : [...d.limits.daysOn, i].sort() } }));
  const setRule = (id, patch) => setDraft(d => ({ ...d, rules: d.rules.map(r => r.id === id ? { ...r, ...patch } : r) }));
  const move = (i, dir) => setDraft(d => { const r = [...d.rules], j = i + dir; if (j < 0 || j >= r.length) return d; [r[i], r[j]] = [r[j], r[i]]; return { ...d, rules: r }; });
  const withKeywords = () => ({ ...draft, rules: draft.rules.map(r => ({ ...r, keywords: (kwText[r.id] ?? r.keywords.join(', ')).split(',').map(x => x.trim()).filter(Boolean) })) });

  const save = async () => {
    const clean = sanitizeSettings(withKeywords());
    setBusy(true);
    const s = await DB.getSession();
    if (!s) { toast('Sign in again first', 'error'); setBusy(false); return; }
    const at = new Date().toISOString();
    { const fresh = await supabase.from('agent_control').select('settings').eq('user_id', s.user.id).maybeSingle();     // the Status audiences are edited on their own screen: keep the saved ones
      if (!fresh.error && fresh.data?.settings?.statusAudiences) clean.statusAudiences = sanitizeSettings(fresh.data.settings).statusAudiences;
      if (!fresh.error && fresh.data?.settings?.stickers) clean.stickers = sanitizeSettings(fresh.data.settings).stickers; }
    const { error } = await supabase.from('agent_control').upsert({ user_id: s.user.id, settings: clean, settings_at: at }, { onConflict: 'user_id' });
    setBusy(false);
    if (error) { toast(/settings/.test(error.message) ? 'Run the updated supabase/agent_tables.sql first (it adds the settings columns)' : error.message, 'error'); return; }
    setDraft(clean); setKwText(Object.fromEntries(clean.rules.map(r => [r.id, r.keywords.join(', ')])));
    saved.current = JSON.stringify(clean); saved.current_draft = JSON.stringify(clean);
    onSaved({ settings: clean, settings_at: at }); toast('Saved — the agent applies it within about 20 seconds');
  };

  const test = (() => {
    if (!probe.trim()) return null;
    const hit = matchRule(probe, withKeywords().rules);
    if (!hit) return { none: true };
    const r = hit.rule;
    return { r, kw: hit.keyword, text: fillTemplate(r.reply, { name: 'Demo Traders', balance: 12000, overdue: 9000, date: 'tomorrow’s date' }) };
  })();

  const dirty = JSON.stringify(sanitizeSettings(withKeywords())) !== JSON.stringify(sanitizeSettings(control?.settings || { limits: DEFAULT_LIMITS, rules: STARTER_RULES, instructions: '' }));
  useEffect(() => { onDirty(dirty); }, [dirty]);   // eslint-disable-line react-hooks/exhaustive-deps
  const L = draft.limits;
  const label = { fontSize: 12, color: C.sub, display: 'block', marginBottom: 3 };
  const S = section === 'settings', fields = LIMIT_FIELDS.filter(([k]) => groupOf(k) === sub);

  return <div>
    {S && (mobile
      ? <select aria-label="Settings section" value={sub} onChange={e => pickSub(e.target.value)} style={{ ...inp, width: '100%', marginBottom: 12, fontWeight: 700 }}>{SETTING_GROUPS.map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select>
      : <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>{SETTING_GROUPS.map(([k, name]) => <Chip key={k} v={name} active={sub === k} onClick={() => pickSub(k)} />)}</div>)}
    {S && sub === 'pace' && <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end', marginBottom: 10 }}>
      <label><span style={label}>From (hour, IST)</span><input type="number" min={LIMIT_RANGES.hoursStart[0]} max={LIMIT_RANGES.hoursStart[1]} value={L.hoursStart} onChange={e => setLimit('hoursStart', e.target.value)} style={{ ...inp, width: 70 }} /></label>
      <label><span style={label}>To (hour, IST)</span><input type="number" min={LIMIT_RANGES.hoursEnd[0]} max={LIMIT_RANGES.hoursEnd[1]} value={L.hoursEnd} onChange={e => setLimit('hoursEnd', e.target.value)} style={{ ...inp, width: 70 }} /></label>
      <div><span style={label}>Working days</span><div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>{DAYS.map((d, i) => <Chip key={d} v={d} active={L.daysOn.includes(i)} onClick={() => toggleDay(i)} />)}</div></div>
    </div>}
    {S && fields.length > 0 && <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : 'repeat(3, 1fr)', gap: 10, marginBottom: 6 }}>
      {fields.map(([k, name, hint]) => <label key={k}><span style={label}>{name}{hint ? <span style={{ color: C.sub }}> · {hint}</span> : null}</span>
        <input type="number" min={LIMIT_RANGES[k][0]} max={LIMIT_RANGES[k][1]} value={L[k]} onChange={e => setLimit(k, e.target.value)} style={{ ...inp, width: '100%' }} /></label>)}
    </div>}
    {S && fields.length > 0 && <div style={{ fontSize: 11, color: C.sub, marginBottom: 14 }}>Whatever you type is kept inside safety ceilings (for example at most {LIMIT_RANGES.maxNewPerDay[1]} new conversations a day, hours between {LIMIT_RANGES.hoursStart[0]}:00 and {LIMIT_RANGES.hoursEnd[1]}:00).</div>}

    {S && sub === 'contact' && <>
    <PayInfoEditor value={draft.payInfo || { account: '', qrUrl: '' }} onChange={v => setDraft(d => ({ ...d, payInfo: v }))} toast={toast} />
    <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 9, padding: 12, marginBottom: 14 }}>
      <div style={{ fontWeight: 800, marginBottom: 2 }}>Send my alerts to</div>
      <div style={{ fontSize: 11, color: C.sub, marginBottom: 8 }}>Your own WhatsApp number: “customer needs you”, wrong numbers, payment screenshots and the evening summary go here. You can also send <b>pause</b>, <b>resume</b> or <b>status</b> from it. Empty = the agent's own number (WhatsApp “message yourself”).</div>
      <input value={draft.alertPhone || ''} inputMode="tel" maxLength={16} placeholder="10-digit mobile number" onChange={e => setDraft(d => ({ ...d, alertPhone: e.target.value.replace(/[^\d+ ]/g, '') }))}
        style={{ width: 200, padding: '8px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 14 }} />
      {draft.alertPhone && !normPhone(draft.alertPhone) && <div style={{ fontSize: 12, color: C.red, marginTop: 4 }}>Not a valid Indian mobile number — it will be ignored</div>}
    </div>
    </>}

    {S && sub === 'orders' && (() => { const oa = draft.orderAlerts || { on: true, groups: [], phones: [], photoCheck: true }, set = p => setDraft(d => ({ ...d, orderAlerts: { ...oa, ...p } })), txt = v => Array.isArray(v) ? v.join(', ') : v || '';
      const badPh = String(txt(oa.phones)).split(/[,\n]/).map(x => x.trim()).filter(x => x && !normPhone(x));
      return <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 9, padding: 12, marginBottom: 14 }}>
        <div style={{ fontWeight: 800, marginBottom: 2 }}>New sales orders</div>
        <div style={{ fontSize: 11, color: C.sub, marginBottom: 8 }}>Every new Sales Order (typed in the app or sent as <b>order …</b> in WhatsApp “message yourself”) is sent as the dispatch message to these groups and numbers. Groups by their exact WhatsApp name — the agent's number must be a member.</div>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, marginBottom: 8 }}><input type="checkbox" checked={oa.on !== false} onChange={e => set({ on: e.target.checked })} /> Send new orders</label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <label><span style={{ fontSize: 12, fontWeight: 600 }}>WhatsApp groups (comma between)</span><input value={txt(oa.groups)} onChange={e => set({ groups: e.target.value })} placeholder="Upkaran Dispatch Group" style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13 }} /></label>
          <label><span style={{ fontSize: 12, fontWeight: 600 }}>Numbers (comma between)</span><input value={txt(oa.phones)} inputMode="tel" onChange={e => set({ phones: e.target.value.replace(/[^\d+, ]/g, '') })} placeholder="9329102358" style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13 }} /></label>
        </div>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, marginTop: 8 }}><input type="checkbox" checked={oa.fromGroup !== false} onChange={e => set({ fromGroup: e.target.checked })} /> Save an order I post in these groups as a Sales Order (party on the first line, then items with quantity, optional @rate, optional transport line)</label>
        {badPh.length > 0 && <div style={{ fontSize: 12, color: C.red, marginTop: 4 }}>Not a valid mobile number: {badPh.join(', ')}</div>}
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, marginTop: 8 }}><input type="checkbox" checked={oa.photoCheck !== false} onChange={e => set({ photoCheck: e.target.checked })} /> Remind me when the bill + bilty photos were not sent to the customer after a sale</label>
      </div>; })()}
    {S && sub === 'wording' && <SalesSettings value={draft.sales} onChange={v => setDraft(d => ({ ...d, sales: v }))} />}

    {section === 'rules' && <>

    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '4px 0 4px' }}>
      <div style={{ fontWeight: 800 }}>Reply rules <span style={{ fontWeight: 500, color: C.sub, fontSize: 12 }}>— when a customer’s reply contains these words, do this. The first rule from the top that matches is used; rules that send your QR code, account details or bills are sent as well.</span></div>
      <div style={{ display: 'flex', gap: 6 }}>
        <Btn size="sm" variant="secondary" onClick={() => { const r = newRule(); setDraft(d => ({ ...d, rules: [...d.rules, r] })); setKwText(k => ({ ...k, [r.id]: '' })); }}>+ Add rule</Btn>
        <Btn size="sm" variant="ghost" onClick={() => { const st = sanitizeSettings({ rules: STARTER_RULES }).rules; setDraft(d => ({ ...d, rules: st })); setKwText(Object.fromEntries(st.map(r => [r.id, r.keywords.join(', ')]))); }}>Reset to starter rules</Btn>
      </div>
    </div>
    <div style={{ fontSize: 11, color: C.sub, marginBottom: 8 }}>Words match whole words (kal, kar diya). Put * at the end to match more (order* matches orders). In the reply text you can use {'{name}'}, {'{balance}'}, {'{overdue}'} and {'{date}'}. Anything not covered by a rule is passed to you.</div>
    {draft.rules.map((r, i) => <div key={r.id} style={{ border: `1px solid ${C.bdr}`, borderRadius: 9, padding: 10, marginBottom: 8, opacity: r.enabled ? 1 : 0.55 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 }}>
        <input type="checkbox" checked={r.enabled} onChange={e => setRule(r.id, { enabled: e.target.checked })} title="On / off" />
        <input value={r.name} onChange={e => setRule(r.id, { name: e.target.value })} style={{ ...inp, flex: 1, minWidth: 150, fontWeight: 700 }} />
        <select value={r.action} onChange={e => setRule(r.id, { action: e.target.value })} style={inp}>{Object.entries(ACTIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}><input type="checkbox" checked={r.notify} onChange={e => setRule(r.id, { notify: e.target.checked })} /> Also alert me</label>
        <Btn size="sm" variant="ghost" onClick={() => move(i, -1)}>↑</Btn><Btn size="sm" variant="ghost" onClick={() => move(i, 1)}>↓</Btn>
        <Btn size="sm" variant="danger" onClick={() => setDraft(d => ({ ...d, rules: d.rules.filter(x => x.id !== r.id) }))}>Delete</Btn>
      </div>
      <input placeholder="Words, separated by commas (e.g. kal, parso, friday)" value={kwText[r.id] ?? r.keywords.join(', ')} onChange={e => setKwText(k => ({ ...k, [r.id]: e.target.value }))} style={{ ...inp, width: '100%', marginBottom: 6 }} />
      {['reply', 'escalate', 'promise', 'stop'].includes(r.action) && <textarea rows={2} placeholder={r.action === 'escalate' ? 'Optional polite line to the customer (leave empty to send nothing)' : 'Reply to the customer'} value={r.reply} onChange={e => setRule(r.id, { reply: e.target.value })} style={{ ...inp, width: '100%', resize: 'vertical' }} />}
    </div>)}

    <div style={{ border: `1px dashed ${C.bdr}`, borderRadius: 9, padding: 10, margin: '10px 0 14px' }}>
      <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Test a reply</div>
      <input placeholder="Type what a customer might write, e.g. “bhaiya kal tak kar dunga”" value={probe} onChange={e => setProbe(e.target.value)} style={{ ...inp, width: '100%' }} />
      {test && <div style={{ marginTop: 8, fontSize: 13 }}>
        {test.none
          ? <span>No rule matches → the agent passes it to you (and sends one fixed polite line).</span>
          : <><span>Matches <b>{test.r.name}</b> (word “{test.kw}”) → <b>{ACTIONS[test.r.action]}</b>{test.r.notify ? ' · alerts you' : ''}</span>
              {test.text && <div style={{ marginTop: 6, padding: '8px 10px', background: C.bg, borderRadius: 7, whiteSpace: 'pre-wrap' }}>{test.text}</div>}</>}
      </div>}
    </div>

    <div style={{ fontWeight: 800, margin: '4px 0 4px' }}>Instructions for the AI</div>
    <div style={{ fontSize: 11, color: C.sub, marginBottom: 6 }}>Tone and business notes. Used only once an Anthropic key is connected on the Mac. They can never switch off the safety rules.</div>
    <textarea rows={5} value={draft.instructions} onChange={e => setDraft(d => ({ ...d, instructions: e.target.value }))} style={{ ...inp, width: '100%', resize: 'vertical', marginBottom: 12 }} />
    </>}

    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', position: 'sticky', bottom: mobile ? 64 : 0, background: '#fff', padding: '10px 0', borderTop: `1px solid ${C.bdr}`, marginTop: 8, zIndex: 2 }}>
      <Btn onClick={save} disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save settings'}</Btn>
      {dirty ? <span style={{ fontSize: 12, color: C.amber }}>Unsaved changes (Reply rules and Settings are saved together)</span> : <span style={{ fontSize: 12, color: C.sub }}>{control?.settings_at ? 'Saved ' + ago(control.settings_at) : 'Using the starter settings (nothing saved yet)'}</span>}
    </div>
  </div>;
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
  const [tab, setTabState] = useState(() => { try { return localStorage.getItem('agentTab') || 'calendar'; } catch { return 'calendar'; } });
  const setTab = k => { setTabState(k); try { localStorage.setItem('agentTab', k); } catch {} };
  const [settingsDirty, setSettingsDirty] = useState(false);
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
    if (error) { toast(error.message, 'error'); return; }
    setEsc(l => l.filter(x => x.id !== e.id));
    const s = e.phone && await DB.getSession();                // the agent holds this customer's reminders until their message is handled
    if (s) await supabase.from('agent_plan_actions').insert({ user_id: s.user.id, op: 'handled', key: e.phone, day: null, text: null });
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
    return ['message', 'status', 'plan', 'send-failed', 'draft-rejected', 'auto-paused', 'mode-change', 'control'].includes(e.type);
  });

  return <div>
    <TC />
    <SectionHead title="WhatsApp Agent" sub="What the agent is doing for payment and sales follow-ups"
      action={<div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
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

      {mobile ? <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10, fontSize: 12 }}>
        {[[!control?.heartbeat_at ? 'Never seen' : running ? (hb?.paused ? '⏸ Paused' : '● Running') : '● Not running', !control?.heartbeat_at ? C.sub : !running ? C.red : hb?.paused ? C.amber : C.green],
          [`Today ${hb ? `${hb.today.payment + hb.today.sales}/${hb.limitToday}` : '—'}`, C.blue], [`Needs you ${esc.length}`, esc.length ? C.red : C.green, () => setTab('inbox')],
          [`Lined up ${hb ? hb.candidates.payment + hb.candidates.sales : '—'}`, C.purple]].map(([v, col, on], i) =>
          <span key={i} onClick={on} style={{ padding: '5px 10px', borderRadius: 14, background: '#fff', border: `1px solid ${C.bdr}`, color: col, fontWeight: 700, cursor: on ? 'pointer' : 'default' }}>{v}</span>)}
      </div>
      : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginBottom: 14 }}>
        <StatCard label="Agent" value={!control?.heartbeat_at ? 'Never seen' : running ? (hb?.paused ? 'Paused' : 'Running') : 'Not running'}
          color={!control?.heartbeat_at ? C.sub : !running ? C.red : hb?.paused ? C.amber : C.green}
          sub={control?.heartbeat_at ? `${hb?.mode ? hb.mode.toUpperCase() + ' · ' : ''}seen ${ago(control.heartbeat_at)}` : 'start it on the Mac'} />
        <StatCard label="Today" value={hb ? `${hb.today.payment + hb.today.sales} / ${hb.limitToday}` : '—'} color={C.blue}
          sub={hb ? `${hb.today.payment} payment · ${hb.today.sales} sales · ${hb.today.replies} replies${hb.postLimit ? ` · ${hb.postsToday || 0}${hb.postLimit >= 100 ? '' : '/' + hb.postLimit} posts` : ''}` : 'new conversations / daily limit'} />
        <div onClick={() => setTab('inbox')} style={{ cursor: 'pointer' }} title="Open Inbox"><StatCard label="Needs you" value={esc.length} color={esc.length ? C.red : C.green} sub={esc.length ? 'customer replies to handle' : 'nothing waiting'} /></div>
        <StatCard label="Lined up" value={hb ? hb.candidates.payment + hb.candidates.sales : '—'} color={C.purple}
          sub={hb ? `${hb.candidates.payment} overdue · ${hb.candidates.sales} sales check-ins` : ''} />
      </div>}

      <div style={{ display: 'flex', gap: 8, marginBottom: mobile ? 10 : 14, flexWrap: 'wrap', alignItems: 'center' }}>
        {running && (hb?.paused
          ? <Btn variant="success" onClick={() => sendCommand('resume')}>▶ Resume agent</Btn>
          : <Btn variant="amber" onClick={() => sendCommand('pause')}>⏸ Pause agent</Btn>)}
        {hb?.paused && <span style={{ fontSize: 12, color: C.sub }}>Paused {hb.pausedBy === 'app' ? 'from this screen' : 'on the Mac / by WhatsApp command'}.</span>}
        {!running && control?.heartbeat_at && <span style={{ fontSize: 12, color: C.red }}>The agent has not reported for a while — check that the Mac is awake and online.</span>}
      </div>

      <div role="tablist" style={{ display: mobile ? 'grid' : 'flex', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4, overflowX: mobile ? 'visible' : 'auto', whiteSpace: 'nowrap', position: 'sticky', top: 0, zIndex: 5, background: C.bg, padding: '6px 0', margin: '0 0 12px', borderBottom: `1px solid ${C.bdr}` }}>
        {[['calendar', '📅 Calendar'], ['inbox', '💬 Inbox', esc.length + notes.length], ['status', '📸 Status'], ['products', '🛍 Product cards'], ['rules', '🧩 Reply rules'], ['settings', '⚙ Settings']].map(([k, name, n]) =>
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} style={{ border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: tab === k ? 800 : 600, padding: mobile ? '8px 4px' : '8px 12px', borderRadius: 8, ...(mobile ? { fontSize: 12, border: `1px solid ${tab === k ? C.blue : C.bdr}` } : {}),
            background: tab === k ? C.blue : 'transparent', color: tab === k ? '#fff' : C.txt, flexShrink: 0 }}>
            {name}{n ? <span style={{ marginLeft: 6, background: tab === k ? '#fff' : C.red, color: tab === k ? C.red : '#fff', borderRadius: 9, padding: '1px 6px', fontSize: 11 }}>{n}</span> : null}
            {(k === 'rules' || k === 'settings') && settingsDirty ? <span title="Unsaved changes" style={{ color: tab === k ? '#fff' : C.amber, marginLeft: 4 }}>●</span> : null}
          </button>)}
      </div>

      <div style={{ display: tab === 'calendar' ? 'block' : 'none' }}><AgentQueue shadow={shadow} /></div>

      <div style={{ display: tab === 'inbox' ? 'block' : 'none' }}>
      {!esc.length && !notes.length && <div style={{ ...card, color: C.sub, fontSize: 13 }}>✓ No customer is waiting for you.</div>}
      {esc.length > 0 && <div style={{ ...card, borderColor: C.red + '66' }}>
        <div style={{ fontWeight: 800, marginBottom: 10 }}>Needs you <Badge v={esc.length} color="red" /></div>
        {esc.map(e => <div key={e.id} style={{ padding: '10px 0', borderTop: `1px solid ${C.bdr}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <PartyLink id={e.party_id} name={e.name} phone={e.phone}>{e.name || e.phone}</PartyLink><span style={{ fontSize: 11, color: C.sub }}>{fmtD(localYmd(new Date(e.at)))} · {timeOf(e.at)}</span>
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
            <PartyLink id={n.party_id} name={n.name} /> <span style={{ color: C.sub, fontSize: 12 }}>will pay on</span> <b>{fmtD(n.follow_up_date)}</b>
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
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}><span style={{ fontWeight: 800 }}>Activity — {fmtD(day)}</span>
            <input type="date" aria-label="Activity day" value={day} max={localYmd()} onChange={e => e.target.value && setDay(e.target.value)} style={{ padding: '4px 8px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 12 }} /></div>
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
                {e.kind === 'owner' ? <b style={{ fontSize: 13 }}>To you</b> : <PartyLink id={e.party_id} name={e.name} phone={e.phone} style={{ fontSize: 13 }}>{e.name || e.phone}</PartyLink>}
                {e.kind && e.kind !== 'owner' && <Badge v={KIND[e.kind] || e.kind} color={e.kind === 'payment' ? 'amber' : e.kind === 'sales' ? 'purple' : 'gray'} />}
                <StatusBadge e={e} />
              </div>
              <div onClick={() => setOpen(o => ({ ...o, [e.id]: !o[e.id] }))} style={{ marginTop: 6, marginLeft: mobile ? 0 : 52, fontSize: 13, whiteSpace: 'pre-wrap', color: C.txt, cursor: 'pointer',
                  ...(open[e.id] ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }) }}>{e.text}</div>
            </div>
          : <div key={e.id} style={{ padding: '7px 0', borderTop: `1px solid ${C.bdr}`, fontSize: 12, color: e.type === 'auto-paused' || e.type === 'send-failed' || (e.type === 'status' && e.status === 'failed') ? C.red : C.sub }}>
              {timeOf(e.at)} · {e.type === 'plan' ? `📋 List · ${e.name || 'ready'}` : e.type === 'status' ? `📸 Status post ${e.status === 'posted' ? 'posted' : e.status === 'would-post' ? 'would be posted (shadow mode)' : 'failed'}${e.data && e.data.viewers ? ` to ${e.data.viewers} people` : ''}${e.text ? ': ' + String(e.text).slice(0, 60) : ''}` : e.type === 'send-failed' ? 'A message failed to send' : e.type === 'draft-rejected' ? `A draft for ${e.name || 'a customer'} was blocked by a safety rule` : e.type === 'auto-paused' ? 'Agent paused itself after repeated failures' : e.type === 'mode-change' ? 'Mode changed' : 'Control'}{e.note ? ` — ${e.note}` : ''}
            </div>)}
      </div>
      </div>
      <div style={{ display: tab === 'products' ? 'block' : 'none' }}><ProductCards inTab toast={toast} slowDays={sanitizeSettings(control?.settings || {}).limits.slowDays} noRates={noRateCats(sanitizeSettings(control?.settings || {}).sales.categories)} /></div>
      <div style={{ display: tab === 'status' ? 'block' : 'none' }}><AgentPosts inTab shadow={shadow} /></div>

      <div style={{ ...card, display: tab === 'rules' || tab === 'settings' ? 'block' : 'none' }}>
        <SettingsPanel section={tab === 'rules' ? 'rules' : 'settings'} onDirty={setSettingsDirty} control={control} toast={toast} onSaved={p => setControl(c => ({ ...(c || {}), ...p }))} />
      </div>
    </>}
  </div>;
}
