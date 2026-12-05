// Settings → App lock: turn the Sudoku lock on, change the secret, turn it off, choose when it re-locks.
import { useState } from 'react';
import { C } from '../constants.js';
import { Btn, Badge, useToast } from '../App.jsx';
import { makeVerifier, checkSecret, MIN_TAPS, MAX_TAPS, strengthBits, strengthLabel } from './secret.js';
import { readVerifier, saveVerifier, disableLock, getPrefs, setPrefs, RELOCK_CHOICES, lockNow, useLockEnabled } from './lockStore.js';
import { ROW, COL } from './sudoku.js';

// A plain 9×9 board where you tap the secret cells in order (this is NOT the game — it is only for setting the secret).
function Recorder({ title, hint, showOrder, onDone, onCancel, doneLabel = 'Next' }) {
  const [taps, setTaps] = useState([]);
  const n = taps.length;
  return <div style={{ border: `1px solid ${C.bdr}`, borderRadius: 10, padding: 14, marginTop: 10 }}>
    <div style={{ fontWeight: 700, marginBottom: 2 }}>{title}</div>
    <div style={{ fontSize: 12, color: C.sub, marginBottom: 10 }}>{hint}</div>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(9, 1fr)', width: 'min(100%, 340px)', aspectRatio: '1', border: '2px solid #1f2937', background: '#1f2937', gap: 1, margin: '0 auto 10px' }}>
      {Array.from({ length: 81 }, (_, i) => {
        const hit = taps.map((c, k) => c === i ? k + 1 : 0).filter(Boolean);
        return <button key={i} type="button" onClick={() => n < MAX_TAPS && setTaps(t => [...t, i])} aria-label={`row ${ROW(i) + 1} column ${COL(i) + 1}`}
          style={{ border: 0, padding: 0, background: hit.length && showOrder ? '#bcd3ff' : '#fff', fontSize: 10, fontWeight: 700, color: '#1d4ed8', cursor: 'pointer',
            marginRight: COL(i) % 3 === 2 && COL(i) < 8 ? 1 : 0, marginBottom: ROW(i) % 3 === 2 && ROW(i) < 8 ? 1 : 0 }}>{showOrder ? hit.join(',') : ''}</button>;
      })}
    </div>
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ fontSize: 13 }}><b>{n}</b> tap{n === 1 ? '' : 's'}{n >= MIN_TAPS ? <span style={{ color: C.sub }}> · {strengthLabel(n)} (~{strengthBits(n)} bits)</span> : <span style={{ color: C.sub }}> · at least {MIN_TAPS}</span>}</span>
      <span style={{ flex: 1 }} />
      <Btn size="sm" variant="ghost" onClick={() => setTaps(t => t.slice(0, -1))}>Undo last</Btn>
      <Btn size="sm" variant="ghost" onClick={() => setTaps([])}>Clear</Btn>
      <Btn size="sm" variant="secondary" onClick={onCancel}>Cancel</Btn>
      <Btn size="sm" disabled={n < MIN_TAPS} onClick={() => onDone(taps)}>{doneLabel}</Btn>
    </div>
  </div>;
}

export default function AppLockPanel() {
  const { toast, TC } = useToast();
  const enabled = useLockEnabled();
  const [flow, setFlow] = useState(null);          // null | 'new1' | 'new2' | 'check-change' | 'check-off' | 'test'
  const [first, setFirst] = useState([]);
  const [msg, setMsg] = useState('');
  const [relock, setRelock] = useState(getPrefs().relockMin);
  const v = readVerifier();
  const stop = () => { setFlow(null); setFirst([]); setMsg(''); };

  const verifyThen = async (cells, next) => {
    if (await checkSecret(cells, readVerifier())) { setMsg(''); next(); } else setMsg('That is not your current sequence.');
  };

  return <div style={{ background: C.surf, borderRadius: 8, border: `1px solid ${C.bdr}`, padding: 20, marginBottom: 20 }}>
    <TC />
    <h3 style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 700, color: C.txt }}>App lock <span style={{ marginLeft: 6 }}><Badge v={enabled ? 'On' : 'Off'} color={enabled ? 'green' : 'gray'} /></span></h3>
    <p style={{ margin: '0 0 12px', fontSize: 12, color: C.sub }}>
      When it is on, this app opens as a playable Sudoku game. You get in by tapping your secret cells in order; any other tap just plays the game.
      It protects against casual access to an unlocked phone or computer; your sign-in still protects the cloud data.
    </p>

    {!flow && !enabled && <Btn onClick={() => { setMsg(''); setFlow('new1'); }}>Set up App lock</Btn>}
    {!flow && enabled && <>
      <div style={{ fontSize: 12, color: C.sub, marginBottom: 10 }}>Your sequence has <b style={{ color: C.txt }}>{v?.n}</b> taps ({strengthLabel(v?.n)}). Set {v ? new Date(v.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : ''}. The same sequence works on every device you sign in on.</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <Btn size="sm" onClick={lockNow}>🔒 Lock now</Btn>
        <Btn size="sm" variant="secondary" onClick={() => { setMsg(''); setFlow('test'); }}>Test my sequence</Btn>
        <Btn size="sm" variant="secondary" onClick={() => { setMsg(''); setFlow('check-change'); }}>Change sequence</Btn>
        <Btn size="sm" variant="danger" onClick={() => { setMsg(''); setFlow('check-off'); }}>Turn off</Btn>
      </div>
      <label style={{ fontSize: 12, color: C.sub, display: 'block', marginBottom: 4 }}>Lock again…</label>
      <select value={relock} onChange={e => { const x = Number(e.target.value); setRelock(x); setPrefs({ relockMin: x }); toast('Saved for this device'); }}
        style={{ padding: '6px 9px', border: `1px solid ${C.bdr}`, borderRadius: 7, fontFamily: 'inherit', fontSize: 13 }}>
        {RELOCK_CHOICES.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
      </select>
      <div style={{ fontSize: 11, color: C.sub, marginTop: 6 }}>Refreshing the page doesn't lock it again; opening the app in a new tab or window does.</div>
      <div style={{ fontSize: 11, color: C.sub, marginTop: 10 }}>Forgot the sequence? On the Sudoku screen open ⋯ → About → “Account help” and sign in with your email and password; that turns the lock off so you can set a new one.</div>
    </>}

    {msg && <div style={{ color: C.red, fontSize: 12, marginTop: 8 }}>{msg}</div>}
    {flow === 'new1' && <Recorder title="Choose your secret taps" showOrder doneLabel="Next" onCancel={stop}
      hint={`Tap ${MIN_TAPS}–${MAX_TAPS} cells in the order you will remember (7–8 is a good length). Avoid obvious shapes like a full row or a diagonal. You can tap the same cell more than once.`}
      onDone={c => { setFirst(c); setMsg(''); setFlow('new2'); }} />}
    {flow === 'new2' && <Recorder title="Now repeat it to confirm" showOrder={false} doneLabel="Confirm" onCancel={stop}
      hint="Tap the same cells in the same order. The cells are not shown this time."
      onDone={async c => {
        if (c.join(',') !== first.join(',')) { setMsg('Those did not match — let’s start again.'); setFlow('new1'); return; }
        try { await saveVerifier(await makeVerifier(c)); stop(); toast('App lock is on. Next time the app opens, you will see the Sudoku.'); }
        catch (e) { setMsg(e.message || 'Could not save'); }
      }} />}
    {flow === 'check-change' && <Recorder title="Enter your current sequence" showOrder={false} doneLabel="Continue" onCancel={stop} hint="Tap your current secret cells in order."
      onDone={c => verifyThen(c, () => setFlow('new1'))} />}
    {flow === 'test' && <Recorder title="Test your sequence" showOrder={false} doneLabel="Check" onCancel={stop}
      hint="Tap your secret cells in order, then press Check. This only tells you whether it matches; nothing is locked or changed."
      onDone={async c => { const good = await checkSecret(c, readVerifier()); setMsg(good ? '' : 'That does not match your sequence.'); if (good) { toast('✓ That is your sequence'); stop(); } }} />}
    {flow === 'check-off' && <Recorder title="Enter your current sequence to turn the lock off" showOrder={false} doneLabel="Turn off" onCancel={stop} hint="Tap your current secret cells in order."
      onDone={c => verifyThen(c, async () => { await disableLock(); stop(); toast('App lock is off'); })} />}
  </div>;
}
