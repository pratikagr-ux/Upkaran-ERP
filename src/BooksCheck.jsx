// Dashboard card: what does not tally between bills, stock, money and party balances (rules in booksAudit.mjs).
import { useState } from 'react';
import { state, save } from './store.js';
import { ACCOUNTS, C } from './constants.js';
import { auditBooks, AREAS } from './booksAudit.mjs';

export function BooksCheck() {
  const [open, setOpen] = useState(false);
  const [, redraw] = useState(0);
  const ignored = state.booksIgnored || [];
  const today = new Date(Date.now() + 19800000).toISOString().slice(0, 10);   // India date
  const r = auditBooks(state, { today, accounts: ACCOUNTS, ignored });
  const fine = id => { state.booksIgnored = [...ignored, id]; save.booksIgnored(); redraw(n => n + 1); };
  const restore = () => { state.booksIgnored = []; save.booksIgnored(); redraw(n => n + 1); };
  const tone = r.errors ? C.red : r.warnings ? C.amber : C.green;
  const headline = r.errors || r.warnings ? [r.errors && `${r.errors} to fix`, r.warnings && `${r.warnings} to check`].filter(Boolean).join(' · ') : 'Everything tallies';
  const link = { border: 'none', background: 'none', padding: 0, color: C.blue, fontSize: 12, fontWeight: 700, cursor: 'pointer' };
  return <div style={{ border: `1px solid ${C.bdr}`, borderLeft: `4px solid ${tone}`, borderRadius: 10, background: '#fff', marginBottom: 18 }}>
    <button onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ display: 'flex', width: '100%', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '12px 16px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left' }}>
      <span style={{ fontSize: 14, fontWeight: 800, color: C.txt }}>📒 Books check <span style={{ marginLeft: 8, color: tone }}>{headline}</span></span>
      <span style={{ fontSize: 12, color: C.sub }}>{open ? 'Hide ▲' : 'Show ▼'}</span>
    </button>
    {open && <div style={{ padding: '0 16px 14px' }}>
      {Object.entries(AREAS).map(([area, label]) => {
        const rows = r.findings.filter(f => f.area === area);
        if (!rows.length) return null;
        return <div key={area} style={{ marginTop: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: C.sub, textTransform: 'uppercase', letterSpacing: .5 }}>{label}</div>
          {rows.map(f => <div key={f.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '8px 0', borderBottom: `1px solid ${C.bdr}` }}>
            <span style={{ color: f.severity === 'error' ? C.red : C.amber, fontSize: 12, fontWeight: 800, width: 44, flexShrink: 0 }}>{f.severity === 'error' ? 'Fix' : 'Check'}</span>
            <span style={{ flex: 1, fontSize: 13, color: C.txt }}><b>{f.title}.</b> {f.detail}</span>
            {f.severity === 'warn' && <button onClick={() => fine(f.id)} style={link}>It's fine</button>}
          </div>)}
        </div>;
      })}
      <div style={{ marginTop: 12, fontSize: 12, color: C.sub }}>
        Checked: {r.checks.map(c => `${c.checked} ${c.name.toLowerCase()}`).join(' · ')}.
        {ignored.length > 0 && <> <button onClick={restore} style={link}>Show the {ignored.length} marked as fine</button></>}
      </div>
    </div>}
  </div>;
}
