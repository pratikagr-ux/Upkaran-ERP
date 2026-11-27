// Self-test for the bank-statement import logic (src/bankStatement.js).
//   node scripts/test-bank.mjs        (or: npm run test:bank)
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = await build({ entryPoints: [path.join(ROOT, 'src/bankStatement.js')], bundle: true, write: false, format: 'esm', platform: 'neutral' });
const B = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));
const pdfOut = await build({ entryPoints: [path.join(ROOT, 'src/pdfStatement.js')], bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['pdfjs-dist/*'] });
const PDF = await import('data:text/javascript;base64,' + Buffer.from(pdfOut.outputFiles[0].text).toString('base64'));

let passed = 0, failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? passed++ : failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`));
}

// ── cell parsers ─────────────────────────────────────────────────────────────
const serial = (y, m, d) => Date.UTC(y, m - 1, d) / 86400000 + 25569;
check('date: dd/mm/yyyy (day first)', B.parseDateCell('05/11/2026'), '2026-11-05');
check('date: unambiguous 13/05 stays day-first', B.parseDateCell('13/05/2026'), '2026-05-13');
check('date: 05/13/2026 is read as month-first', B.parseDateCell('05/13/2026'), '2026-05-13');
check('date: dd-Mon-yy', B.parseDateCell('05-Nov-26'), '2026-11-05');
check('date: "5 November 2026"', B.parseDateCell('5 November 2026'), '2026-11-05');
check('date: ISO', B.parseDateCell('2026-11-05'), '2026-11-05');
check('date: with time', B.parseDateCell('05/11/2026 14:30:12'), '2026-11-05');
check('date: excel serial', B.parseDateCell(serial(2026, 11, 5)), '2026-11-05');
check('date: Date object', B.parseDateCell(new Date(2026, 10, 5)), '2026-11-05');
check('date: dd.mm.yy', B.parseDateCell('05.11.26'), '2026-11-05');
check('date: junk / totals rejected', [B.parseDateCell('Total'), B.parseDateCell(''), B.parseDateCell('31/02/2026')], [null, null, null]);
check('amount: indian commas', B.parseAmount('1,25,000.50'), { n: 125000.5, tag: null });
check('amount: rupee + Dr suffix', B.parseAmount('₹ 5,000.00 Dr'), { n: 5000, tag: 'd' });
check('amount: bracket negative', B.parseAmount('(250.00)'), { n: -250, tag: null });
check('amount: blank / dash', [B.parseAmount(''), B.parseAmount('-'), B.parseAmount('  ')], [null, null, null]);
check('amount: plain number', B.parseAmount(1200), { n: 1200, tag: null });

// ── statement layouts ────────────────────────────────────────────────────────
const parse = text => {
  const aoa = B.parseCSV(text);
  const layout = B.detectLayout(aoa);
  if (!layout) return null;
  const rows = B.extractRows(aoa, layout);
  return { layout, ...B.orderAndCheck(rows) };
};
const brief = r => r.rows.map(x => [x.date, x.debit, x.credit]);

// HDFC-like: preamble, quoted amounts with commas, opening + totals rows
const hdfc = `Account Statement,,,,,,
Customer: UPKARAN,,,,,,
,,,,,,
Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance
01/11/26,OPENING BALANCE,,01/11/26,,,"1,00,000.00"
02/11/26,UPI-RAMESH TRADERS-9876@okhdfc-HDFC0001234-3000001,0000123456789,02/11/26,"25,000.00",,"75,000.00"
03/11/26,NEFT CR-SBIN0004-SHARMA STORES-N123456,SBIN12345,03/11/26,,"1,50,000.00","2,25,000.00"
03/11/26,CHQ PAID-MICR CLG-INV 55,000212,03/11/26,"10,000.00",,"2,15,000.00"
,TOTAL,,,"35,000.00","1,50,000.00",
`;
{
  const r = parse(hdfc);
  check('hdfc: header found after preamble (blank lines dropped)', r && r.layout.headerRow, 2);
  check('hdfc: 3 transactions (opening and totals skipped)', r && r.rows.length, 3);
  check('hdfc: amounts', r && brief(r), [['2026-11-02', 25000, 0], ['2026-11-03', 0, 150000], ['2026-11-03', 10000, 0]]);
  check('hdfc: balance check passes', r && [r.balanceChecked, r.balanceBad], [2, 0]);
  check('hdfc: ref captured', r && r.rows[0].ref, '0000123456789');
}
// ICICI-like: separate Transaction / Value date, Debit / Credit
const icici = `Transaction Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance
05-Nov-2026,05-Nov-2026,IMPS/ABC TRADERS/REF,12345,0.00,5500.00,15500.00
06-Nov-2026,06-Nov-2026,ATM WDL,99,2000.00,0.00,13500.00
`;
{
  const r = parse(icici);
  check('icici: layout columns', r && [r.layout.cols.date, r.layout.cols.desc, r.layout.cols.debit, r.layout.cols.credit], [0, 2, 4, 5]);
  check('icici: rows', r && brief(r), [['2026-11-05', 0, 5500], ['2026-11-06', 2000, 0]]);
}
// single Amount + Dr/Cr column, amounts like "1,200.00"
const single = `Date,Description,Amount,Dr/Cr,Balance
10/11/2026,PAYMENT TO VENDOR,"1,200.00",Dr,"8,800.00"
11/11/2026,RECEIPT,"500.00",Cr,"9,300.00"
`;
{
  const r = parse(single);
  check('single-amount: Dr/Cr column', r && brief(r), [['2026-11-10', 1200, 0], ['2026-11-11', 0, 500]]);
}
// amount with Dr/Cr suffix inside the cell
const suffix = `Date,Particulars,Amount,Balance
10/11/2026,TO VENDOR,1200.00 Dr,8800.00 Cr
12/11/2026,FROM CUSTOMER,700.00 Cr,9500.00 Cr
`;
{
  const r = parse(suffix);
  check('suffix: Dr/Cr inside the amount', r && brief(r), [['2026-11-10', 1200, 0], ['2026-11-12', 0, 700]]);
}
// newest-first statement is detected through the balance and returned oldest-first
const desc = `Date,Narration,Withdrawal,Deposit,Balance
12/11/2026,C,,300.00,1300.00
11/11/2026,B,200.00,,1000.00
10/11/2026,A,,1200.00,1200.00
`;
{
  const r = parse(desc);
  check('newest-first: detected', r && r.order, 'newest-first');
  check('newest-first: returned oldest-first', r && r.rows.map(x => x.desc), ['A', 'B', 'C']);
  check('newest-first: balance check clean', r && r.balanceBad, 0);
}
// a wrong column mapping shows up in the balance check
{
  const aoa = B.parseCSV(hdfc);
  const wrong = { headerRow: 3, cols: { date: 0, desc: 1, debit: 5, credit: 4, amount: -1, drcr: -1, balance: 6, ref: 2 } };
  const r = B.orderAndCheck(B.extractRows(aoa, wrong));
  check('balance check flags swapped debit/credit columns', r.balanceBad > 0, true);
}
// narration wrapped onto a continuation line
const wrapped = `Date,Narration,Debit,Credit
05/11/2026,UPI/PAYMENT TO VERY LONG NAME,500.00,
,CONTINUED HERE,,
06/11/2026,NEXT,,100.00
`;
{
  const r = parse(wrapped);
  check('wrapped narration is joined', r && r.rows[0].desc, 'UPI/PAYMENT TO VERY LONG NAME CONTINUED HERE');
  check('wrapped: two rows', r && r.rows.length, 2);
}
check('semicolon-delimited csv', B.parseCSV('Date;Narration;Debit;Credit\n01/11/2026;"A;B";5;').map(r => r.length), [4, 4]);
check('no recognisable header → null (manual mapping)', B.detectLayout(B.parseCSV('foo,bar,baz\n1,2,3\n4,5,6')), null);

// ── keys, duplicates, suggestions ────────────────────────────────────────────
const rows2 = B.assignKeys([
  { date: '2026-11-05', desc: 'UPI-RAMESH TRADERS-123', ref: '', debit: 5000, credit: 0 },
  { date: '2026-11-05', desc: 'UPI-RAMESH TRADERS-123', ref: '', debit: 5000, credit: 0 },
  { date: '2026-11-06', desc: 'NEFT-SHARMA', ref: '', debit: 0, credit: 900 },
], 'mm');
check('keys: identical lines get distinct, stable keys', rows2[0].key !== rows2[1].key && rows2[0].key.split('-')[0] === rows2[1].key.split('-')[0], true);
check('keys: same input → same keys', B.assignKeys([{ date: '2026-11-05', desc: 'UPI-RAMESH TRADERS-123', ref: '', debit: 5000, credit: 0 }], 'mm')[0].key, rows2[0].key);
{
  const txns = [
    { id: 'T1', type: 'payment', account: 'mm', date: '2026-11-05', amount: 5000, category: 'vendor', partyName: 'Ramesh Traders' },
    { id: 'T2', type: 'party_payment', account: 'mm', date: '2026-11-06', amount: 900, importKey: rows2[2].key },
    { id: 'T3', type: 'payment', account: 'upkaran', date: '2026-11-05', amount: 5000, category: 'rent' },
  ];
  const d = B.findDuplicates(rows2, 'mm', txns);
  check('dupes: one manual entry matches ONE of two identical lines', [!!d[rows2[0].key], !!d[rows2[1].key]], [true, false]);
  check('dupes: other account not matched', d[rows2[0].key].kind, 'existing');
  check('dupes: already-imported line recognised by key', d[rows2[2].key].kind, 'imported');
  const tr = [{ id: 'TT', type: 'transfer', account: 'upkaran', toAccount: 'mm', date: '2026-11-06', amount: 900 }];
  check('dupes: other side of a transfer is recognised', !!B.findDuplicates([rows2[2]], 'mm', tr)[rows2[2].key], true);
}
{
  const idx = B.buildHistoryIndex([{ id: 'H', type: 'payment', category: 'vendor', partyId: 'P9', partyName: 'Ramesh Traders', importDesc: 'UPI-RAMESH TRADERS-777-HDFC', createdAt: '2026-10-01' }]);
  const s = B.suggestFor({ desc: 'UPI-RAMESH TRADERS-888-ICICI' }, idx);
  check('suggest: same narration → same category and party', s && [s.cat, s.partyId], ['vendor', 'P9']);
  check('suggest: unknown narration → nothing', B.suggestFor({ desc: 'SOMETHING ELSE ENTIRELY' }, idx), null);
}

// ── building the records (must match what the Accounts form saves) ───────────
const cats = [
  { id: 'party_receipt', dir: 'in', party: 'customer' }, { id: 'other_receipt', dir: 'in', party: null },
  { id: 'vendor', dir: 'out', party: 'supplier' }, { id: 'transporter_payment', dir: 'out', party: 'transporter' },
  { id: 'rent', dir: 'out', party: null }, { id: 'transfer', dir: 'contra', party: null },
];
const parties = [{ id: 'C1', name: 'Sharma Stores' }, { id: 'S1', name: 'Ramesh Traders' }, { id: 'TR1', name: 'Fast Cargo' }];
let n = 0;
const ctx = { accountId: 'mm', cats, parties, uid: p => p + (++n), batchId: 'B1', nowIso: '2026-11-28T00:00:00Z' };
const R = (o) => ({ date: '2026-11-05', desc: 'NARR', ref: 'R1', key: 'k', note: 'n', ...o });
const bal = (acc, ...es) => es.flatMap(e => [e.txn]).reduce((s, t) => s + B.effectOn(t, acc), 0);
{
  const e = B.buildEntries(R({ credit: 900, debit: 0, cat: 'party_receipt', partyId: 'C1' }), ctx);
  check('customer receipt: party_payment txn + payment, + on account', [e.txn.type, e.txn.amount, e.txn.partyId, !!e.payment, !!e.supplierPayment, bal('mm', e)], ['party_payment', 900, 'C1', true, false, 900]);
  check('customer receipt: payment record mirrors the form', [e.payment.txnId === e.txn.id, e.payment.amount, e.payment.account, e.payment.partyName], [true, 900, 'mm', 'Sharma Stores']);
  check('import fields recorded for de-dup/undo/learning', [e.txn.importKey, e.txn.importBatch, e.txn.importDesc], ['k', 'B1', 'NARR']);
}
{
  const e = B.buildEntries(R({ debit: 5000, credit: 0, cat: 'vendor', partyId: 'S1' }), ctx);
  check('vendor payment: payment txn (+amount) + supplier payment, − on account', [e.txn.type, e.txn.category, e.txn.amount, !!e.supplierPayment, !!e.payment, bal('mm', e)], ['payment', 'vendor', 5000, true, false, -5000]);
}
{
  const e = B.buildEntries(R({ debit: 0, credit: 700, cat: 'vendor', partyId: 'S1' }), ctx);
  check('supplier refund (credit on a vendor category): negative amount, + on account', [e.txn.amount, e.supplierPayment.amount, bal('mm', e)], [-700, -700, 700]);
}
{
  const e = B.buildEntries(R({ debit: 1200, credit: 0, cat: 'rent', payee: 'Landlord' }), ctx);
  check('expense: payee kept, no party records', [e.txn.type, e.txn.category, e.txn.payee, !!e.payment || !!e.supplierPayment, bal('mm', e)], ['payment', 'rent', 'Landlord', false, -1200]);
}
{
  const e = B.buildEntries(R({ credit: 300, debit: 0, cat: 'other_receipt' }), ctx);
  check('other receipt: receipt txn with source', [e.txn.type, e.txn.source, bal('mm', e)], ['receipt', 'other', 300]);
}
{
  const out = B.buildEntries(R({ debit: 10000, credit: 0, cat: 'transfer', toAcc: 'upkaran' }), ctx);
  check('transfer out: mm → upkaran', [out.txn.account, out.txn.toAccount, out.txn.amount, B.effectOn(out.txn, 'mm'), B.effectOn(out.txn, 'upkaran')], ['mm', 'upkaran', 10000, -10000, 10000]);
  const inn = B.buildEntries(R({ debit: 0, credit: 4000, cat: 'transfer', toAcc: 'upkaran' }), ctx);
  check('transfer in: upkaran → mm', [inn.txn.account, inn.txn.toAccount, B.effectOn(inn.txn, 'mm')], ['upkaran', 'mm', 4000]);
}
check('missing category / party / account are rejected',
  [B.buildEntries(R({ credit: 5, debit: 0, cat: '' }), ctx).error, B.buildEntries(R({ credit: 5, debit: 0, cat: 'party_receipt', partyId: '' }), ctx).error, B.buildEntries(R({ debit: 5, credit: 0, cat: 'transfer', toAcc: 'mm' }), ctx).error].map(Boolean), [true, true, true]);
check('unique ids per record', (() => { const e = B.buildEntries(R({ credit: 9, debit: 0, cat: 'party_receipt', partyId: 'C1' }), ctx); return new Set([e.txn.id, e.payment.id]).size; })(), 2);

// ── PDF statements (layout of ICICI's "Detailed Statement": wrapped narration, wrapped amounts, wrapped value date) ──
{
  const W = s => s.length * 3.9;
  const put = (items, s, x, y, rightEdge) => items.push({ s, x: rightEdge != null ? rightEdge - W(s) : x, y, w: W(s) });
  // one transaction → pdf.js text fragments, as a bank prints them
  const txnItems = (r, y0) => {
    const items = [];
    const narrLines = r.narr, nLines = Math.max(narrLines.length, 3);
    put(items, String(r.sl), 90, y0); put(items, 'S' + r.sl + '000', 109, y0);
    put(items, r.date.slice(0, 8), 137, y0); put(items, r.date.slice(8), 137, y0 - 7);
    put(items, r.date, 175, y0); put(items, r.date.replace(/\/([A-Za-z]{3})\//, (m, mo) => '/' + ({ Nov: '11', Dec: '12' })[mo] + '/'), 224, y0); put(items, '12:16:28 PM', 224, y0 - 7);
    if (r.cheque) put(items, r.cheque, 273, y0);
    narrLines.forEach((l, i) => put(items, l, 322, y0 - 7 * i));
    for (const [txt, edge] of [[r.debit, 430], [r.credit, 467], [r.bal, 505]]) {
      if (!txt) continue;
      if (txt.length > 9) { const dot = txt.indexOf('.') + 1; put(items, txt.slice(0, dot), 0, y0, edge); put(items, txt.slice(dot), 0, y0 - 7, edge); } else put(items, txt, 0, y0, edge);
    }
    return { items, height: nLines * 7 + 12 };
  };
  const hdr = [];
  [['Sl', 94, 538], ['Tran', 113, 538], ['Value', 143, 538], ['Transaction', 175, 538], ['Transaction', 224, 538], ['Cheque no /', 273, 538], ['Transaction', 335, 538], ['Withdra', 397, 538], ['Deposit', 436, 538], ['Balance', 473, 538],
    ['No', 92, 530], ['Id', 118, 530], ['Date', 145, 530], ['Date', 189, 530], ['Posted', 234, 530], ['Ref No', 283, 530], ['Remarks', 340, 530], ['wal (Dr)', 397, 530], ['(Cr)', 443, 530], ['Date', 238, 522]]
    .forEach(([s, x, y]) => hdr.push({ s, x, y, w: W(s) }));
  const top = [{ s: 'Name:', x: 90, y: 757, w: 20 }, { s: 'SAMPLE TRADERS', x: 160, y: 757, w: 70 }, { s: 'A/C Branch:', x: 300, y: 757, w: 40 }, { s: 'SAMPLE BRANCH', x: 369, y: 757, w: 50 },
    { s: 'A/C No:', x: 90, y: 707, w: 25 }, { s: '123456789012', x: 160, y: 707, w: 45 }, { s: 'Transaction Period:', x: 90, y: 667, w: 60 }, { s: 'From 12/11/2026 To 28/11/2026', x: 160, y: 667, w: 110 }, { s: 'ICICI BANK LTD.', x: 369, y: 746, w: 60 },
    { s: 'Amount from:', x: 90, y: 601, w: 40 }, { s: 'Transaction type:', x: 90, y: 568, w: 60 }];
  const rowsData = [
    { sl: 1, date: '12/Nov/2026', narr: ['CASH PAID:K', 'SAMPLE PERSON', '12 SAMPLE ROAD -', 'TOWN'], debit: '1,50,000.00', credit: '', bal: '11,395.07', cheque: '438' },
    { sl: 2, date: '12/Nov/2026', narr: ['UPI/100000000001/', 'UPI', 'Pay/XXsmpl@bank//ICI'], debit: '600.00', credit: '', bal: '10,795.07' },
    { sl: 3, date: '13/Nov/2026', narr: ['NEFT-SHARMA STORES-N12', 'CR'], debit: '', credit: '1,25,000.00', bal: '1,35,795.07' },
    { sl: 4, date: '14/Nov/2026', narr: ['IMPS/RAMESH', 'TRADERS'], debit: '5,000.00', credit: '', bal: '1,30,795.07' },
  ];
  const mkPages = () => {
    const p0 = { h: 842, items: [...top, ...hdr] }, p1 = { h: 842, items: [{ s: 'Page 2 of 2', x: 502, y: 10, w: 40 }] };
    let y = 511;
    for (const r of rowsData.slice(0, 2)) { const t = txnItems(r, y); p0.items.push(...t.items); y -= t.height; }
    y = 770;
    for (const r of rowsData.slice(2)) { const t = txnItems(r, y); p1.items.push(...t.items); y -= t.height; }
    p1.items.push({ s: '----------End Of Statement----------', x: 238, y: y - 10, w: 130 });
    p1.items.push({ s: 'Legends: Withdrawal Deposit Balance', x: 90, y: y - 30, w: 150 });
    p0.items.push({ s: 'Page 1 of 2', x: 502, y: 10, w: 40 });
    return [p0, p1];
  };
  const pages = mkPages();
  const conv = PDF.pdfItemsToAoa(pages);
  check('pdf: transactions found across a page break', conv.rowCount, 4);
  check('pdf: wrapped amounts and narration are put back together', conv.aoa.slice(1).map(r => [r[0], r[3], r[4], r[5]]), [
    ['12/Nov/2026', '1,50,000.00', '', '11,395.07'], ['12/Nov/2026', '600.00', '', '10,795.07'], ['13/Nov/2026', '', '1,25,000.00', '1,35,795.07'], ['14/Nov/2026', '5,000.00', '', '1,30,795.07']]);
  check('pdf: narration lines joined, reference kept apart', [conv.aoa[1][1], conv.aoa[1][2]], ['CASH PAID:K SAMPLE PERSON 12 SAMPLE ROAD - TOWN', '438']);
  check('pdf: value-date fragments are NOT mistaken for the date', conv.aoa.slice(1).every(r => /\d{4}$/.test(r[0])), true);
  const layout = B.detectLayout(conv.aoa);
  const chk = B.orderAndCheck(B.extractRows(conv.aoa, layout));
  check('pdf: runs through the normal pipeline with a clean balance check', [chk.rows.length, chk.balanceChecked, chk.balanceBad], [4, 3, 0]);
  check('pdf: dates, debit and credit', chk.rows.map(r => [r.date, r.debit, r.credit]), [['2026-11-12', 150000, 0], ['2026-11-12', 600, 0], ['2026-11-13', 0, 125000], ['2026-11-14', 5000, 0]]);
  const meta = PDF.pdfStatementMeta(pages);
  check('pdf: statement name / account / period / bank', [meta.name, meta.account, meta.from, meta.to, meta.bank], ['SAMPLE TRADERS', '123456789012', '12/11/2026', '28/11/2026', 'ICICI']);
  check('pdf: no table → clear error', PDF.pdfItemsToAoa([{ h: 842, items: [{ s: 'Hello', x: 10, y: 800, w: 20 }] }]).error, 'no-header');
}

console.log(`\n${failed ? failed + ' FAILED' : 'ALL PASS'} (${passed} passed)`);
process.exit(failed ? 1 : 0);
