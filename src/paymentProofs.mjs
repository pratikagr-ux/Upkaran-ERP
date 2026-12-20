// Puts names on a bank statement's incoming lines from the payment screenshots parties sent on WhatsApp.
// Pure: the agent records each screenshot (data:paymentProofs), the statement importer calls matchProofs().
//   proof  { id, partyId, partyName, date: 'YYYY-MM-DD', amount|null, alts: [], refs: [], media }
// It only suggests; nothing is booked from a screenshot alone.

const day = ymd => Math.round(Date.parse(ymd + 'T00:00:00Z') / 86400000);
const flat = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const dmy = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const inr = v => '₹' + Number(v).toLocaleString('en-IN');

// UPI / IMPS / NEFT / RTGS reference numbers in the text read from a screenshot
export function refsFromText(text) {
  const t = String(text || '').toUpperCase();
  const out = new Set();
  for (const m of t.matchAll(/(?<![A-Z0-9])\d{12}(?![A-Z0-9])/g)) if (!/^91[6-9]/.test(m[0])) out.add(m[0]);   // 91xxxxxxxxxx is a phone number
  for (const m of t.matchAll(/(?<![A-Z0-9])[A-Z]{4}[A-Z]?\d{9,17}(?![A-Z0-9])/g)) if (!/^[A-Z]{4}0\d{6}$/.test(m[0])) out.add(m[0]);
  return [...out].slice(0, 8);
}

const sameAmount = (p, amt) => [p.amount, ...(p.alts || [])].some(n => n > 0 && Math.abs(n - amt) < 0.5);
const uniqueByParty = list => [...new Map(list.map(p => [p.partyId, p])).values()];

// rows: [{ key, date, desc, ref, credit }] → { [row.key]: { level, partyId?, partyName?, note, choices: [{partyId, partyName}] } }
//   level 'sure'   the reference number on the screenshot is in the bank line
//         'likely' one party sent a screenshot of that amount around that day
//         'pick'   more than one party could be it, or a party only sent a photo that day
export function matchProofs(rows, proofs) {
  const out = {}, used = new Set();
  const list = (proofs || []).filter(p => p && p.partyId && p.date);
  const owners = new Map();                                   // a number on two parties' screenshots is your own account, not a reference
  for (const p of list) for (const r of p.refs || []) (owners.get(r) || owners.set(r, new Set()).get(r)).add(p.partyId);
  const incoming = rows.filter(r => r.credit > 0);
  const near = (p, r, before, after) => { const d = day(p.date) - day(r.date); return d >= -before && d <= after; };

  for (const r of incoming) {
    const line = flat(r.desc) + ' ' + flat(r.ref);
    const hit = list.find(p => !used.has(p.id) && near(p, r, 5, 7) && (p.refs || []).some(x => owners.get(x).size === 1 && line.includes(flat(x))));
    if (!hit) continue;
    used.add(hit.id);
    out[r.key] = { level: 'sure', partyId: hit.partyId, partyName: hit.partyName, note: `Reference matches the screenshot sent ${dmy(hit.date)}`, choices: [] };
  }
  for (const r of incoming) {
    if (out[r.key]) continue;
    const hits = list.filter(p => !used.has(p.id) && near(p, r, 2, 3) && sameAmount(p, r.credit)).sort((a, b) => Math.abs(day(a.date) - day(r.date)) - Math.abs(day(b.date) - day(r.date)));
    const who = uniqueByParty(hits);
    if (who.length === 1) {
      used.add(hits[0].id);
      out[r.key] = { level: 'likely', partyId: who[0].partyId, partyName: who[0].partyName, note: `Sent a ${inr(r.credit)} screenshot on ${dmy(who[0].date)}`, choices: [] };
    } else if (who.length > 1) out[r.key] = { level: 'pick', note: `${inr(r.credit)} screenshots from`, choices: who.slice(0, 4).map(p => ({ partyId: p.partyId, partyName: p.partyName })) };
  }
  for (const r of incoming) {
    if (out[r.key]) continue;
    const who = uniqueByParty(list.filter(p => !used.has(p.id) && !(p.amount > 0) && near(p, r, 0, 1)));
    if (who.length) out[r.key] = { level: 'pick', note: 'Sent a photo around then (amount not read)', choices: who.slice(0, 4).map(p => ({ partyId: p.partyId, partyName: p.partyName })) };
  }
  return out;
}
