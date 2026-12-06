// Reads the amount from a payment screenshot, on this computer (no AI service, nothing leaves the machine).
// Uses tesseract.js when it is installed; the English language file is downloaded once into state/tessdata.
// Screenshots are hard to read exactly, so what it finds is only ever a *suggestion* you confirm (see askPay).
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let workerP = null;
async function worker() {
  if (!workerP) workerP = (async () => {
    const { createWorker } = await import('tesseract.js');
    const cachePath = path.join(here, '../state/tessdata'); fs.mkdirSync(cachePath, { recursive: true });
    return createWorker('eng', 1, { cachePath });
  })();
  return workerP;
}
export async function readImageText(buf, { timeoutMs = 45000 } = {}) {
  try {
    const w = await worker();
    let img = buf;
    try { const sharp = (await import('sharp')).default; img = await sharp(buf).rotate().grayscale().normalise().resize({ width: 1400, withoutEnlargement: false }).png().toBuffer(); } catch { /* read it as it is */ }
    const r = await Promise.race([w.recognize(img), new Promise((_, rej) => setTimeout(() => rej(new Error('ocr timeout')), timeoutMs))]);
    return String((r && r.data && r.data.text) || '');
  } catch { workerP = null; return ''; }
}

// "₹17,000" / "Rs. 17,000.00" / "INR 17000" — the amount a UPI / bank screenshot shows. The ₹ sign is often misread
// (as "2", "%", "z", "¥", "T"), so a lone leading character before a comma-grouped number is tolerated; if several
// different amounts show, the one next to "paid/sent/successful" wins, else the most repeated, else nothing.
export function amountFromText(text) {
  const t = String(text || '').replace(/[\u00a0\u2009]/g, ' ');
  const found = [];
  const add = (raw, w = 1) => { const n = parseFloat(String(raw).replace(/,/g, '')); if (n >= 100 && n <= 5000000) found.push({ n, raw: String(raw), w }); };
  for (const m of t.matchAll(/(?:₹|rs\.?|inr|rupees?)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/gi)) add(m[1], 2);
  for (const m of t.matchAll(/(?:^|\s)[%zZ¥€TtSs]?\s?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?)(?=\s|$)/gm)) add(m[1], 1);
  for (const m of t.matchAll(/(?:paid|sent|received|credited|transferred|amount)[^\n0-9₹]{0,20}(?:₹|rs\.?|inr)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)/gi)) add(m[1], 3);
  if (!found.length) return null;
  const score = {}; for (const f of found) score[f.n] = (score[f.n] || 0) + f.w;
  const [n] = Object.entries(score).sort((a, b) => b[1] - a[1] || b[0] - a[0])[0], raw = found.find(f => f.n === +n).raw;
  // the ₹ sign is often read as a digit ("317,000" for "₹17,000"): the number without its first digit is the other reading
  const alts = []; const g = raw.match(/^(\d)(\d{3}(?:,\d{3})+|\d{2},\d{3}|\d,\d{3})(\.\d+)?$/); if (g && /^\d{3},/.test(raw)) alts.push(parseFloat(raw.slice(1).replace(/,/g, '')));
  return { amount: +n, alts, confident: score[n] >= 3 };
}
// the reading to use when the customer owes `balance`: a payment is not more than that, so a reading above it is the
// "₹ read as a digit" kind of mistake — use the other reading
export function pickAmount(r, balance) {
  if (!r) return null;
  const all = [r.amount, ...(r.alts || [])], ok = all.filter(n => !(balance > 0) || n <= balance * 1.02 + 1);
  return ok.length ? ok[0] : null;
}
