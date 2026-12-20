// Payment screenshots from customers, filled in as payment records for you to check and approve.
import { useState } from 'react';
import { state, save, getCustomerBal } from './store.js';
import { ACCOUNTS, C, fmt, fmtD, uid } from './constants.js';
import { paymentDrafts, draftEntries } from './paymentProofs.mjs';
import { normPhone } from './agentRules.mjs';

const field = { border: `1px solid ${C.bdr}`, borderRadius: 7, padding: '6px 8px', fontSize: 13, fontFamily: 'inherit', background: '#fff', color: C.txt };
const small = { fontSize: 11, color: C.sub };

function Draft({ d, onApprove, onReject }) {
  const [amount, setAmount] = useState(d.amount ? String(d.amount) : '');
  const [account, setAccount] = useState(d.account);
  const [date, setDate] = useState(d.date);
  const amt = Number(amount) || 0, after = d.balance - amt, phone = normPhone(d.phone);
  return <div style={{ padding: '10px 0', borderTop: `1px solid ${C.bdr}` }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
      <b style={{ fontSize: 14, color: C.txt }}>{d.partyName}</b>
      <span style={small}>{d.media === 'document' ? 'PDF' : 'Screenshot'} sent {fmtD(d.date)}{d.ref ? ' · ref ' + d.ref : ''}{phone && <> · <a href={`https://wa.me/${phone}`} target="_blank" rel="noreferrer" style={{ color: C.blue }}>open chat</a></>}</span>
    </div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 }}>
      <input aria-label="Amount" type="number" inputMode="decimal" placeholder="Amount ₹" value={amount} onChange={e => setAmount(e.target.value)} style={{ ...field, width: 110, fontWeight: 700 }} />
      <select aria-label="Received in" value={account} onChange={e => setAccount(e.target.value)} style={field}>
        {ACCOUNTS.map(a => <option key={a.id} value={a.id}>{a.short}</option>)}
      </select>
      <input aria-label="Date" type="date" value={date} onChange={e => setDate(e.target.value)} style={field} />
      <button onClick={() => onApprove(d, { amount: amt, account, date })} disabled={!(amt > 0) || !date} style={{ ...field, border: 'none', background: amt > 0 && date ? C.green : C.bdr, color: '#fff', fontWeight: 800, cursor: amt > 0 && date ? 'pointer' : 'default' }}>Approve</button>
      <button onClick={() => onReject(d)} style={{ ...field, cursor: 'pointer', color: C.sub }}>Not a payment</button>
    </div>
    <div style={{ ...small, marginTop: 5 }}>
      Balance {fmt(d.balance)}{amt > 0 && <> → {after < -0.5 ? 'advance ' + fmt(-after) : fmt(after)} after this</>}
      {!d.accountSure && <span style={{ color: C.amber }}> · bank not shown on it, please check</span>}
    </div>
    {d.recent.length > 0 && <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>Already recorded from them: {d.recent.map(x => `${fmt(x.amount)} on ${fmtD(x.date)}`).join(', ')}. Approve only if this is a separate payment.</div>}
  </div>;
}

export function PaymentDrafts({ onDone }) {
  const [, redraw] = useState(0);
  const [more, setMore] = useState(false);
  const today = new Date(Date.now() + 19800000).toISOString().slice(0, 10);   // India date
  const { ready, other } = paymentDrafts(state, { today, balanceOf: getCustomerBal });
  if (!ready.length && !other.length) return null;
  const done = () => { redraw(n => n + 1); onDone?.(); };
  const mark = (id, status, extra) => { state.paymentProofs = state.paymentProofs.map(p => p.id === id ? { ...p, status, ...extra } : p); save.paymentProofs(); };
  const approve = (d, values) => {
    let n = 0;
    const { txn, payment } = draftEntries(d, values, { uid: p => uid(p) + '-' + (++n), nowIso: new Date().toISOString() });
    state.txns = [txn, ...state.txns]; save.txns();
    state.payments = [payment, ...state.payments]; save.payments();
    mark(d.id, 'approved', { txnId: txn.id });
    done();
  };
  const reject = d => { mark(d.id, 'rejected'); done(); };
  const link = { border: 'none', background: 'none', padding: '8px 0 0', color: C.blue, fontSize: 12, fontWeight: 700, cursor: 'pointer' };
  return <div style={{ border: `1px solid ${C.bdr}`, borderLeft: `4px solid ${C.green}`, borderRadius: 10, background: '#fff', padding: '12px 16px', marginBottom: 18 }}>
    <div style={{ fontSize: 14, fontWeight: 800, color: C.txt, marginBottom: ready.length ? 6 : 0 }}>💰 Payments to approve{ready.length > 0 && ` (${ready.length})`}</div>
    {ready.map(d => <Draft key={d.id} d={d} onApprove={approve} onReject={reject} />)}
    {other.length > 0 && <button onClick={() => setMore(m => !m)} aria-expanded={more} style={link}>{more ? 'Hide' : 'Show'} {other.length} photo{other.length === 1 ? '' : 's'} / PDF{other.length === 1 ? '' : 's'} with no amount read</button>}
    {more && other.map(d => <Draft key={d.id} d={d} onApprove={approve} onReject={reject} />)}
  </div>;
}
