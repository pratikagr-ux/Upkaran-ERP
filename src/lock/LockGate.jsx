// Wraps the whole app. While the app lock is ON and the screen is locked, the real app is kept running underneath (so
// sync and alerts continue) but hidden and untouchable, and a Sudoku game is shown instead. Tapping the secret cells,
// in order, reveals the app. When no lock has been set up this component does nothing at all.
import { useState, useEffect, useRef, useMemo } from 'react';
import SudokuScreen from './SudokuScreen.jsx';
import { createMatcher } from './secret.js';
import { readVerifier, isLockEnabled, getPrefs, disableLock } from './lockStore.js';
import { DB } from '../db.js';

function AccountHelp({ onDone, onCancel }) {
  const [email, setEmail] = useState(''), [pw, setPw] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const submit = async e => {
    e.preventDefault(); if (!email || !pw) { setErr('Enter email and password'); return; }
    setBusy(true); setErr('');
    try { await DB.signIn(email.trim(), pw); await disableLock(); onDone(); }       // proving who you are with the real login turns the lock off; set a new one in Settings
    catch (x) { setErr(x.message || 'Sign in failed'); setBusy(false); }
  };
  const box = { width: '100%', padding: '10px 12px', borderRadius: 8, border: '1.5px solid #d6dbe6', fontSize: 14, marginBottom: 10, boxSizing: 'border-box', fontFamily: 'inherit' };
  return <div style={{ position: 'fixed', inset: 0, zIndex: 100001, background: 'rgba(15,23,42,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    <form onSubmit={submit} style={{ background: '#fff', borderRadius: 14, padding: 22, width: 'min(92vw,340px)', fontFamily: '-apple-system,BlinkMacSystemFont,sans-serif' }}>
      <div style={{ fontWeight: 800, fontSize: 16, marginBottom: 4 }}>Account help</div>
      <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 14 }}>Sign in with your account to continue.</div>
      <input type="email" autoComplete="username" placeholder="Email" value={email} onChange={e => setEmail(e.target.value)} style={box} />
      <input type="password" autoComplete="current-password" placeholder="Password" value={pw} onChange={e => setPw(e.target.value)} style={box} />
      {err && <div style={{ color: '#c62828', fontSize: 12, marginBottom: 8 }}>{err}</div>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" disabled={busy} style={{ flex: 1, padding: '10px 0', borderRadius: 8, border: 0, background: '#1d4ed8', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>{busy ? '…' : 'Continue'}</button>
        <button type="button" onClick={onCancel} style={{ padding: '10px 14px', borderRadius: 8, border: '1px solid #d6dbe6', background: '#fff', cursor: 'pointer' }}>Cancel</button>
      </div>
    </form>
  </div>;
}

// A page refresh is not "opening the app": this tab remembers (sessionStorage — kept across reloads, gone when the tab or
// app is closed) that it was unlocked and when it was last on screen. A reload then stays unlocked unless the chosen
// "lock after … away" time has passed; "only when the app is opened" never re-locks on a reload. A new tab / reopened app locks.
const OPEN = '__lockOpen';
const markOpen = h => { try { if (h) sessionStorage.setItem(OPEN, JSON.stringify({ h, t: Date.now() })); } catch {} };
const clearOpen = () => { try { sessionStorage.removeItem(OPEN); } catch {} };
export function startsLocked(now = Date.now()) {
  if (!isLockEnabled()) return false;
  try {
    const m = JSON.parse(sessionStorage.getItem(OPEN) || 'null'), v = readVerifier();
    if (!m || !v || m.h !== v.hash) return true;
    const mins = getPrefs().relockMin;
    if (mins < 0) return false;
    return now - m.t >= Math.max(mins * 60000, 30000);
  } catch { return true; }
}

export default function LockGate({ children }) {
  const [locked, setLocked] = useState(startsLocked);              // locked when the app is opened (not on a refresh), if a lock is set
  const [help, setHelp] = useState(false);
  const [verifier, setVerifier] = useState(readVerifier);
  const hiddenAt = useRef(0);
  const title = useRef(null);

  useEffect(() => {
    const lock = () => { if (isLockEnabled()) { setVerifier(readVerifier()); setLocked(true); } };
    const refresh = () => { const on = isLockEnabled(); setVerifier(readVerifier()); if (!on) setLocked(false); };
    const vis = () => {
      if (document.visibilityState === 'hidden') { hiddenAt.current = Date.now(); return; }
      const mins = getPrefs().relockMin;
      if (hiddenAt.current && isLockEnabled() && mins >= 0 && Date.now() - hiddenAt.current >= mins * 60000) lock();
      hiddenAt.current = 0;
    };
    window.addEventListener('upkaran-lock', lock);
    window.addEventListener('upkaran-lock-changed', refresh); window.addEventListener('storage', refresh);
    document.addEventListener('visibilitychange', vis);
    return () => { window.removeEventListener('upkaran-lock', lock); window.removeEventListener('upkaran-lock-changed', refresh); window.removeEventListener('storage', refresh); document.removeEventListener('visibilitychange', vis); };
  }, []);

  // remember "unlocked in this tab" (and when it was last on screen) so a refresh doesn't lock; forget it once locked
  useEffect(() => {
    if (locked || !isLockEnabled()) { clearOpen(); return; }
    const h = verifier && verifier.hash;
    const stamp = () => markOpen(h);
    stamp();
    const beat = setInterval(() => { if (document.visibilityState === 'visible') stamp(); }, 20000);
    const onVis = () => { if (document.visibilityState === 'hidden') stamp(); };
    document.addEventListener('visibilitychange', onVis); window.addEventListener('pagehide', stamp);
    return () => { clearInterval(beat); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', stamp); };
  }, [locked, verifier && verifier.hash]);   // eslint-disable-line react-hooks/exhaustive-deps

  // while locked: look like a Sudoku page (tab title), and stop the page behind from scrolling
  useEffect(() => {
    if (!locked) return;
    title.current = document.title; document.title = 'Sudoku';
    const prev = document.documentElement.style.overflow; document.documentElement.style.overflow = 'hidden';
    return () => { document.title = title.current || document.title; document.documentElement.style.overflow = prev; };
  }, [locked]);

  const matcher = useMemo(() => createMatcher({ verifier, onMatch: () => setLocked(false),
    debug: (() => { try { return localStorage.getItem('__lockDebug') === '1' ? d => console.info('[lock]', JSON.stringify(d)) : null; } catch { return null; } })() }), [verifier && verifier.hash]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!locked) matcher.reset(); }, [locked, matcher]);

  const wrap = useRef(null);
  useEffect(() => { const el = wrap.current; if (!el) return; if (locked) el.setAttribute('inert', ''); else el.removeAttribute('inert'); }, [locked]);

  return <>
    {/* display:contents keeps the app's layout exactly as it was; visibility hides it (and its modals) while locked */}
    <div ref={wrap} aria-hidden={locked ? 'true' : undefined} style={{ display: 'contents', visibility: locked ? 'hidden' : 'visible' }}>{children}</div>
    {locked && <div style={{ position: 'fixed', inset: 0, zIndex: 100000, background: '#eef1f7', overflow: 'auto' }}>
      <SudokuScreen onCellTap={i => matcher.tap(i)} onForgot={() => setHelp(true)} />
      {help && <AccountHelp onCancel={() => setHelp(false)} onDone={() => { setHelp(false); setLocked(false); }} />}
    </div>}
  </>;
}
