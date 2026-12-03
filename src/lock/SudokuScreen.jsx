// A real, playable Sudoku. It is also the app's lock screen: every tap on a cell is reported to `onCellTap`, and the
// caller decides (silently) whether the recent taps are the secret. Nothing here reveals that — a tap only selects a cell.
import { useState, useEffect, useRef, useCallback } from 'react';
import { generate, conflicts, isSolved, peers, ROW, COL } from './sudoku.js';

const SAVE = '__sudoku';
const DIFF = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };
const fresh = (difficulty = 'easy') => { const g = generate(difficulty); return { ...g, board: g.puzzle.slice(), notes: new Array(81).fill(0), secs: 0, mistakes: 0, hints: 0, history: [] }; };
function load() {
  try { const g = JSON.parse(localStorage.getItem(SAVE)); if (g && g.puzzle?.length === 81 && g.board?.length === 81 && g.solution?.length === 81) return { history: [], notes: new Array(81).fill(0), ...g }; } catch {}
  return fresh('easy');
}
const mmss = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const PEERS = Array.from({ length: 81 }, (_, i) => peers(i));

const css = `
.sdk{min-height:100vh;min-height:100dvh;background:#eef1f7;color:#1f2937;display:flex;flex-direction:column;align-items:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;-webkit-user-select:none;user-select:none;touch-action:manipulation}
.sdk *{box-sizing:border-box}
.sdk-top{width:min(94vw,480px);display:flex;justify-content:space-between;align-items:center;padding:14px 2px 8px}
.sdk-title{font-size:20px;font-weight:800;letter-spacing:-.3px}
.sdk-meta{display:flex;gap:14px;font-size:13px;color:#4b5563;align-items:center}
.sdk-btn{background:#fff;border:1px solid #d6dbe6;border-radius:10px;font:inherit;cursor:pointer;color:#1f2937}
.sdk-grid{width:min(94vw,62vh,480px);aspect-ratio:1;display:grid;grid-template-columns:repeat(9,1fr);background:#1f2937;border:2px solid #1f2937;gap:1px;border-radius:6px;overflow:hidden}
.sdk-cell{position:relative;display:flex;align-items:center;justify-content:center;background:#fff;font-size:clamp(16px,5.2vw,28px);cursor:pointer;line-height:1}
.sdk-notes{position:absolute;inset:2px;display:grid;grid-template-columns:repeat(3,1fr);font-size:clamp(7px,2vw,11px);color:#6b7280;line-height:1}
.sdk-notes span{display:flex;align-items:center;justify-content:center}
.sdk-pad{width:min(94vw,480px);display:grid;grid-template-columns:repeat(9,1fr);gap:6px;margin-top:12px}
.sdk-pad button{height:clamp(40px,7.5vh,54px);font-size:22px;font-weight:600}
.sdk-tools{width:min(94vw,480px);display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}
.sdk-tools button{height:42px;font-size:13px;font-weight:600}
.sdk-sheet{position:fixed;inset:0;background:rgba(15,23,42,.45);display:flex;align-items:flex-end;justify-content:center;z-index:5}
.sdk-card{background:#fff;width:min(100vw,480px);border-radius:16px 16px 0 0;padding:18px;max-height:80vh;overflow:auto}
.sdk-card h3{margin:0 0 10px;font-size:17px}
.sdk-row{display:block;width:100%;text-align:left;padding:12px 4px;border:0;border-bottom:1px solid #eef0f4;background:none;font:inherit;font-size:15px;cursor:pointer;color:#1f2937}
`;

export default function SudokuScreen({ onCellTap = () => {}, onForgot = () => {} }) {
  const [g, setG] = useState(load);
  const [sel, setSel] = useState(-1);
  const [pencil, setPencil] = useState(false);
  const [sheet, setSheet] = useState(null);        // null | 'menu' | 'how' | 'about'
  const [busy, setBusy] = useState(false);
  const gRef = useRef(g); gRef.current = g;

  useEffect(() => { try { localStorage.setItem(SAVE, JSON.stringify(g)); } catch {} }, [g]);
  const solved = isSolved(g.board, g.solution);
  useEffect(() => {                                // timer
    if (solved) return;
    const t = setInterval(() => { if (document.visibilityState !== 'hidden') setG(x => ({ ...x, secs: x.secs + 1 })); }, 1000);
    return () => clearInterval(t);
  }, [solved]);

  const place = useCallback(d => {
    setG(x => {
      if (sel < 0 || x.puzzle[sel] || isSolved(x.board, x.solution)) return x;
      const board = x.board.slice(), notes = x.notes.slice();
      const hist = [...x.history, { i: sel, v: board[sel], n: x.notes[sel], pn: null }].slice(-200);
      if (pencil) { if (board[sel]) return x; notes[sel] ^= 1 << d; return { ...x, notes, history: hist }; }
      board[sel] = board[sel] === d ? 0 : d; notes[sel] = 0;
      const rmNotes = []; if (board[sel]) PEERS[sel].forEach(p => { if (notes[p] & (1 << d)) { rmNotes.push([p, notes[p]]); notes[p] &= ~(1 << d); } });
      hist[hist.length - 1].pn = rmNotes;
      return { ...x, board, notes, history: hist, mistakes: x.mistakes + (board[sel] && board[sel] !== x.solution[sel] ? 1 : 0) };
    });
  }, [sel, pencil]);
  const erase = useCallback(() => setG(x => {
    if (sel < 0 || x.puzzle[sel] || (!x.board[sel] && !x.notes[sel])) return x;
    const board = x.board.slice(), notes = x.notes.slice(); const hist = [...x.history, { i: sel, v: board[sel], n: notes[sel], pn: null }].slice(-200);
    board[sel] = 0; notes[sel] = 0; return { ...x, board, notes, history: hist };
  }), [sel]);
  const undo = () => setG(x => {
    if (!x.history.length) return x; const h = x.history[x.history.length - 1], board = x.board.slice(), notes = x.notes.slice();
    board[h.i] = h.v; notes[h.i] = h.n; (h.pn || []).forEach(([p, m]) => { notes[p] = m; }); return { ...x, board, notes, history: x.history.slice(0, -1) };
  });
  const hint = () => setG(x => {
    if (sel < 0 || x.puzzle[sel] || x.board[sel] === x.solution[sel]) return x; const board = x.board.slice(), notes = x.notes.slice(); board[sel] = x.solution[sel]; notes[sel] = 0;
    return { ...x, board, notes, hints: x.hints + 1, history: [...x.history, { i: sel, v: x.board[sel], n: x.notes[sel], pn: null }].slice(-200) };
  });
  const newGame = d => { setSheet(null); setBusy(true); setSel(-1); setTimeout(() => { setG(fresh(d)); setBusy(false); }, 30); };

  useEffect(() => {                                // keyboard (arrows move the selection; they are NOT taps)
    const on = e => {
      if (sheet) return;
      if (/^[1-9]$/.test(e.key)) place(+e.key);
      else if (e.key === 'Backspace' || e.key === 'Delete' || e.key === '0') erase();
      else if (e.key.startsWith('Arrow')) { e.preventDefault(); setSel(s => { const r = s < 0 ? 4 : ROW(s), c = s < 0 ? 4 : COL(s); const nr = Math.min(8, Math.max(0, r + (e.key === 'ArrowDown') - (e.key === 'ArrowUp'))), nc = Math.min(8, Math.max(0, c + (e.key === 'ArrowRight') - (e.key === 'ArrowLeft'))); return nr * 9 + nc; }); }
    };
    window.addEventListener('keydown', on); return () => window.removeEventListener('keydown', on);
  }, [place, erase, sheet]);

  const bad = conflicts(g.board);
  const selVal = sel >= 0 ? g.board[sel] : 0;
  const counts = Array(10).fill(0); g.board.forEach(v => { counts[v]++; });

  return <div className="sdk">
    <style>{css}</style>
    <div className="sdk-top">
      <div className="sdk-title">Sudoku</div>
      <div className="sdk-meta">
        <span>{DIFF[g.difficulty] || 'Easy'}</span><span>⏱ {mmss(g.secs)}</span><span>✗ {g.mistakes}</span>
        <button className="sdk-btn" style={{ width: 36, height: 34, fontSize: 18 }} aria-label="Menu" onClick={() => setSheet('menu')}>⋯</button>
      </div>
    </div>

    <div className="sdk-grid" role="grid" aria-label="Sudoku board" style={{ opacity: busy ? 0.4 : 1 }}>
      {g.board.map((v, i) => {
        const r = ROW(i), c = COL(i), given = !!g.puzzle[i], isSel = i === sel;
        const peer = sel >= 0 && PEERS[sel].has(i), same = selVal && v === selVal && !isSel, err = bad.has(i);
        const bg = isSel ? '#bcd3ff' : same ? '#d8e6ff' : peer ? '#eef3fb' : '#fff';
        return <div key={i} className="sdk-cell" role="gridcell" aria-label={`row ${r + 1} column ${c + 1}${v ? ' value ' + v : ' empty'}`} data-cell={i}
          onPointerDown={() => { setSel(i); onCellTap(i); }}
          style={{ background: err ? '#fde2e2' : bg, color: err ? '#c62828' : given ? '#111827' : '#1d4ed8', fontWeight: given ? 700 : 500,
            marginRight: c % 3 === 2 && c < 8 ? 1 : 0, marginBottom: r % 3 === 2 && r < 8 ? 1 : 0 }}>
          {v ? v : g.notes[i] ? <div className="sdk-notes">{[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => <span key={d}>{g.notes[i] & (1 << d) ? d : ''}</span>)}</div> : null}
        </div>;
      })}
    </div>

    <div className="sdk-tools">
      <button className="sdk-btn" onClick={undo}>↶ Undo</button>
      <button className="sdk-btn" onClick={erase}>⌫ Erase</button>
      <button className="sdk-btn" onClick={() => setPencil(p => !p)} style={pencil ? { background: '#1d4ed8', color: '#fff', borderColor: '#1d4ed8' } : undefined}>✎ Notes {pencil ? 'on' : 'off'}</button>
      <button className="sdk-btn" onClick={hint}>💡 Hint</button>
    </div>
    <div className="sdk-pad">
      {[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => <button key={d} className="sdk-btn" disabled={counts[d] >= 9} style={{ opacity: counts[d] >= 9 ? 0.3 : 1 }} onClick={() => place(d)}>{d}</button>)}
    </div>

    {solved && <div className="sdk-sheet" style={{ alignItems: 'center' }}><div className="sdk-card" style={{ borderRadius: 16, width: 'min(88vw,360px)', textAlign: 'center' }}>
      <h3>Puzzle complete 🎉</h3><p style={{ color: '#4b5563', margin: '4px 0 14px' }}>{mmss(g.secs)} · {g.mistakes} mistake{g.mistakes === 1 ? '' : 's'} · {g.hints} hint{g.hints === 1 ? '' : 's'}</p>
      {['easy', 'medium', 'hard'].map(d => <button key={d} className="sdk-btn" style={{ display: 'block', width: '100%', padding: 12, marginBottom: 8, fontSize: 15 }} onClick={() => newGame(d)}>New {DIFF[d]} game</button>)}
    </div></div>}

    {sheet && <div className="sdk-sheet" onPointerDown={e => { if (e.target === e.currentTarget) setSheet(null); }}><div className="sdk-card">
      {sheet === 'menu' && <><h3>Menu</h3>
        {['easy', 'medium', 'hard'].map(d => <button key={d} className="sdk-row" onClick={() => newGame(d)}>New game — {DIFF[d]}</button>)}
        <button className="sdk-row" onClick={() => setSheet('how')}>How to play</button>
        <button className="sdk-row" onClick={() => setSheet('about')}>About</button>
        <button className="sdk-row" style={{ color: '#6b7280' }} onClick={() => setSheet(null)}>Close</button></>}
      {sheet === 'how' && <><h3>How to play</h3>
        <p style={{ lineHeight: 1.55, color: '#374151' }}>Fill the grid so every row, every column and every 3×3 box contains the digits 1 to 9 exactly once. Tap a cell, then tap a number. Use Notes to jot down possibilities, Undo to take back a move, and Hint if you are stuck. Clashing digits turn red.</p>
        <button className="sdk-row" onClick={() => setSheet('menu')}>Back</button></>}
      {sheet === 'about' && <><h3>About</h3>
        <p style={{ lineHeight: 1.55, color: '#374151' }}>Sudoku — a classic number puzzle. Works offline. Your game is saved on this device.</p>
        <button className="sdk-row" onClick={() => setSheet('menu')}>Back</button>
        <button className="sdk-row" style={{ fontSize: 11, color: '#9ca3af', borderBottom: 0 }} onClick={() => { setSheet(null); onForgot(); }}>Account help</button></>}
    </div></div>}
  </div>;
}
