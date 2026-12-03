// The secret: an ordered list of cell numbers (0–80) tapped on the Sudoku grid.
//   • only a slow salted hash is ever stored (PBKDF2), never the cells
//   • the matcher watches a sliding window of the last N taps, so playing the game can't "fail" and gives no feedback
//   • taps more than GAP_MS apart start a new window; typing digits is not a tap
export const GAP_MS = 10000;     // generous: there is no feedback while tapping, so hunting for the next cell must not break the sequence
export const MIN_TAPS = 6, MAX_TAPS = 14;
const enc = new TextEncoder();
const toB64 = bytes => btoa(String.fromCharCode(...bytes));
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function deriveHash(cells, saltB64, iters) {
  const key = await crypto.subtle.importKey('raw', enc.encode(cells.join(',')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: fromB64(saltB64), iterations: iters, hash: 'SHA-256' }, key, 256);
  return toB64(new Uint8Array(bits));
}
export async function makeVerifier(cells, { iters = 100000 } = {}) {
  if (cells.length < MIN_TAPS || cells.length > MAX_TAPS) throw new Error(`Use between ${MIN_TAPS} and ${MAX_TAPS} taps`);
  const salt = toB64(crypto.getRandomValues(new Uint8Array(16)));
  return { v: 1, n: cells.length, salt, iters, hash: await deriveHash(cells, salt, iters), at: Date.now() };
}
export async function checkSecret(cells, verifier) {
  if (!verifier || !verifier.hash || cells.length !== verifier.n) return false;
  const h = await deriveHash(cells, verifier.salt, verifier.iters);
  let diff = h.length ^ verifier.hash.length;                          // constant-time-ish compare
  for (let i = 0; i < h.length && i < verifier.hash.length; i++) diff |= h.charCodeAt(i) ^ verifier.hash.charCodeAt(i);
  return diff === 0;
}
export const strengthBits = n => Math.round(Math.log2(81) * n);
export const strengthLabel = n => n < 6 ? 'too short' : n < 7 ? 'fair' : n < 9 ? 'good' : 'strong';

export function createMatcher({ verifier, onMatch = () => {}, gapMs = GAP_MS, now = () => Date.now(), check = checkSecret, debug = null }) {
  let win = [];
  return {
    async tap(cell) {
      if (!verifier) return false;
      const t = now();
      let restarted = false;
      if (win.length && t - win[win.length - 1].t > gapMs) { win = []; restarted = true; }
      win.push({ cell, t }); if (win.length > verifier.n) win.shift();
      if (win.length < verifier.n) { debug && debug({ taps: win.length, need: verifier.n, restarted }); return false; }
      let ok = false;
      try { ok = await check(win.map(w => w.cell), verifier); } catch (e) { debug && debug({ error: String(e && e.message || e) }); return false; }
      debug && debug({ taps: win.length, need: verifier.n, restarted, matched: ok });
      if (ok) { win = []; onMatch(); }
      return ok;
    },
    reset() { win = []; },
  };
}

// Is a verifier record from storage a real, active lock?
export const lockActive = rec => !!(rec && typeof rec === 'object' && !rec.off && rec.hash && rec.salt && rec.n >= MIN_TAPS);
