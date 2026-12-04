// "Bill bhejiye": one PDF with every unpaid bill of the customer — date, items (where the ERP has them), bill amount,
// paid, pending, days since the bill — and the total pending. Made on the Mac from the same figures the ERP shows.
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

const rs = v => 'Rs. ' + Math.round(v || 0).toLocaleString('en-IN');      // the PDF's built-in font has no ₹ sign
const dmy = ymd => { const [y, m, d] = String(ymd).split('-'); return `${d}-${m}-${y}`; };
const clean = s => String(s || '').replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();

// bills: getPartyBills(party) rows; only those with something still pending are listed (oldest first).
export function billsPdf({ party, bills, balance, todayYmd, business = 'Upkaran' }) {
  const open = bills.filter(b => b.remaining > 0.5).sort((a, b) => a.date.localeCompare(b.date));
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const W = doc.internal.pageSize.getWidth();
  doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text(business, 40, 50);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.text('Pending bills statement', 40, 66);
  doc.text('Date: ' + dmy(todayYmd), W - 40, 50, { align: 'right' });
  doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.text(clean(party.name), 40, 92);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  if (party.city) doc.text(clean(party.city), 40, 106);
  autoTable(doc, {
    startY: 120,
    head: [['#', 'Bill date', 'Items', 'Bill amount', 'Paid', 'Pending', 'Days']],
    body: open.map((b, i) => [
      i + 1,
      b.date < '2000' ? 'Old balance' : dmy(b.date),
      b.date < '2000' ? 'Opening balance' : clean(Array.isArray(b.items) ? b.items.map(x => (x.customerName || x.itemName || '') + (x.qty ? ' x' + x.qty : '')).join(', ') : b.items) || 'Sale',
      rs(b.orig ?? b.total), rs((b.orig ?? b.total) - b.remaining), rs(b.remaining), b.date < '2000' ? '' : String(b.daysSince),
    ]),
    foot: [['', '', 'Total pending', '', '', rs(balance), '']],
    styles: { fontSize: 9, cellPadding: 4 }, headStyles: { fillColor: [37, 99, 235] }, footStyles: { fillColor: [243, 244, 246], textColor: 20, fontStyle: 'bold' },
    columnStyles: { 0: { cellWidth: 22 }, 1: { cellWidth: 62 }, 3: { halign: 'right', cellWidth: 68 }, 4: { halign: 'right', cellWidth: 68 }, 5: { halign: 'right', cellWidth: 68 }, 6: { halign: 'right', cellWidth: 34 } },
  });
  const y = (doc.lastAutoTable?.finalY || 140) + 24;
  doc.setFontSize(9); doc.setTextColor(90);
  doc.text('Payments are adjusted against the oldest bills first. Please let us know if anything does not match. - Pratik, ' + business, 40, y, { maxWidth: W - 80 });
  return { buf: Buffer.from(doc.output('arraybuffer')), count: open.length };
}
