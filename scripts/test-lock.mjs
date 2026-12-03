import { generate, countSolutions, conflicts, isSolved, GIVENS, peers } from '../src/lock/sudoku.js';
import { makeVerifier, checkSecret, createMatcher, lockActive, strengthBits, MIN_TAPS } from '../src/lock/secret.js';
let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; } catch (e) { fail++; console.log('FAIL', n, '\n   ', e.message); } };
const ok = (c, m = 'condition') => { if (!c) throw new Error(m); };
const eq = (a, b, m = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`); };
const seeded = s => () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
const rowsOk = g => [...Array(9)].every((_, k) => [0, 1, 2].every(w => new Set([...Array(9)].map((_, i) => g[w === 0 ? k * 9 + i : w === 1 ? i * 9 + k : (Math.floor(k / 3) * 3 + Math.floor(i / 3)) * 9 + (k % 3) * 3 + (i % 3)])).size === 9));

// ── sudoku ──
for (const d of ['easy', 'medium', 'hard']) await t(`generate ${d}: valid, unique, right number of clues`, () => {
  const { puzzle, solution } = generate(d, seeded(7 + d.length));
  ok(rowsOk(solution), 'solution is a valid grid'); ok(solution.every(v => v >= 1 && v <= 9));
  ok(puzzle.every((v, i) => v === 0 || v === solution[i]), 'clues match the solution');
  eq(countSolutions(puzzle, 2).count, 1, 'exactly one solution');
  const clues = puzzle.filter(Boolean).length; ok(clues >= GIVENS[d] && clues <= GIVENS[d] + 4, `clues ${clues} for ${d}`);
});
await t('puzzles differ each time', () => { const a = generate('easy', seeded(1)), b = generate('easy', seeded(2)); ok(a.solution.join('') !== b.solution.join('')); });
await t('generation is quick', () => { const t0 = Date.now(); for (let i = 0; i < 5; i++) generate('hard', seeded(100 + i)); ok(Date.now() - t0 < 4000, (Date.now() - t0) + ' ms for 5 hard puzzles'); });
await t('conflicts and solved detection', () => {
  const { puzzle, solution } = generate('easy', seeded(3)); eq(conflicts(puzzle).size, 0); ok(isSolved(solution, solution)); ok(!isSolved(puzzle, solution));
  const b = puzzle.slice(); const e = b.findIndex(v => !v); const peer = [...peers(e)].find(p => b[p]); b[e] = b[peer]; ok(conflicts(b).has(e) && conflicts(b).has(peer));
  eq(peers(0).size, 20);
});
await t('solver finds multiple solutions in an under-clued grid', () => { eq(countSolutions(new Array(81).fill(0), 2).count, 2); });

// ── secret ──
const SECRET = [4, 40, 76, 12, 30, 55, 61];
const fastCheck = async (cells, v) => cells.join(',') === v.plain;
await t('verifier stores a hash, never the cells; right cells verify, wrong ones do not', async () => {
  const v = await makeVerifier(SECRET, { iters: 1000 }); ok(!JSON.stringify(v).includes('40,76'), 'no plaintext'); eq(v.n, 7);
  ok(await checkSecret(SECRET, v)); ok(!(await checkSecret([...SECRET].reverse(), v)), 'order matters'); ok(!(await checkSecret([...SECRET.slice(0, 6), 5], v))); ok(!(await checkSecret(SECRET.slice(0, 6), v)), 'wrong length');
  const v2 = await makeVerifier(SECRET, { iters: 1000 }); ok(v.hash !== v2.hash && v.salt !== v2.salt, 'fresh salt each time');
});
await t('secret length limits', async () => { let e1 = 0; try { await makeVerifier([1, 2, 3]); } catch { e1 = 1; } ok(e1, 'too short refused'); try { await makeVerifier(new Array(15).fill(1)); e1 = 2; } catch { e1 = 3; } eq(e1, 3); eq(strengthBits(8), 51); });
const mk = (extra = {}) => { let clock = 0, hits = 0; const v = { n: SECRET.length, plain: SECRET.join(',') }; const m = createMatcher({ verifier: v, onMatch: () => hits++, now: () => clock, check: fastCheck, ...extra }); return { m, hits: () => hits, at: ms => { clock = ms; } }; };
await t('matcher: the exact taps in order unlock', async () => { const x = mk(); for (const [i, c] of SECRET.entries()) { x.at(i * 500); await x.m.tap(c); } eq(x.hits(), 1); });
await t('matcher: wrong cell, wrong order, too slow, too short do nothing', async () => {
  let x = mk(); for (const [i, c] of [...SECRET.slice(0, 6), 9].entries()) { x.at(i * 500); await x.m.tap(c); } eq(x.hits(), 0, 'wrong last cell');
  x = mk(); for (const [i, c] of [...SECRET].reverse().entries()) { x.at(i * 500); await x.m.tap(c); } eq(x.hits(), 0, 'reversed');
  x = mk(); for (const [i, c] of SECRET.entries()) { x.at(i * 12000); await x.m.tap(c); } eq(x.hits(), 0, 'taps more than 10 s apart');
  x = mk(); for (const [i, c] of SECRET.entries()) { x.at(i * 6000); await x.m.tap(c); } eq(x.hits(), 1, 'a slow 6 s between taps is fine');
  x = mk(); for (const [i, c] of SECRET.slice(0, 6).entries()) { x.at(i * 500); await x.m.tap(c); } eq(x.hits(), 0, 'one tap short');
});
await t('matcher: playing normally first, then the secret, still unlocks; slides along', async () => {
  const x = mk(); let t = 0; for (const c of [3, 3, 17, 80, 0, 44, 44, 9]) { x.at(t += 400); await x.m.tap(c); }
  eq(x.hits(), 0); for (const c of SECRET) { x.at(t += 400); await x.m.tap(c); } eq(x.hits(), 1, 'unlocked after random taps');
});
await t('matcher: a pause in the middle restarts the window; reset clears it', async () => {
  const x = mk(); let t = 0; for (const c of SECRET.slice(0, 3)) { x.at(t += 400); await x.m.tap(c); } t += 20000; for (const c of SECRET.slice(3)) { x.at(t += 400); await x.m.tap(c); } eq(x.hits(), 0);
  const y = mk(); t = 0; for (const c of SECRET.slice(0, 6)) { y.at(t += 300); await y.m.tap(c); } y.m.reset(); y.at(t += 300); await y.m.tap(SECRET[6]); eq(y.hits(), 0);
});
await t('matcher reports progress for debugging, and a failing check does not crash', async () => {
  const log = []; const x = mk({ debug: d => log.push(d) }); for (const [i, c] of SECRET.entries()) { x.at(i * 500); await x.m.tap(c); }
  ok(log.length === 7 && log[0].taps === 1 && log.at(-1).matched === true, JSON.stringify(log.at(-1)));
  const y = mk({ debug: d => log.push(d), check: async () => { throw new Error('subtle missing'); } }); for (const [i, c] of SECRET.entries()) { y.at(i * 500); await y.m.tap(c); }
  ok(log.some(d => d.error === 'subtle missing') && y.hits() === 0);
});
await t('matcher with the real hash', async () => {
  const v = await makeVerifier(SECRET, { iters: 1000 }); let hits = 0, clock = 0; const m = createMatcher({ verifier: v, onMatch: () => hits++, now: () => clock });
  for (const c of SECRET) { clock += 300; await m.tap(c); } eq(hits, 1);
});
await t('lockActive reads stored records safely', async () => {
  const v = await makeVerifier(SECRET, { iters: 1000 }); ok(lockActive(v)); ok(!lockActive(null)); ok(!lockActive({ off: true, at: 1 })); ok(!lockActive({ hash: 'x' })); ok(!lockActive('garbage')); ok(!lockActive({ ...v, n: MIN_TAPS - 1 }));
});
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
