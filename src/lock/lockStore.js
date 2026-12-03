// Where the app-lock settings live. The verifier (a salted hash, never the tap sequence itself) is stored under
// "data:appLock", the same way every other synced list is — so it reaches your other devices through the normal sync,
// and is read directly from localStorage at start-up (before anything else loads). Per-device preferences stay local.
import { useState, useEffect } from 'react';
import { DB } from '../db.js';
import { lockActive } from './secret.js';

const KEY = 'data:appLock', PREFS = '__lockPrefs';
const emit = () => { try { window.dispatchEvent(new Event('upkaran-lock-changed')); } catch {} };

// Stored as ONE text value (not a plain record): the sync merges plain records field by field, which could blend two
// devices' simultaneous edits into a verifier that matches neither sequence. A text value is never blended — the newest save wins.
const parse = raw => { try { let x = JSON.parse(raw); if (typeof x === 'string') x = JSON.parse(x); return x && typeof x === 'object' ? x : null; } catch { return null; } };
export const readVerifier = () => { try { const raw = localStorage.getItem(KEY); return raw ? parse(raw) : null; } catch { return null; } };
export const isLockEnabled = () => lockActive(readVerifier());
export async function saveVerifier(v) { await DB.set(KEY, JSON.stringify(v)); emit(); }
export async function disableLock() { await DB.set(KEY, JSON.stringify({ off: true, at: Date.now() })); emit(); }   // a marker, so other devices turn off too

export const RELOCK_CHOICES = [[0, 'As soon as I leave the app'], [1, 'After 1 minute away'], [5, 'After 5 minutes away'], [30, 'After 30 minutes away'], [-1, 'Only when the app is opened']];
export const getPrefs = () => { try { return { relockMin: 5, ...JSON.parse(localStorage.getItem(PREFS) || '{}') }; } catch { return { relockMin: 5 }; } };
export const setPrefs = p => { try { localStorage.setItem(PREFS, JSON.stringify({ ...getPrefs(), ...p })); } catch {} emit(); };

export const lockNow = () => { try { window.dispatchEvent(new Event('upkaran-lock')); } catch {} };

export function useLockEnabled() {
  const [on, setOn] = useState(isLockEnabled);
  useEffect(() => {
    const f = () => setOn(isLockEnabled());
    window.addEventListener('upkaran-lock-changed', f); window.addEventListener('storage', f);
    return () => { window.removeEventListener('upkaran-lock-changed', f); window.removeEventListener('storage', f); };
  }, []);
  return on;
}
