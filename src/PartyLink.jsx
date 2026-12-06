// A party name that opens the party page (the ledger) when clicked — used on the WhatsApp Agent screens.
import { useState } from 'react';
import { state } from './store.js';
import { C } from './constants.js';
import { PartyLedger } from './App.jsx';

export default function PartyLink({ id, name, phone, style, children }) {
  const [open, setOpen] = useState(null);
  const list = state.parties || [], last10 = String(phone || '').replace(/\D/g, '').slice(-10);
  const p = (id && list.find(x => x.id === id)) || (name && list.find(x => x.name === name)) || (last10.length === 10 && list.find(x => String(x.phone || '').replace(/\D/g, '').endsWith(last10)));
  const label = children !== undefined ? children : name;
  if (!p) return <b style={style}>{label}</b>;
  return <>
    <b onClick={e => { e.stopPropagation(); setOpen(p); }} title="Open the party page" style={{ cursor: 'pointer', color: C.blue, textDecoration: 'underline', textDecorationStyle: 'dotted', ...style }}>{label}</b>
    {open && <PartyLedger party={open} onClose={() => setOpen(null)} />}
  </>;
}
