// Sudoku engine: generate a puzzle with exactly one solution, check it, find mistakes. Pure functions, no UI.
// A board is an array of 81 numbers (0 = empty), index = row * 9 + col.

const BOX = i => Math.floor(i / 27) * 3 + Math.floor((i % 9) / 3);
const ROW = i => Math.floor(i / 9), COL = i => i % 9;

function candidatesMask(grid, i) {
  let used = 0;
  const r = ROW(i), c = COL(i), b = BOX(i);
  for (let k = 0; k < 9; k++) {
    used |= 1 << (grid[r * 9 + k] || 0);
    used |= 1 << (grid[k * 9 + c] || 0);
  }
  const br = Math.floor(r / 3) * 3, bc = Math.floor(c / 3) * 3;
  for (let dr = 0; dr < 3; dr++) for (let dc = 0; dc < 3; dc++) used |= 1 << (grid[(br + dr) * 9 + bc + dc] || 0);
  return ~used & 0x3fe;                                  // bits 1..9 that are still free
}

// Counts solutions (stops at `limit`). Picks the emptiest-choice cell first, so it is fast.
export function countSolutions(grid, limit = 2, rnd = null) {
  const g = grid.slice(); let count = 0, solved = null;
  const go = () => {
    let best = -1, bestMask = 0, bestN = 10;
    for (let i = 0; i < 81; i++) {
      if (g[i]) continue;
      const m = candidatesMask(g, i); let n = 0; for (let x = m; x; x &= x - 1) n++;
      if (n === 0) return;
      if (n < bestN) { best = i; bestMask = m; bestN = n; if (n === 1) break; }
    }
    if (best < 0) { count++; if (!solved) solved = g.slice(); return; }
    const digits = []; for (let d = 1; d <= 9; d++) if (bestMask & (1 << d)) digits.push(d);
    if (rnd) for (let k = digits.length - 1; k > 0; k--) { const j = Math.floor(rnd() * (k + 1)); [digits[k], digits[j]] = [digits[j], digits[k]]; }
    for (const d of digits) { g[best] = d; go(); if (count >= limit) { g[best] = 0; return; } }
    g[best] = 0;
  };
  go();
  return { count, solution: solved };
}

export const GIVENS = { easy: 40, medium: 34, hard: 29 };

export function generate(difficulty = 'medium', rnd = Math.random) {
  const empty = new Array(81).fill(0);
  const { solution } = countSolutions(empty, 1, rnd);      // a random complete grid
  const puzzle = solution.slice();
  const order = [...Array(81).keys()];
  for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(rnd() * (k + 1)); [order[k], order[j]] = [order[j], order[k]]; }
  const target = GIVENS[difficulty] || GIVENS.medium;
  let givens = 81;
  for (const i of order) {
    if (givens <= target) break;
    const keep = puzzle[i]; puzzle[i] = 0;
    if (countSolutions(puzzle, 2).count !== 1) puzzle[i] = keep; else givens--;
  }
  return { puzzle, solution, difficulty };
}

// Cells whose digit clashes with another in the same row / column / box.
export function conflicts(board) {
  const bad = new Set();
  const groups = [];
  for (let k = 0; k < 9; k++) {
    groups.push([...Array(9)].map((_, i) => k * 9 + i), [...Array(9)].map((_, i) => i * 9 + k));
    const r = Math.floor(k / 3) * 3, c = (k % 3) * 3;
    groups.push([...Array(9)].map((_, i) => (r + Math.floor(i / 3)) * 9 + c + (i % 3)));
  }
  for (const g of groups) {
    const seen = {};
    for (const i of g) { const v = board[i]; if (!v) continue; (seen[v] ||= []).push(i); }
    for (const v in seen) if (seen[v].length > 1) seen[v].forEach(i => bad.add(i));
  }
  return bad;
}
export const isSolved = (board, solution) => board.every((v, i) => v === solution[i]);
export const peers = i => { const s = new Set(); for (let k = 0; k < 81; k++) if (k !== i && (ROW(k) === ROW(i) || COL(k) === COL(i) || BOX(k) === BOX(i))) s.add(k); return s; };
export { ROW, COL, BOX };
