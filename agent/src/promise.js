// Reads "when will you pay" from a customer's text, in India time. Used when the AI is off.
// Returns a YYYY-MM-DD date or null. Only clear phrases are understood; anything else is left to the owner.
const add = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const dowOf = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();
const DAYS = [
  [0, /\b(sunday|ravivar|raviwar|itwar|itvar)\b/], [1, /\b(monday|somvar|somwar|somvaar)\b/], [2, /\b(tuesday|mangalvar|mangalwar|mangal)\b/],
  [3, /\b(wednesday|budhvar|budhwar|budh)\b/], [4, /\b(thursday|guruvar|guruwar|brihaspativar|veervar|virvar)\b/],
  [5, /\b(friday|shukravar|shukrawar|shukrvar)\b/], [6, /\b(saturday|shanivar|shaniwar|shanivaar)\b/],
];
export function parsePromise(text, todayYmd) {
  const t = String(text || '').toLowerCase();
  if (/\b(nahi|nahin|nhi|no|not|mat)\b/.test(t) && !/\bkal\b|\bparso\b|\baaj\b/.test(t)) return null;        // "nahi de sakta" etc.
  if (/\b(aaj|today)\b/.test(t)) return todayYmd;
  if (/\b(parso|parson|day after tomorrow)\b/.test(t)) return add(todayYmd, 2);
  if (/\b(kal|tomorrow)\b/.test(t)) return add(todayYmd, 1);
  const n = t.match(/(\d{1,2})\s*(?:din|days?)\b/);
  if (n && +n[1] >= 1 && +n[1] <= 30) return add(todayYmd, +n[1]);
  if (/\b(agle hafte|next week|hafte bhar|ek hafte|1 week|ek week)\b/.test(t)) return add(todayYmd, 7);
  for (const [d, re] of DAYS) if (re.test(t)) { const diff = ((d - dowOf(todayYmd)) + 7) % 7 || 7; return add(todayYmd, diff); }
  const dm = t.match(/\b(\d{1,2})\s*(?:tarikh|tareekh|tarik|th|st|nd|rd)\b/);
  if (dm && +dm[1] >= 1 && +dm[1] <= 31) {
    const [y, m, d0] = todayYmd.split('-').map(Number);
    let cand = new Date(Date.UTC(y, m - 1, +dm[1]));
    if (cand.getUTCMonth() !== m - 1 || +dm[1] <= d0) cand = new Date(Date.UTC(y, m, +dm[1]));          // that date has passed → next month
    if (cand.getUTCDate() === +dm[1]) return cand.toISOString().slice(0, 10);
  }
  return null;
}
