// The owner's daily books message: yesterday in numbers, then what does not tally (rules in ../../src/booksAudit.mjs).
const inr = v => (v < 0 ? '-₹' : '₹') + Math.abs(Math.round(v)).toLocaleString('en-IN');
const dmy = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

// erp: the loaded app logic; day: the business day to report; seen: finding ids already reported
export function booksMessage(erp, { day, today, seen = [], max = 8 }) {
  const opts = { accounts: erp.ACCOUNTS, ignored: erp.state.booksIgnored || [] };
  const r = erp.auditBooks(erp.state, { ...opts, today });
  const b = erp.businessBrief(erp.state, { ...opts, today: day });
  const known = new Set(seen);
  const fresh = r.findings.filter(f => !known.has(f.id));
  const d = b.today, lines = [
    `📒 *Books — ${dmy(day)}*`,
    `Sales ${inr(d.sales)} (${d.bills} bill${d.bills === 1 ? '' : 's'}) · received ${inr(d.received)} · paid suppliers ${inr(d.paid)} · business expenses ${inr(d.expenses)}`,
    `This month: sales ${inr(b.month.sales)} (last month same days ${inr(b.lastMonth.sales)}) · collected ${inr(b.month.received)} (${inr(b.lastMonth.received)}) · expenses ${inr(b.month.expenses)}`,
    b.accounts.map(a => `${a.short} ${inr(a.balance)}`).join(' · '),
    '',
  ];
  if (!r.findings.length) lines.push('✅ Everything tallies.');
  else {
    if (fresh.length) {
      lines.push(`⚠️ *New (${fresh.length})*`, ...fresh.slice(0, max).map(f => `• ${f.title}: ${f.detail}`));
      if (fresh.length > max) lines.push(`… and ${fresh.length - max} more`);
    } else lines.push('Nothing new since the last report.');
    lines.push('', `Open in total: ${r.errors} to fix, ${r.warnings} to check. Full list: ERP → Dashboard → Books check.`);
  }
  return { text: lines.join('\n'), ids: r.findings.map(f => f.id) };
}
