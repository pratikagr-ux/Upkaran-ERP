// Status posts: write a caption, add a product photo, choose who may see it, approve it. The agent on the Mac posts the
// approved ones to WhatsApp Status (within business hours, with a daily cap). Nothing is ever posted without your approval.
import { useState, useEffect, useRef, useCallback } from 'react';
import { C, fmtD } from './constants.js';
import { DB } from './db.js';
import { supabase } from './supabaseClient.js';
import { state } from './store.js';
import { Btn, Badge, useToast, useIsMobile } from './App.jsx';
import { audienceParties, DEFAULT_AUDIENCE, ROLE_LABELS } from './agentRules.mjs';

const inp = { padding: '7px 10px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13, boxSizing: 'border-box' };
const card = { background: C.surf, border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 16, marginBottom: 14 };
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 0], DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const empty = () => ({ id: null, caption: '', image_url: '', item_id: '', audience: { ...DEFAULT_AUDIENCE, roles: [...DEFAULT_AUDIENCE.roles] }, when: 'asap', at: '', withRate: false, days: [...ALL_DAYS], time: '' });
const istYmd = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const daysLabel = d => !d || d.length === 7 ? 'every day' : ALL_DAYS.filter(x => d.includes(x)).map(x => DAY_SHORT[x]).join(', ');
const STATUS = {
  draft: ['Draft', 'gray'], approved: ['Waiting to post', 'amber'], posting: ['Posting…', 'blue'], posted: ['Posted', 'green'],
  'would-post': ['Shadow: would post', 'amber'], failed: ['Failed', 'red'], cancelled: ['Cancelled', 'gray'],
};
const itemName = it => it.customer || it.internal || '';

// Shrink big phone photos before uploading (WhatsApp compresses anyway, and it keeps uploads quick).
export async function shrinkImage(file, maxPx = 1080, q = 0.8) {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, maxPx / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
    return blob ? new File([blob], 'status.jpg', { type: 'image/jpeg' }) : file;
  } catch { return file; }
}

export default function AgentPosts({ shadow }) {
  const mobile = useIsMobile();
  const { toast, TC } = useToast();
  const [open, setOpen] = useState(false);
  const [posts, setPosts] = useState([]);
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState(false);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const { data, error } = await supabase.from('agent_posts').select('*').order('created_at', { ascending: false }).limit(60);
    if (error) { const m = /42P01|PGRST205|does not exist|schema cache/i.test((error.code || '') + ' ' + error.message); setMissing(m); setErr(m ? '' : error.message); return; }
    setMissing(false); setErr(''); setPosts(data || []);
  }, []);
  useEffect(() => { if (open) load(); }, [open, load]);
  const live = posts.some(p => p.status === 'approved' || p.status === 'posting');
  useEffect(() => {
    if (!open || !live) return;
    const t = setInterval(() => { if (document.visibilityState !== 'hidden') load(); }, 30000);
    return () => clearInterval(t);
  }, [open, live, load]);

  const viewers = audienceParties(state.parties, f.audience, []).length;
  const items = (state.items || []).filter(i => i.active !== false && itemName(i)).sort((a, b) => itemName(a).localeCompare(itemName(b)));

  const pickItem = id => {
    const it = items.find(x => x.id === id); setF(x => ({ ...x, item_id: id }));
    if (!it) return;
    const photo = (it.photos || [])[0];
    setF(x => ({ ...x, image_url: photo || x.image_url, caption: x.caption.trim() ? x.caption : `*${itemName(it)}*${x.withRate && it.sale ? `\nRate: ₹${it.sale}` : ''}` }));
  };
  const toggleRate = on => setF(x => {
    const it = items.find(i => i.id === x.item_id);
    let caption = x.caption;
    if (it && it.sale) { const line = `\nRate: ₹${it.sale}`; caption = on ? (caption.includes(line) ? caption : caption + line) : caption.replace(line, ''); }
    return { ...x, withRate: on, caption };
  });
  const toggleRole = r => setF(x => { const roles = x.audience.roles.includes(r) ? x.audience.roles.filter(y => y !== r) : [...x.audience.roles, r]; return { ...x, audience: { ...x.audience, roles } }; });

  const onFile = async file => {
    if (!file) return;
    setUploading(true);
    try { const url = await DB.uploadPhoto(await shrinkImage(file), 'status'); setF(x => ({ ...x, image_url: url })); }
    catch (e) { toast(e.message || 'Could not upload the photo', 'error'); }
    setUploading(false); if (fileRef.current) fileRef.current.value = '';
  };

  const save = async approve => {
    if (!f.image_url) { toast('Add a photo first', 'error'); return; }
    if (approve && f.when === 'at' && (!f.at || isNaN(Date.parse(f.at)))) { toast('Choose the date and time', 'error'); return; }
    if (f.when === 'daily' && !f.days.length) { toast('Pick at least one day', 'error'); return; }
    if (approve && !window.confirm(`${f.when === 'daily' ? `Add to the daily set: posted ${daysLabel(f.days)}${f.time ? ' from ' + f.time : ''}, to` : 'Post this to'} about ${viewers} people${f.audience.mode === 'all' ? ' (plus other contacts WhatsApp has told the agent about)' : ''}${shadow ? '?\n\nThe agent is in shadow mode, so it will only record "would post".' : '?'}`)) return;
    const s = await DB.getSession(); if (!s) { toast('Sign in again first', 'error'); return; }
    setBusy(true);
    const row = { caption: f.caption.trim(), image_url: f.image_url, item_id: f.item_id || null, audience: f.audience,
      schedule_at: approve && f.when === 'at' ? new Date(f.at).toISOString() : null, status: approve ? 'approved' : 'draft',
      ...(f.when === 'daily' ? { repeat: { days: f.days, time: f.time || null }, active: true } : f.wasDaily ? { repeat: null } : {}) };   // new columns only when used (works before the SQL is re-run)
    const { error } = f.id ? await supabase.from('agent_posts').update(row).eq('id', f.id) : await supabase.from('agent_posts').insert({ user_id: s.user.id, ...row });
    setBusy(false);
    if (error) { toast(error.message, 'error'); return; }
    toast(approve ? (f.when === 'daily' ? 'Added to the daily set' : 'Approved — the agent will post it when it next can') : 'Draft saved'); setF(empty()); load();
  };
  const patch = async (p, values, msg, onlyIf) => {
    let q = supabase.from('agent_posts').update(values).eq('id', p.id); if (onlyIf) q = q.eq('status', onlyIf);
    const { error } = await q; if (error) toast(error.message, 'error'); else { toast(msg); load(); }
  };
  const approveDrafts = async list => {
    const people = Math.max(0, ...list.map(p => audienceParties(state.parties, p.audience || DEFAULT_AUDIENCE, []).length));
    if (!window.confirm(`Add these ${list.length} posts to the daily set? They repeat on their days, one at a time, up to the daily limit in Settings — the ones posted least recently go first. Each reaches about ${people} people.${shadow ? '\n\nThe agent is in shadow mode, so it will only record "would post".' : ''}`)) return;
    const { error } = await supabase.from('agent_posts').update({ status: 'approved', active: true }).in('id', list.map(p => p.id)).eq('status', 'draft');
    if (error) toast(error.message, 'error'); else { toast(`${list.length} posts added to the daily set`); load(); }
  };
  const remove = async p => { if (!window.confirm('Delete this post from the list?')) return; const { error } = await supabase.from('agent_posts').delete().eq('id', p.id); if (error) toast(error.message, 'error'); else load(); };
  const edit = p => { setF({ id: p.id, caption: p.caption || '', image_url: p.image_url || '', item_id: p.item_id || '', audience: p.audience || { ...DEFAULT_AUDIENCE }, when: p.repeat ? 'daily' : p.schedule_at ? 'at' : 'asap', wasDaily: !!p.repeat, days: p.repeat?.days || [...ALL_DAYS], time: p.repeat?.time || '', at: p.schedule_at ? new Date(p.schedule_at).toISOString().slice(0, 16) : '', withRate: false }); window.scrollTo?.(0, 0); };
  const again = p => { setF({ ...edit0(p), id: null }); toast('Copied into the form — edit it and approve'); };
  const edit0 = p => ({ id: null, caption: p.caption || '', image_url: p.image_url || '', item_id: p.item_id || '', audience: p.audience || { ...DEFAULT_AUDIENCE }, when: 'asap', at: '', withRate: false, days: [...ALL_DAYS], time: '' });
  const daily = posts.filter(p => p.repeat && ['approved', 'draft'].includes(p.status)), oneTime = posts.filter(p => !daily.includes(p)).slice(0, 15), todayIst = istYmd();

  const audLabel = a => (a && a.mode === 'all' ? 'Everyone I can reach' : 'Only people in my ERP') + ' · ' + ((a && a.roles) || DEFAULT_AUDIENCE.roles).map(r => ({ customer: 'customers', both: 'both-role', supplier: 'suppliers', transporter: 'transporters' }[r])).join(', ');

  return <div style={card}>
    <TC />
    <button onClick={() => setOpen(o => !o)} style={{ all: 'unset', boxSizing: 'border-box', width: '100%', fontWeight: 800, cursor: 'pointer', display: 'flex', justifyContent: 'space-between', fontFamily: 'inherit', fontSize: 14, color: C.txt }}>
      <span>📸 Status posts <span style={{ fontWeight: 500, color: C.sub, fontSize: 12 }}>— product photo + caption on WhatsApp Status</span></span><span style={{ color: C.sub }}>{open ? '▲' : '▼'}</span>
    </button>
    {open && <div style={{ marginTop: 12 }}>
      {missing && <div style={{ padding: 12, background: C.amberSoft, border: `1px solid ${C.amber}`, borderRadius: 8, fontSize: 13 }}>
        <b>One-time setup needed.</b> Run the updated <code>supabase/agent_tables.sql</code> in the Supabase SQL Editor (it adds the Status posts table), then press Refresh below.
        <div style={{ marginTop: 8 }}><Btn size="sm" variant="secondary" onClick={load}>Refresh</Btn></div></div>}
      {err && <div style={{ color: C.red, fontSize: 12, marginBottom: 8 }}>{err}</div>}
      {!missing && <>
        <div style={{ fontSize: 12, color: C.sub, marginBottom: 10 }}>
          Nothing is posted until you approve it. Posts in the <b>daily set</b> go out every day (on the days you pick) once approved; one-time posts go out once. The agent posts one at a time, with a gap between posts and no more than its daily limit (Settings).
          {shadow && <b style={{ color: C.blue }}> The agent is in shadow mode: approved posts are only recorded as “Shadow: would post”, nothing reaches WhatsApp.</b>}
        </div>

        <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 12, marginBottom: 14 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>{f.id ? 'Edit draft' : 'New post'}</div>
          <div style={{ display: 'flex', gap: 14, flexWrap: mobile ? 'wrap' : 'nowrap' }}>
            <div style={{ width: mobile ? '100%' : 190, flexShrink: 0 }}>
              <div onClick={() => fileRef.current && fileRef.current.click()} style={{ width: '100%', aspectRatio: '1', border: `2px dashed ${C.bdr}`, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', overflow: 'hidden', background: C.bg, textAlign: 'center', fontSize: 12, color: C.sub }}>
                {f.image_url ? <img src={f.image_url} alt="Post photo" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : (uploading ? 'Uploading…' : '＋ Add product photo')}
              </div>
              <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={e => onFile(e.target.files[0])} />
              {f.image_url && <div style={{ marginTop: 6 }}><Btn size="sm" variant="ghost" onClick={() => setF(x => ({ ...x, image_url: '' }))}>Remove photo</Btn></div>}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <label style={{ fontSize: 12, color: C.sub }}>Product (optional — fills the caption)</label>
              <select value={f.item_id} onChange={e => pickItem(e.target.value)} style={{ ...inp, width: '100%', marginBottom: 8 }}>
                <option value="">— none —</option>{items.map(i => <option key={i.id} value={i.id}>{itemName(i)}</option>)}
              </select>
              <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
                <input type="checkbox" checked={f.withRate} onChange={e => toggleRate(e.target.checked)} /> Show the rate in the caption <span style={{ color: C.amber }}>(everyone who sees the Status will see it)</span>
              </label>
              <label style={{ fontSize: 12, color: C.sub }}>Caption</label>
              <textarea rows={4} maxLength={700} value={f.caption} onChange={e => setF(x => ({ ...x, caption: e.target.value }))} placeholder="Naya stock aaya! Order ke liye message karein 🙏" style={{ ...inp, width: '100%', resize: 'vertical' }} />
              <div style={{ fontSize: 11, color: C.sub, textAlign: 'right' }}>{f.caption.length}/700</div>
            </div>
          </div>

          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, color: C.sub, marginBottom: 4 }}>Who can see it</div>
            <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, marginBottom: 4 }}>
              <input type="radio" name="aud" checked={f.audience.mode === 'erp'} onChange={() => setF(x => ({ ...x, audience: { ...x.audience, mode: 'erp' } }))} /> Only people in my ERP <span style={{ color: C.sub, fontSize: 12 }}>(your Parties with a mobile number)</span>
            </label>
            <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, marginBottom: 6 }}>
              <input type="radio" name="aud" checked={f.audience.mode === 'all'} onChange={() => setF(x => ({ ...x, audience: { ...x.audience, mode: 'all' } }))} /> Everyone I can reach <span style={{ color: C.amber, fontSize: 12 }}>(experimental — also adds other contacts WhatsApp has told the agent about)</span>
            </label>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginLeft: 4, fontSize: 12 }}>
              {Object.entries(ROLE_LABELS).map(([r, label]) => <label key={r} style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={f.audience.roles.includes(r)} onChange={() => toggleRole(r)} />{label}</label>)}
            </div>
            <div style={{ fontSize: 12, marginTop: 6 }}>Visible to about <b>{viewers}</b> {viewers === 1 ? 'person' : 'people'} from your ERP{f.audience.mode === 'all' ? ' (plus extra contacts, if any)' : ''}. People who asked the agent to stop are left out.</div>
          </div>

          <div style={{ marginTop: 10, display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}><input type="radio" name="when" checked={f.when === 'asap'} onChange={() => setF(x => ({ ...x, when: 'asap' }))} /> As soon as the agent can</label>
            <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}><input type="radio" name="when" checked={f.when === 'at'} onChange={() => setF(x => ({ ...x, when: 'at' }))} /> At
              <input type="datetime-local" value={f.at} disabled={f.when !== 'at'} onChange={e => setF(x => ({ ...x, at: e.target.value }))} style={{ ...inp, padding: '4px 8px' }} /></label>
            <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}><input type="radio" name="when" checked={f.when === 'daily'} onChange={() => setF(x => ({ ...x, when: 'daily' }))} /> Daily set — repeat it</label>
          </div>
          {f.when === 'daily' && <div style={{ marginTop: 8, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
            {ALL_DAYS.map(d => <button key={d} type="button" onClick={() => setF(x => ({ ...x, days: x.days.includes(d) ? x.days.filter(y => y !== d) : [...x.days, d] }))}
              style={{ padding: '4px 9px', borderRadius: 14, border: `1.5px solid ${f.days.includes(d) ? C.blue : C.bdr}`, background: f.days.includes(d) ? C.blue + '15' : 'transparent', color: f.days.includes(d) ? C.blue : C.sub, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600 }}>{DAY_SHORT[d]}</button>)}
            <span style={{ marginLeft: 8 }}>from</span><input type="time" value={f.time} onChange={e => setF(x => ({ ...x, time: e.target.value }))} style={{ ...inp, padding: '4px 8px' }} />
            <span style={{ color: C.sub }}>(empty = as early as possible)</span>
          </div>}
          <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Btn variant="secondary" onClick={() => save(false)} disabled={busy || uploading}>Save as draft</Btn>
            <Btn onClick={() => save(true)} disabled={busy || uploading}>{f.when === 'daily' ? '✓ Add to daily set' : '✓ Approve & post'}</Btn>
            {f.id && <Btn variant="ghost" onClick={() => setF(empty())}>Cancel edit</Btn>}
          </div>
        </div>

        {daily.length > 0 && <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 700, marginBottom: 6, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>Daily set <span style={{ fontWeight: 500, fontSize: 12, color: C.sub }}>— {daily.filter(p => p.status === 'approved' && p.active !== false).length} active</span>
            {daily.some(p => p.status === 'draft') && <Btn size="sm" onClick={() => approveDrafts(daily.filter(p => p.status === 'draft'))}>✓ Approve all {daily.filter(p => p.status === 'draft').length} drafts</Btn>}</div>
          {daily.map(p => <div key={p.id} style={{ display: 'flex', gap: 10, padding: '8px 0', borderTop: `1px solid ${C.bdr}`, opacity: p.active === false ? 0.6 : 1 }}>
            {p.image_url ? <img src={p.image_url} alt="" loading="lazy" style={{ width: 48, height: 48, objectFit: 'cover', borderRadius: 8, flexShrink: 0 }} /> : <div style={{ width: 48, height: 48, background: C.bg, borderRadius: 8, flexShrink: 0 }} />}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 11, color: C.sub }}>
                {p.status === 'draft' ? <Badge v="Draft" color="gray" /> : p.active === false ? <Badge v="Paused" color="gray" /> : p.last_day === todayIst ? <Badge v="Posted today" color="green" /> : <Badge v="Waiting for today" color="amber" />}
                <span>{daysLabel(p.repeat.days)}{p.repeat.time ? ' · from ' + p.repeat.time : ''} · {audLabel(p.audience)}{p.times ? ` · posted ${p.times}×` : ''}</span>
              </div>
              <div style={{ fontSize: 13, margin: '3px 0', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{p.caption || <i style={{ color: C.sub }}>(no caption)</i>}</div>
              {p.error && <div style={{ fontSize: 12, color: C.red }}>{p.error}</div>}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <Btn size="sm" variant="secondary" onClick={() => edit(p)}>Edit</Btn>
                {p.status === 'draft' && <Btn size="sm" onClick={() => patch(p, { status: 'approved', active: true }, 'Added to the daily set', 'draft')}>Approve</Btn>}
                {p.status === 'approved' && (p.active === false ? <Btn size="sm" variant="success" onClick={() => patch(p, { active: true }, 'Resumed')}>Resume</Btn> : <Btn size="sm" variant="amber" onClick={() => patch(p, { active: false }, 'Paused')}>Pause</Btn>)}
                <Btn size="sm" variant="ghost" onClick={() => { if (window.confirm('Remove this post from the daily set?')) patch(p, { status: 'cancelled' }, 'Removed from the daily set'); }}>Remove</Btn>
              </div>
            </div>
          </div>)}
        </div>}
        <div style={{ fontWeight: 700, marginBottom: 6 }}>One-time posts</div>
        {!oneTime.length && <div style={{ fontSize: 13, color: C.sub }}>No posts yet.</div>}
        {oneTime.map((p, idx) => { const [label, color] = STATUS[p.status] || [p.status, 'gray']; return <div key={p.id} style={{ display: 'flex', gap: 10, padding: '10px 0', borderTop: `1px solid ${C.bdr}` }}>
          {p.image_url && idx < 8 ? <img src={p.image_url} alt="" loading="lazy" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 8, flexShrink: 0 }} /> : <div style={{ width: 56, height: 56, background: C.bg, borderRadius: 8, flexShrink: 0 }} />}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Badge v={label} color={color} />
              <span style={{ fontSize: 11, color: C.sub }}>{audLabel(p.audience)}{p.viewers != null ? ` · ${p.viewers} people` : ''}</span>
              {p.schedule_at && p.status === 'approved' && <span style={{ fontSize: 11, color: C.sub }}>at {new Date(p.schedule_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>}
              {p.posted_at && <span style={{ fontSize: 11, color: C.sub }}>{fmtD(new Date(p.posted_at).toISOString().slice(0, 10))}</span>}
            </div>
            <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', margin: '4px 0', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{p.caption || <i style={{ color: C.sub }}>(no caption)</i>}</div>
            {p.error && <div style={{ fontSize: 12, color: C.red }}>{p.error}</div>}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {p.status === 'draft' && <><Btn size="sm" variant="secondary" onClick={() => edit(p)}>Edit</Btn><Btn size="sm" onClick={async () => { if (window.confirm(`Approve and post to about ${audienceParties(state.parties, p.audience || DEFAULT_AUDIENCE, []).length} people?`)) patch(p, { status: 'approved' }, 'Approved', 'draft'); }}>Approve &amp; post</Btn></>}
              {p.status === 'approved' && <Btn size="sm" variant="danger" onClick={() => patch(p, { status: 'cancelled' }, 'Cancelled', 'approved')}>Cancel</Btn>}
              {['posted', 'would-post', 'failed', 'cancelled'].includes(p.status) && <Btn size="sm" variant="secondary" onClick={() => again(p)}>Post again</Btn>}
              {['draft', 'posted', 'would-post', 'failed', 'cancelled'].includes(p.status) && <Btn size="sm" variant="ghost" onClick={() => remove(p)}>Delete</Btn>}
            </div>
          </div>
        </div>; })}
      </>}
    </div>}
  </div>;
}
