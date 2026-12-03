// The agent's memory: what it sent, who opted out, what customers promised. One JSON file, written safely.
import fs from 'node:fs';
import path from 'node:path';

const fresh = () => ({ paused: false, appPaused: false, cloudCursor: 0, statusLog: [], optouts: [], log: [], lastOut: {}, unanswered: {}, convos: {}, notes: [], escalations: [], lastSummaryYmd: '' });

export function openState(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json'), outbox = path.join(dir, 'outbox.jsonl');
  let st = fresh();
  try { st = { ...fresh(), ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  const save = () => {
    st.log = st.log.slice(-5000);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, file);                           // never leaves a half-written file
  };
  const event = ev => {                                  // append-only audit trail you can read any time
    fs.appendFileSync(outbox, JSON.stringify({ at: new Date(ev.ts).toISOString(), ...ev }) + '\n');
  };
  return { st, save, event, dir };
}

export function pushConvo(st, phone, who, text, ts) {
  const c = (st.convos[phone] ||= []);
  c.push({ who, text, ts });
  if (c.length > 12) c.splice(0, c.length - 12);
}
