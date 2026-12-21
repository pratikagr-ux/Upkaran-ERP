// Sales follow-ups in the app:
//  • Product cards   photo + your approved description + "show rate" for each item; only "ready" cards are sent on WhatsApp.
//                    Slow stock and new arrivals are marked; a new arrival can be announced to customers who buy that category.
//  • Sales messages  (inside Settings) the wording of every sales message, the words customers use for each category,
//                    seasons, and extra lighter customers.
//  • Results         which sales messages led to a sale within 14 days.
//  • New numbers     people not in your parties who wrote in.
//  • Teach the agent replies it did not understand → add the word to a category in one tap.
import { useState, useMemo, useEffect } from 'react';
import { C } from './constants.js';
import { DB } from './db.js';
import { supabase } from './supabaseClient.js';
import { state, save } from './store.js';
import { Btn, Badge, useIsMobile } from './App.jsx';
import { shrinkImage } from './AgentPosts.jsx';
import { DEFAULT_AUDIENCE, sanitizeSettings, stripRates } from './agentRules.mjs';
import { DEFAULT_SALES_TEMPLATES, SALES_TEMPLATE_LABELS, fillT, displayName, cardUnits, variantLabel, variantLines } from './salesKit.mjs';

const card = { background: C.surf, border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 16, marginBottom: 14 };
const inp = { padding: '7px 9px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13, boxSizing: 'border-box' };
const inr = v => '₹' + Math.round(v || 0).toLocaleString('en-IN');
const ymdIn = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const daysSince = ymd => ymd ? Math.floor((Date.now() - Date.parse(ymd + 'T00:00:00')) / 86400000) : null;
export const draftDesc = it => [it.subHead, it.peti ? `1 peti = ${it.peti} pc` : ''].filter(Boolean).join('\n');

// last sale date per item (for "slow stock": plenty in stock, nothing sold or bought in `slowDays`)
function lastSoldMap() {
  const m = {};
  for (const s of state.sales || []) { if (s.type === 'return') continue; for (const l of s.items || []) if (l.itemId && (!m[l.itemId] || s.date > m[l.itemId])) m[l.itemId] = s.date; }
  return m;
}
const slowOne = (it, last, slowDays) => (it.stock || 0) >= Math.max(5, it.peti || 0) && !(last[it.id] && daysSince(last[it.id]) < slowDays) && !(it.lastPurchDate && daysSince(it.lastPurchDate) < slowDays);
export const isSlow = (it, last, slowDays = 60) => it.group ? it.members.some(m => slowOne(m, last, slowDays)) : slowOne(it, last, slowDays);
export const isReady = it => !!(it.waOn && (it.photos || []).length && (it.group ? it.variants.length > 0 : (it.stock || 0) > 0));
const captionOf = (it, f) => fillT(DEFAULT_SALES_TEMPLATES.card, { itemName: f && f.waGroup ? f.waGroup : displayName(it), desc: f ? f.waDesc : it.waDesc || '',
  rateLine: it.group ? '\n' + variantLines((f ? f.waRate : it.waRate !== false) ? it.variants.map(v => ({ name: variantLabel(v, it.name), rate: +v.sale || null })).filter(x => x.rate) : null, it)
    : (f ? f.waRate : it.waRate !== false) && it.sale ? `\nRate: ${inr(it.sale)}` : '' }).trim();

// ── Product cards ─────────────────────────────────────────────────────────────────────────────────────────────
export function ProductCards({ toast, slowDays = 60, noRates = new Set(), inTab = false }) {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(inTab), [cat, setCat] = useState(''), [edit, setEdit] = useState(null), [f, setF] = useState(null), [busy, setBusy] = useState(false), [q, setQ] = useState('');
  const [, bump] = useState(0);
  const [wa, setWa] = useState(null);                            // the WhatsApp catalogue as the agent last synced it
  useEffect(() => { if (!open || !supabase) return; let live = true;
    supabase.from('agent_plan').select('wa:plan->catalogue->wa').maybeSingle().then(({ data }) => { if (live && data && data.wa) setWa(data.wa); }).catch(() => {});
    return () => { live = false; }; }, [open]);
  const items = (state.items || []).filter(it => it.active !== false), units = cardUnits(items);
  const groupNames = [...new Set(items.map(it => String(it.waGroup || '').trim()).filter(Boolean))];
  const last = useMemo(lastSoldMap, [state.sales.length]);     // eslint-disable-line react-hooks/exhaustive-deps
  const cats = [...new Set(items.map(it => it.cat || 'Other'))];
  const shownCat = cat || cats[0] || '';
  const hit = it => !q || [displayName(it), ...(it.members || []).map(displayName)].some(n => n.toLowerCase().includes(q.toLowerCase()));
  const list = units.filter(it => (it.cat || 'Other') === shownCat && hit(it))
    .sort((a, b) => ((b.stock || 0) > 0) - ((a.stock || 0) > 0) || displayName(a).localeCompare(displayName(b)));
  const ready = units.filter(isReady).length;
  // editing a group edits its main item (the one whose photo is used); the group name is kept on every variant
  const leadOf = it => it.group ? it.lead : it;
  const start = it => { const L = leadOf(it); setEdit(it.id); setF({ photos: [...(L.photos || [])], waDesc: L.waDesc ?? draftDesc(L), waRate: L.waRate !== false, waOn: !!L.waOn, waAlias: L.waAlias || '', waNewUntil: L.waNewUntil || '', waGroup: String(L.waGroup || '').trim() }); };
  const store = (ids, patch) => { const set = new Set([].concat(ids)); state.items = state.items.map(x => set.has(x.id) ? { ...x, ...patch } : x); save.items(); bump(n => n + 1); };
  const saveCard = it => {
    if (f.waOn && !f.photos.length) { toast('Add a photo first — a card without a photo is not sent', 'error'); return; }
    const L = leadOf(it), g = f.waGroup.trim();
    store(L.id, { photos: f.photos, waDesc: f.waDesc.trim(), waRate: f.waRate, waOn: f.waOn, waAlias: f.waAlias.trim(), waNewUntil: f.waNewUntil || undefined, waGroup: g || undefined });
    if (it.group && g !== it.name) store(it.memberIds.filter(id => id !== L.id), { waGroup: g || undefined });   // renamed / ungrouped: all variants follow
    toast(f.waOn ? 'Saved — ready for WhatsApp' : 'Saved (not sent on WhatsApp until you tick "Ready")'); setEdit(null);
  };
  const addPhoto = async e => {
    const file = e.target.files && e.target.files[0]; e.target.value = ''; if (!file) return;
    setBusy(true);
    try { const url = await DB.uploadPhoto(await shrinkImage(file), edit); setF(x => ({ ...x, photos: [...x.photos, url] })); }
    catch (err) { toast(err.message || 'Could not upload the photo', 'error'); }
    setBusy(false);
  };
  const postStatus = async it => {
    const s = await DB.getSession(); if (!s) { toast('Sign in again first', 'error'); return; }
    const caption = stripRates(fillT(DEFAULT_SALES_TEMPLATES.card, { itemName: displayName(it), desc: it.waDesc || '', rateLine: it.group ? '\n' + variantLines(null, it) : '' }).trim());   // daily-set posts go without rates
    const { error } = await supabase.from('agent_posts').insert({ user_id: s.user.id, caption, image_url: it.photos[0], item_id: leadOf(it).id, audience: { ...DEFAULT_AUDIENCE, roles: [...DEFAULT_AUDIENCE.roles], set: 'main' }, repeat: { days: [1, 2, 3, 4, 5, 6, 0], time: '09:00' }, active: true, status: 'draft' });
    toast(error ? error.message : 'Drafted in the daily set — approve it under Status posts', error ? 'error' : undefined);
  };

  return <div style={card}>
    {inTab ? <div style={{ fontWeight: 800, fontSize: 14 }}>Product cards <Badge v={`${ready} ready`} color={ready ? 'green' : 'gray'} /></div>
    : <button onClick={() => setOpen(v => !v)} style={{ all: 'unset', boxSizing: 'border-box', width: '100%', fontWeight: 800, cursor: 'pointer', display: 'flex', justifyContent: 'space-between', fontFamily: 'inherit', fontSize: 14, color: C.txt }}>
      <span>🛍 Product cards <Badge v={`${ready} ready`} color={ready ? 'green' : 'gray'} /></span><span style={{ color: C.sub }}>{open ? '▲' : '▼'}</span>
    </button>}
    {open && <div style={{ marginTop: 10 }}>
      <div style={{ fontSize: 12, color: C.sub, marginBottom: 10 }}>What the agent sends when a customer asks for a category or a product, and in recommendations. Only cards marked <b>Ready</b>, with a photo and in stock, are sent. Rates: a customer sees the rate they last paid for that item (or your sale rate); new numbers never see rates.</div>
      {wa && <div style={{ fontSize: 12, background: C.bg, borderRadius: 8, padding: '8px 10px', marginBottom: 10, lineHeight: 1.5 }}>
        <b>🛍 WhatsApp catalogue</b>{' '}
        {!wa.on ? <span style={{ color: C.sub }}>switched off (Settings → Polls, albums, labels, catalogue)</span>
          : <>{wa.count} product{wa.count === 1 ? '' : 's'}{wa.pending ? ` · ${wa.pending} still to add or update` : ' · up to date'}{wa.at ? ` · checked ${new Date(wa.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}
            {wa.link && <> · <a href={wa.link} target="_blank" rel="noreferrer">{wa.link.replace('https://', '')}</a> <button onClick={() => { try { navigator.clipboard.writeText(wa.link); toast('Catalogue link copied'); } catch { } }} style={{ border: `1px solid ${C.bdr}`, background: '#fff', borderRadius: 6, fontSize: 11, cursor: 'pointer', padding: '1px 6px' }}>Copy</button></>}
            {wa.err && <div style={{ color: C.red }}>Last try failed: {wa.err} (tries again in a few minutes)</div>}
            {wa.notApproved && wa.notApproved.length > 0 && <div style={{ color: C.red }}>Not approved by WhatsApp: {wa.notApproved.map(id => displayName(units.find(u => u.id === id) || { name: id })).join(', ')}</div>}
            <div style={{ color: C.sub, fontSize: 11 }}>Every Ready card is in your WhatsApp Business catalogue (photo, name, description and models; <b>no rates</b>). Sold-out or switched-off cards are taken out. A product deleted on your phone is added back — switch its card off here instead. Wording: Settings → Sales message wording → "WhatsApp catalogue".</div></>}
      </div>}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        {cats.map(c => { const n = units.filter(it => (it.cat || 'Other') === c), r = n.filter(isReady).length;
          return <button key={c} onClick={() => { setCat(c); setEdit(null); }} style={{ padding: '5px 10px', borderRadius: 14, border: `1px solid ${c === shownCat ? C.blue : C.bdr}`, background: c === shownCat ? C.blueSoft : '#fff', color: c === shownCat ? C.blue : C.txt, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>{c} <span style={{ color: C.sub }}>{r}/{n.length}</span></button>; })}
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search…" style={{ ...inp, width: 130 }} />
      </div>
      {list.map(it => { const slow = isSlow(it, last, slowDays), fresh = it.waNewUntil && it.waNewUntil >= ymdIn(0);
        return <div key={it.id} style={{ borderTop: `1px solid ${C.bdr}`, padding: '8px 0' }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <div style={{ width: 44, height: 44, borderRadius: 7, background: C.bg, overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: C.sub }}>
              {(it.photos || [])[0] ? <img src={it.photos[0]} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : 'no photo'}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 13 }}>{displayName(it)} {it.group && <Badge v={`${it.members.length} variants · ${it.variants.length} in stock`} color="blue" />} {isReady(it) ? <Badge v="Ready" color="green" /> : it.waOn ? <Badge v={(it.stock || 0) > 0 ? 'Needs a photo' : 'Out of stock'} color="amber" /> : null} {slow && <Badge v="Slow stock" color="amber" />} {fresh && <Badge v="New arrival" color="blue" />}</div>
              <div style={{ fontSize: 11, color: C.sub }}>{it.group ? `Stock ${it.stock || 0} · from ${inr(it.sale)}` : <>Stock {it.stock || 0} · Rate {inr(it.sale)}{last[it.id] ? ` · last sold ${daysSince(last[it.id])} days ago` : ' · not sold in the app yet'}</>}</div>
            </div>
            {edit !== it.id && <Btn size="sm" variant="secondary" onClick={() => start(it)}>{it.waOn ? 'Edit' : 'Make card'}</Btn>}
          </div>
          {edit === it.id && f && <div style={{ marginTop: 10, padding: 12, background: C.bg, borderRadius: 9 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              {f.photos.map((u, i) => <div key={u} style={{ position: 'relative' }}>
                <img src={u} alt={'photo ' + (i + 1)} style={{ width: 84, height: 84, objectFit: 'cover', borderRadius: 7, border: i === 0 ? `2px solid ${C.blue}` : `1px solid ${C.bdr}` }} />
                <button onClick={() => setF(x => ({ ...x, photos: x.photos.filter(p => p !== u) }))} title="Remove" style={{ position: 'absolute', top: 2, right: 2, border: 'none', borderRadius: 10, background: '#000a', color: '#fff', cursor: 'pointer', fontSize: 11 }}>✕</button>
              </div>)}
              <label style={{ width: 84, height: 84, border: `1.5px dashed ${C.bdr}`, borderRadius: 7, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: C.sub, cursor: 'pointer', textAlign: 'center' }}>
                <input type="file" accept="image/*" onChange={addPhoto} style={{ display: 'none' }} />{busy ? 'Uploading…' : '＋ Photo'}</label>
            </div>
            <div style={{ fontSize: 11, color: C.sub, marginBottom: 3 }}>Description sent under the name (the first photo is the one sent)</div>
            <textarea value={f.waDesc} rows={3} maxLength={400} onChange={e => setF(x => ({ ...x, waDesc: e.target.value }))} style={{ ...inp, width: '100%', resize: 'vertical' }} placeholder="e.g. Toughened glass top, 2 brass burners, 2 saal warranty" />
            <div style={{ fontSize: 11, color: C.sub, margin: '8px 0 3px' }}>Other names customers use for it (comma separated) — helps match "woh steel wala"</div>
            <input value={f.waAlias} maxLength={200} onChange={e => setF(x => ({ ...x, waAlias: e.target.value }))} style={{ ...inp, width: '100%' }} placeholder="e.g. 2 burner glass, butterfly glass" />
            <div style={{ fontSize: 11, color: C.sub, margin: '8px 0 3px' }}>Variant group — items with the same group name share ONE card: this photo and description, and every size / type in stock listed with its rate</div>
            <input value={f.waGroup} maxLength={60} list="wa-groups" onChange={e => setF(x => ({ ...x, waGroup: e.target.value }))} style={{ ...inp, width: '100%' }} placeholder="e.g. Sunrise Pressure Cooker (leave empty for a card of its own)" />
            <datalist id="wa-groups">{groupNames.map(g => <option key={g} value={g} />)}</datalist>
            {it.group && <div style={{ marginTop: 8, fontSize: 12 }}>
              <div style={{ color: C.sub, fontSize: 11, marginBottom: 3 }}>Variants in this group</div>
              {it.members.map(m => <div key={m.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '2px 0' }}>
                <span style={{ flex: 1 }}>{displayName(m)}</span><span style={{ color: (m.stock || 0) > 0 ? C.txt : C.sub }}>stock {m.stock || 0} · {inr(m.sale)}</span>
                {m.id !== it.lead.id && <button onClick={() => store(m.id, { waGroup: undefined })} title="Take out of the group (it gets a card of its own)" style={{ border: 'none', background: 'none', color: C.sub, cursor: 'pointer' }}>✕</button>}
              </div>)}
            </div>}
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: '10px 0', fontSize: 13 }}>
              {noRates.has(it.cat) ? <span style={{ color: C.sub }}>No rates for {it.cat} (Settings → Sales messages → Category words)</span> : <label><input type="checkbox" checked={f.waRate} onChange={e => setF(x => ({ ...x, waRate: e.target.checked }))} /> Show the rate</label>}
              <label><input type="checkbox" checked={f.waOn} onChange={e => setF(x => ({ ...x, waOn: e.target.checked }))} /> <b>Ready for WhatsApp</b></label>
            </div>
            <div style={{ padding: '8px 10px', background: '#fff', border: `1px solid ${C.bdr}`, borderRadius: 7, fontSize: 12, whiteSpace: 'pre-wrap', marginBottom: 10 }}>
              <div style={{ color: C.sub, fontSize: 11, marginBottom: 4 }}>Preview of the caption</div>
              {captionOf(it, noRates.has(it.cat) ? { ...f, waRate: false } : f)}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Btn size="sm" onClick={() => saveCard(it)}>Save card</Btn>
              <Btn size="sm" variant="ghost" onClick={() => setEdit(null)}>Cancel</Btn>
              {isReady(it) && !fresh && <Btn size="sm" variant="secondary" onClick={() => { if (window.confirm(`Announce ${displayName(it)} as a new arrival? For the next 14 days, customers who buy ${it.cat} get its photo (in place of their next check-in, after you approve the day).`)) { store(leadOf(it).id, { waNewUntil: ymdIn(14) }); setEdit(null); toast('Announced — it will appear in the calendar'); } }}>📣 Announce as new arrival</Btn>}
              {fresh && <Btn size="sm" variant="ghost" onClick={() => { store(it.group ? it.memberIds : it.id, { waNewUntil: undefined }); setEdit(null); }}>Stop new-arrival messages</Btn>}
              {isReady(it) && <Btn size="sm" variant="secondary" onClick={() => postStatus(it)}>📸 Draft a daily Status post</Btn>}
            </div>
          </div>}
        </div>; })}
      {!list.length && <div style={{ color: C.sub, fontSize: 13, padding: '10px 0' }}>No items here.</div>}
      {!mobile && <div style={{ fontSize: 11, color: C.sub, marginTop: 8 }}>Slow stock = {slowDays}+ days without a sale or purchase while at least a peti is in stock. Slow items and new arrivals are suggested first.</div>}
    </div>}
  </div>;
}

// ── Sales messages (inside Settings): templates, category words, seasons, lighter customers ──────────────────────
export function SalesSettings({ value, onChange }) {
  const [tab, setTab] = useState('templates');
  const v = value, set = patch => onChange({ ...v, ...patch });
  const setT = (k, t) => set({ templates: { ...v.templates, [k]: t } });
  const setCat = (i, patch) => set({ categories: v.categories.map((c, j) => j === i ? { ...c, ...patch } : c) });
  const setSeason = (i, patch) => set({ seasons: v.seasons.map((s, j) => j === i ? { ...s, ...patch } : s) });
  const customers = (state.parties || []).filter(p => p.type !== 'supplier' && p.type !== 'transporter');
  const [pick, setPick] = useState('');
  const tabBtn = (k, label) => <button key={k} onClick={() => setTab(k)} style={{ padding: '5px 11px', borderRadius: 14, border: `1px solid ${tab === k ? C.blue : C.bdr}`, background: tab === k ? C.blueSoft : '#fff', color: tab === k ? C.blue : C.txt, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>{label}</button>;
  return <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 9, padding: 12, marginBottom: 14 }}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>Sales messages</div>
    <div style={{ fontSize: 11, color: C.sub, marginBottom: 8 }}>The wording of every sales message. Words in {'{curly brackets}'} are filled in by the agent: {'{categories}'} the in-stock categories, {'{categoryWords}'} *gas stove*, *cooker*…, {'{seasonLine}'} the season's line, {'{days}'} days since their last order, {'{lastItem}'} what they last bought, {'{itemName}'} / {'{desc}'} / {'{rateLine}'} a product card.</div>
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>{[['templates', 'Wording'], ['categories', 'Category words'], ['seasons', 'Seasons'], ['lighter', 'Lighter customers']].map(([k, l]) => tabBtn(k, l))}</div>
    {tab === 'templates' && Object.keys(DEFAULT_SALES_TEMPLATES).map(k => <div key={k} style={{ marginBottom: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 700, marginBottom: 3 }}><span>{SALES_TEMPLATE_LABELS[k] || k}</span>
        {v.templates[k] !== DEFAULT_SALES_TEMPLATES[k] && <button onClick={() => setT(k, DEFAULT_SALES_TEMPLATES[k])} style={{ all: 'unset', cursor: 'pointer', color: C.blue, fontSize: 11 }}>Reset</button>}</div>
      <textarea aria-label={'Template ' + k} value={v.templates[k]} rows={Math.min(9, String(v.templates[k]).split('\n').length + 1)} maxLength={900} onChange={e => setT(k, e.target.value)} style={{ ...inp, width: '100%', resize: 'vertical' }} />
    </div>)}
    {tab === 'categories' && <div>
      <div style={{ fontSize: 11, color: C.sub, marginBottom: 6 }}>When a reply contains one of these words, the agent sends that category's product cards. The longest matching word wins ("lakdi chulha" beats "chulha"). <b>No rates</b>: that category's photos and messages never show a rate (for items whose rate keeps changing).</div>
      {v.categories.map((c, i) => <div key={c.cat + i} style={{ display: 'grid', gridTemplateColumns: '40px 130px 1fr auto', gap: 6, marginBottom: 6, alignItems: 'center' }}>
        <input value={c.emoji} maxLength={8} onChange={e => setCat(i, { emoji: e.target.value })} style={{ ...inp, textAlign: 'center' }} aria-label="emoji" />
        <b style={{ fontSize: 12 }}>{c.cat}</b>
        <input value={c.keywords.join(', ')} onChange={e => setCat(i, { keywords: e.target.value.split(',').map(x => x.trim().toLowerCase()).filter(Boolean) })} style={inp} aria-label={'words for ' + c.cat} />
        <label style={{ fontSize: 12, whiteSpace: 'nowrap' }} title="Rates keep changing: photos, recommendations and replies never show a rate"><input type="checkbox" checked={!!c.noRates} onChange={e => setCat(i, { noRates: e.target.checked })} aria-label={'no rates for ' + c.cat} /> No rates</label>
      </div>)}
    </div>}
    {tab === 'seasons' && <div>
      <div style={{ fontSize: 11, color: C.sub, marginBottom: 6 }}>Between these dates (every year, MM-DD) the season's categories are listed first and its line is added to sales messages. Change the Diwali dates each year.</div>
      {v.seasons.map((s, i) => <div key={i} style={{ border: `1px solid ${C.bdr}`, borderRadius: 7, padding: 8, marginBottom: 6 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
          <input value={s.name} onChange={e => setSeason(i, { name: e.target.value })} style={{ ...inp, width: 120 }} aria-label="season name" />
          <input value={s.from} onChange={e => setSeason(i, { from: e.target.value })} style={{ ...inp, width: 70 }} aria-label="from" />–<input value={s.to} onChange={e => setSeason(i, { to: e.target.value })} style={{ ...inp, width: 70 }} aria-label="to" />
          <input value={s.cats.join(', ')} onChange={e => setSeason(i, { cats: e.target.value.split(',').map(x => x.trim()).filter(Boolean) })} style={{ ...inp, flex: 1, minWidth: 160 }} aria-label="categories" />
          <button onClick={() => set({ seasons: v.seasons.filter((_, j) => j !== i) })} style={{ all: 'unset', cursor: 'pointer', color: C.red, fontSize: 12 }}>Remove</button>
        </div>
        <input value={s.line} onChange={e => setSeason(i, { line: e.target.value })} style={{ ...inp, width: '100%' }} aria-label="season line" />
      </div>)}
      <Btn size="sm" variant="secondary" onClick={() => set({ seasons: [...v.seasons, { name: 'New season', from: '01-01', to: '01-31', cats: [], line: '' }] })}>+ Add season</Btn>
    </div>}
    {tab === 'lighter' && <div>
      <div style={{ fontSize: 11, color: C.sub, marginBottom: 6 }}>Customers who mostly buy lighters are found automatically and get the lighter message every 15 days. Add others here.</div>
      {v.lighterIds.map(id => { const p = customers.find(x => x.id === id); return <div key={id} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', fontSize: 13 }}>{p ? p.name : id}<button onClick={() => set({ lighterIds: v.lighterIds.filter(x => x !== id) })} style={{ all: 'unset', cursor: 'pointer', color: C.red, fontSize: 12 }}>Remove</button></div>; })}
      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <select value={pick} onChange={e => setPick(e.target.value)} style={{ ...inp, flex: 1 }} aria-label="add lighter customer"><option value="">Choose a customer…</option>
          {customers.filter(p => !v.lighterIds.includes(p.id)).sort((a, b) => a.name.localeCompare(b.name)).map(p => <option key={p.id} value={p.id}>{p.name}{p.city ? ' · ' + p.city : ''}</option>)}</select>
        <Btn size="sm" onClick={() => { if (pick) { set({ lighterIds: [...v.lighterIds, pick] }); setPick(''); } }}>Add</Btn>
      </div>
    </div>}
  </div>;
}

// ── Results ───────────────────────────────────────────────────────────────────────────────────────────────────
export function SalesResults({ report }) {
  if (!report || !report.total || !report.total.sent) return null;
  const row = (r, label) => <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '5px 0', borderTop: `1px solid ${C.bdr}`, fontSize: 13 }}>
    <span>{label}</span><span><b>{r.ordered}</b> of {r.sent} ordered{r.value ? ` · ${inr(r.value)}` : ''}{r.waiting ? <span style={{ color: C.sub }}> · {r.waiting} still within 14 days</span> : null}</span></div>;
  return <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>📈 Sales follow-up results <span style={{ fontWeight: 500, fontSize: 12, color: C.sub }}>· last {report.days} days</span></div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>A message counts as "ordered" if that customer bought anything within 14 days of it. Keep what works, change the wording of what doesn't.</div>
    {row(report.total, 'All sales messages')}
    {report.byTpl.map(r => row(r, r.label))}
    {report.byCat.length > 0 && <div style={{ fontSize: 12, fontWeight: 700, margin: '8px 0 0' }}>By category</div>}
    {report.byCat.map(r => row(r, r.key))}
  </div>;
}

// ── New numbers ───────────────────────────────────────────────────────────────────────────────────────────────
export function NewNumbers({ leads, send, toast }) {
  if (!leads || !leads.length) return null;
  return <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>🆕 New numbers <Badge v={leads.length} color="blue" /></div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>People not in your parties who wrote in (numbers saved in your phone are left alone). The agent greeted them and sent photos without rates. Add the real customers as parties.</div>
    {leads.map(L => <div key={L.phone} style={{ padding: '8px 0', borderTop: `1px solid ${C.bdr}` }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <b style={{ fontSize: 13 }}>+{L.phone}</b>
        <div style={{ display: 'flex', gap: 6 }}>
          <a href={'tel:+' + L.phone} style={{ textDecoration: 'none' }}><Btn size="sm" variant="secondary">📞 Call</Btn></a>
          <a href={'https://wa.me/' + L.phone} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}><Btn size="sm" variant="success">WhatsApp</Btn></a>
          <Btn size="sm" variant="ghost" onClick={async () => { if (await send('leadDone', L.phone)) toast('Removed from the list'); }}>Done</Btn>
        </div>
      </div>
      {L.texts.map((t, i) => <div key={i} style={{ fontSize: 12, color: C.sub, marginTop: 3 }}>“{t}”</div>)}
    </div>)}
  </div>;
}

// ── Teach the agent ───────────────────────────────────────────────────────────────────────────────────────────
// Adds a word to a category in the saved settings (the agent picks it up within ~20 s), then clears the reply.
export function LearnCard({ learn, send, toast }) {
  const [sel, setSel] = useState({}), [word, setWord] = useState({});
  if (!learn || !learn.length) return null;
  const teach = async x => {
    const cat = sel[x.ts], w = String(word[x.ts] ?? '').trim().toLowerCase();
    if (!cat || !w) { toast('Choose a category and the word to learn', 'error'); return; }
    const s = await DB.getSession(); if (!s) { toast('Sign in again first', 'error'); return; }
    const { data, error: e1 } = await supabase.from('agent_control').select('settings').eq('user_id', s.user.id).maybeSingle();
    if (e1) { toast(e1.message, 'error'); return; }
    const cur = sanitizeSettings(data?.settings || {});
    cur.sales.categories = cur.sales.categories.map(c => c.cat === cat && !c.keywords.includes(w) ? { ...c, keywords: [...c.keywords, w] } : c);
    const { error } = await supabase.from('agent_control').upsert({ user_id: s.user.id, settings: cur, settings_at: new Date().toISOString() }, { onConflict: 'user_id' });
    if (error) { toast(error.message, 'error'); return; }
    await send('learnDone', String(x.ts)); toast(`Learnt: "${w}" means ${cat}`);
  };
  const cats = sanitizeSettings({}).sales.categories.map(c => c.cat);
  return <div style={card}>
    <div style={{ fontWeight: 800, marginBottom: 2 }}>🧠 Replies to learn from <Badge v={learn.length} color="amber" /></div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>Customer replies the agent did not understand (they also came to you). If one names a product category, teach the word — next time the agent sends the photos itself.</div>
    {learn.map(x => <div key={x.ts} style={{ padding: '8px 0', borderTop: `1px solid ${C.bdr}` }}>
      <div style={{ fontSize: 13 }}><b>{x.name}</b>: “{x.text}”</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 5 }}>
        <input value={word[x.ts] ?? ''} placeholder="word, e.g. kukar" onChange={e => setWord(o => ({ ...o, [x.ts]: e.target.value }))} style={{ ...inp, width: 140 }} aria-label="word to learn" />
        <select value={sel[x.ts] || ''} onChange={e => setSel(o => ({ ...o, [x.ts]: e.target.value }))} style={inp} aria-label="means category"><option value="">means…</option>{cats.map(c => <option key={c}>{c}</option>)}</select>
        <Btn size="sm" onClick={() => teach(x)}>Teach</Btn>
        <Btn size="sm" variant="ghost" onClick={() => send('learnDone', String(x.ts))}>Dismiss</Btn>
      </div>
    </div>)}
  </div>;
}
