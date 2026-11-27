// Reads a bank-statement PDF into a plain table (header row + one row per transaction), which
// then goes through exactly the same pipeline as a CSV/Excel statement (bankStatement.js).
//
// A PDF has no table structure — only text fragments with x/y positions — so this rebuilds it:
//   • finds the header row (Withdrawal/Debit · Deposit/Credit · Balance) and the first page's table start
//   • starts a new transaction at each serial number (or, failing that, at each date)
//   • narrations and amounts that the bank wrapped over several lines are put back together
//   • the debit / credit / balance columns are told apart by the RIGHT edge of their numbers
// pdfItemsToAoa() is pure (tested in scripts/test-bank.mjs); readPdfPages() does the browser-side
// extraction with pdf.js, loaded only when a PDF is actually chosen.

const isNumFrag = s => /^[\d,]*\d[\d,]*\.?\d*$|^\.\d+$/.test(s);
const STRICT_DATE = /^\d{1,2}[-/. ][A-Za-z]{3,9}[-/. ,]*\d{4}$|^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$|^\d{4}-\d{2}-\d{2}$/;
const PAGE_H = 842;

function cluster(values, tol) {
  const sorted = [...values].sort((a, b) => a - b);
  const out = [];
  for (const v of sorted) {
    const last = out[out.length - 1];
    if (last && v - last.hi <= tol) { last.hi = v; last.n++; last.sum += v; } else out.push({ lo: v, hi: v, n: 1, sum: v });
  }
  return out.map(c => ({ ...c, mean: c.sum / c.n }));
}

// pages: [{ h?: number, items: [{ s, x, y, w }] }]   (pdf.js coordinates: y grows upwards)
export function pdfItemsToAoa(pages) {
  // reading order key: smaller = earlier (page, then top → bottom)
  const key = (pi, it) => pi * 10000 + ((pages[pi].h || PAGE_H) - it.y);
  const all = [];
  pages.forEach((pg, pi) => pg.items.forEach(it => { if (String(it.s).trim() !== '') all.push({ ...it, s: String(it.s).trim(), pi, k: key(pi, it) }); }));
  all.sort((a, b) => a.k - b.k || a.x - b.x);

  // table header: Withdrawal/Debit + Deposit/Credit + Balance on (nearly) the same line
  const isDebitH = s => /^withdra|^debit|^dr\b/i.test(s), isCreditH = s => /^deposit|^credit|^cr\b/i.test(s), isBalH = s => /^balance|^closing/i.test(s);
  let header = null;
  for (const it of all) {
    if (!isDebitH(it.s)) continue;
    const near = all.filter(o => o.pi === it.pi && Math.abs(o.k - it.k) <= 16);
    const cr = near.find(o => isCreditH(o.s)), bl = near.find(o => isBalH(o.s));
    if (cr && bl) { header = { pi: it.pi, debit: it, credit: cr, balance: bl }; break; }
  }
  if (!header) return { error: 'no-header' };
  const headerBand = all.filter(o => o.pi === header.pi && o.k >= header.debit.k - 24 && o.k <= header.debit.k + 24);
  const bodyTopK = Math.max(...headerBand.map(o => o.k)) + 1;                       // everything after the header band
  const endItem = all.find(o => /end of statement/i.test(o.s));
  const endK = endItem ? endItem.k : Infinity;

  // page furniture (page numbers, running headers) lives in the top/bottom margins
  const inMargin = o => { const y = o.y; return y < 40 || y > (pages[o.pi].h || PAGE_H) - 20; };
  const body = all.filter(o => o.k >= bodyTopK && o.k < endK && !inMargin(o));
  if (!body.length) return { error: 'no-rows' };

  // repeated header bands on later pages
  const repeatedHeaderKs = new Set();
  for (const it of body) {
    if (!isDebitH(it.s) || it.pi === header.pi) continue;
    const near = body.filter(o => o.pi === it.pi && Math.abs(o.k - it.k) <= 16);
    if (near.some(o => isCreditH(o.s)) && near.some(o => isBalH(o.s))) near.forEach(o => repeatedHeaderKs.add(o));
  }
  const rowsItems = repeatedHeaderKs.size ? body.filter(o => !Array.from(repeatedHeaderKs).some(h => h.pi === o.pi && Math.abs(h.k - o.k) <= 24)) : body;

  const amountMinX = Math.min(header.debit.x, header.credit.x, header.balance.x) - 18;
  const amountItems = rowsItems.filter(o => o.x >= amountMinX && isNumFrag(o.s));
  const textItems = rowsItems.filter(o => !(o.x >= amountMinX && isNumFrag(o.s)));

  // amount columns by right edge
  const rights = cluster(amountItems.map(o => Math.round(o.x + o.w)), 5).filter(c => c.n >= 2);
  if (rights.length !== 3) return { error: 'amount-columns', found: rights.length };
  const roles = [{ role: 'debit', x: header.debit.x }, { role: 'credit', x: header.credit.x }, { role: 'balance', x: header.balance.x }].sort((a, b) => a.x - b.x);
  const amountCols = rights.map((c, i) => ({ role: roles[i].role, lo: c.lo - 6, hi: c.hi + 6 }));

  // block starts: serial numbers down the left edge, else the date column
  const xHist = cluster(textItems.map(o => Math.round(o.x)), 3).filter(c => c.n >= 3);
  const slX = xHist.length ? xHist[0].mean : null;
  let starts = slX == null ? [] : textItems.filter(o => /^\d{1,6}$/.test(o.s) && Math.abs(o.x - slX) <= 5);
  if (starts.length < 2) {
    const dateXs = cluster(textItems.filter(o => STRICT_DATE.test(o.s)).map(o => Math.round(o.x)), 3).sort((a, b) => b.n - a.n);
    if (!dateXs.length) return { error: 'no-rows' };
    starts = textItems.filter(o => STRICT_DATE.test(o.s) && Math.abs(o.x - dateXs[0].mean) <= 4);
  }
  starts.sort((a, b) => a.k - b.k);
  if (starts.length < 1) return { error: 'no-rows' };

  // text columns (left-aligned): big clusters of left edges
  const bigClusters = cluster(textItems.map(o => Math.round(o.x)), 3).filter(c => c.n >= Math.max(2, Math.round(starts.length * 0.4))).map(c => c.mean);
  const dateCol = bigClusters.find(cx => {
    const toks = textItems.filter(o => Math.abs(o.x - cx) <= 3 && STRICT_DATE.test(o.s));
    return toks.length >= Math.max(1, Math.round(starts.length * 0.6));
  });
  if (dateCol == null) return { error: 'no-date-column' };
  const remarksCandidates = bigClusters.filter(cx => cx < amountMinX - 10 && cx > dateCol);
  const remarksStart = remarksCandidates.length ? Math.max(...remarksCandidates) : dateCol + 40;
  const dateCols = bigClusters.filter(cx => cx <= dateCol + 60 && cx >= dateCol - 1);

  const blocks = starts.map((st, i) => ({ st, from: st.k - 2.5, to: i + 1 < starts.length ? starts[i + 1].k - 2.5 : Infinity, items: [] }));
  for (const o of rowsItems) {
    // items on the same line as a block start but to its left belong to that block too (serial no., ids)
    const b = blocks.find(bl => o.k >= bl.from && o.k < bl.to);
    if (b) b.items.push(o);
  }

  const aoa = [['Date', 'Narration', 'Ref', 'Debit', 'Credit', 'Balance']];
  for (const b of blocks) {
    const its = b.items.sort((p, q) => p.k - q.k || p.x - q.x);
    const dateTok = its.find(o => Math.abs(o.x - dateCol) <= 3 && STRICT_DATE.test(o.s));
    const narr = its.filter(o => o.x >= remarksStart - 3 && o.x < amountMinX && !(o.x >= amountMinX && isNumFrag(o.s))).map(o => o.s).join(' ');
    // anything between the date columns and the narration that isn't a known date/id column = cheque / reference
    const ref = its.filter(o => o.x > dateCol + 20 && o.x < remarksStart - 3 && !bigClusters.some(cx => cx > dateCol && Math.abs(o.x - cx) <= 3)).map(o => o.s).join(' ');
    const colText = role => {
      const col = amountCols.find(c => c.role === role);
      return its.filter(o => o.x >= amountMinX && isNumFrag(o.s) && (o.x + o.w) >= col.lo && (o.x + o.w) <= col.hi).map(o => o.s).join('');
    };
    aoa.push([dateTok ? dateTok.s : '', narr, ref, colText('debit'), colText('credit'), colText('balance')]);
  }
  return { aoa, rowCount: aoa.length - 1 };
}

// Name / account number / period printed above the table.
export function pdfStatementMeta(pages) {
  const lines = [];
  pages.slice(0, 1).forEach(pg => {
    const items = pg.items.filter(i => String(i.s).trim() !== '').slice().sort((a, b) => b.y - a.y || a.x - b.x);
    for (const it of items) {
      const l = lines[lines.length - 1];
      if (l && Math.abs(l.y - it.y) <= 2) l.items.push(it); else lines.push({ y: it.y, items: [it] });
    }
  });
  const textOfLines = lines.map(l => l.items.sort((a, b) => a.x - b.x).map(i => String(i.s).trim()).join(' '));
  const full = textOfLines.join('\n');
  const pick = re => { const m = full.match(re); return m ? m[1].trim() : ''; };
  return {
    name: pick(/Name:\s*([A-Z0-9 .&'-]{3,60}?)(?:\s+A\/C|\n|$)/i),
    account: pick(/A\/C\s*No:\s*([0-9Xx*]{6,24})/i),
    from: pick(/From\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+To/i),
    to: pick(/To\s+(\d{1,2}\/\d{1,2}\/\d{4})/i),
    bank: /icici/i.test(full) ? 'ICICI' : /hdfc/i.test(full) ? 'HDFC' : /state bank|sbi/i.test(full) ? 'SBI' : /axis/i.test(full) ? 'Axis' : /kotak/i.test(full) ? 'Kotak' : '',
  };
}

// Browser side: PDF bytes → pages of positioned text fragments (pdf.js is loaded on demand).
export async function readPdfPages(arrayBuffer) {
  const mod = await import('pdfjs-dist/legacy/build/pdf.js');
  const lib = mod.default || mod;
  const workerUrl = (await import('pdfjs-dist/legacy/build/pdf.worker.min.js?url')).default;
  lib.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await lib.getDocument({ data: new Uint8Array(arrayBuffer), isEvalSupported: false }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    pages.push({ h: page.view[3], items: tc.items.filter(i => 'str' in i).map(i => ({ s: i.str, x: i.transform[4], y: i.transform[5], w: i.width })) });
  }
  return pages;
}
