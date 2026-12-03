// Puts a SAMPLE day on the app's Agent screen so you can see every part of it. Invented customers only; all rows are
// marked mode='demo'.   node src/demo-to-app.mjs         add the sample day
//                        node src/demo-to-app.mjs --clear  remove it again
import { loadConfig } from './config.js';
const c = loadConfig();
const H = { apikey: c.serviceKey, Authorization: `Bearer ${c.serviceKey}`, 'Content-Type': 'application/json' };
const api = async (method, p, body, prefer) => {
  const r = await fetch(c.supabaseUrl + '/rest/v1' + p, { method, headers: prefer ? { ...H, Prefer: prefer } : H, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p.split('?')[0]} → ${r.status} ${(await r.text()).slice(0, 200)}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
};
const user_id = c.ownerUserId || (await api('GET', '/kv_store?select=user_id&key=eq.data:parties&limit=1'))[0].user_id;

if (process.argv.includes('--clear')) {
  await api('DELETE', `/agent_events?user_id=eq.${user_id}&mode=eq.demo`, null, 'return=minimal');
  await api('DELETE', `/agent_notes?user_id=eq.${user_id}&party_id=like.DEMO*`, null, 'return=minimal');
  console.log('Sample day removed.'); process.exit(0);
}

const d = new Date(), at = (h, m) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).toISOString();
const A = { name: 'Demo Traders (sample)', phone: '910000000001', pid: 'DEMO1' }, B = { name: 'Sample Stores (demo)', phone: '910000000002', pid: 'DEMO2' }, Cc = { name: 'Example Enterprises (demo)', phone: '910000000003', pid: 'DEMO3' };
const pay = (x, amt, bills) => `Namaste Bhaiya \nApka *${amt}* outstanding balance hai.\nKripya payment ka dekhiyega \nAur naya order bhi bataiye\n\n*${x.name}*\n${bills}`;
const sig = '\n— Pratik, Upkaran';
const out = (x, h, m, kind, text, status = 'would-send') => ({ type: 'message', dir: 'out', kind, mode: 'demo', status, name: x.name, phone: x.phone, party_id: x.pid, text, at: at(h, m) });
const inn = (x, h, m, text) => ({ type: 'message', dir: 'in', mode: 'demo', name: x.name, phone: x.phone, party_id: x.pid, text, at: at(h, m) });
const rows = [
  out(A, 10, 0, 'payment', pay(A, '₹40,200', '• 1 Aug — ₹4,350 (125 din)\n• 18 Aug — ₹10,500 (108 din)\n• 3 Oct — ₹25,350 (62 din)')),
  out(B, 10, 2, 'payment', pay(B, '₹35,100', '• 17 Aug — ₹3,100 (109 din)\n• 28 Sept — ₹25,400 (67 din)\n• 30 Sept — ₹6,600 (65 din)')),
  out(Cc, 10, 5, 'payment', pay(Cc, '₹69,400', '• 1 Oct — ₹25,300 (64 din)\n• 5 Oct — ₹14,000 (60 din)\n• 13 Oct — ₹7,000 (52 din)')),
  inn(A, 12, 0, 'bhaiya kal tak kar dunga'),
  { type: 'promise', mode: 'demo', name: A.name, phone: A.phone, party_id: A.pid, text: 'kal tak kar dunga', note: '[DEMO] promise — no date, so it cannot be added to real Follow-ups', at: at(12, 0) },
  out(A, 12, 0, 'reply', 'Dhanyawad bhaiya 🙏 kal ko payment ka intezaar rahega.' + sig),
  inn(B, 12, 2, 'bill galat hai, maine pehle hi payment kar diya tha'),
  { type: 'escalation', mode: 'demo', name: B.name, phone: B.phone, party_id: B.pid, text: 'bill galat hai, maine pehle hi payment kar diya tha', note: '[DEMO] Customer says the bill is wrong / already paid — outstanding ₹35,100', intent: 'dispute', at: at(12, 2), done: false },
  out(B, 12, 2, 'reply', 'Dhanyawad bhaiya 🙏 Hum check karke aapko batate hain.' + sig),
  out({ ...B, name: 'You' , phone: '910000000000' }, 12, 2, 'owner', `⚠️ ${B.name} wrote:\n"bill galat hai, maine pehle hi payment kar diya tha"\n\nOutstanding: ₹35,100`),
  inn(Cc, 12, 4, 'stop'),
  out(Cc, 12, 4, 'reply', 'Theek hai bhaiya, aage se hum message nahi bhejenge. Dhanyawad 🙏' + sig),
  out({ name: 'You', phone: '910000000000', pid: null }, 19, 5, 'owner', '📋 Agent summary (SAMPLE DAY)\nPayment reminders: 3\nSales follow-ups: 0\nCustomer replies: 3\nPromises noted: 1\nNeed you: 1\n• Sample Stores (demo): bill galat hai'),
].map(r => ({ user_id, type: null, dir: null, kind: null, mode: 'demo', status: null, name: null, phone: null, party_id: null, text: null, note: null, intent: null, done: false, ...r }));
await api('POST', '/agent_events', rows, 'return=minimal');
await api('POST', '/agent_notes', [{ user_id, party_id: A.pid, name: A.name, response: '[DEMO] kal tak kar dunga', follow_up_date: null, status: 'new', at: at(12, 0) }], 'return=minimal');
console.log(`Sample day added: ${rows.length} activity lines, 1 promise, 1 waiting-for-you item. Open WhatsApp Agent in Upkaran and press Refresh.`);
