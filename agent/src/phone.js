// Indian mobile numbers only: returns "91XXXXXXXXXX" or null.
export function normPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10 && /^[6-9]/.test(d)) return '91' + d;
  if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d[2])) return d;
  if (d.length === 11 && d.startsWith('0') && /^[6-9]/.test(d[1])) return '91' + d.slice(1);
  return null;
}
export const jidOf = phone => phone + '@s.whatsapp.net';
export const phoneOfJid = jid => String(jid || '').split('@')[0].split(':')[0];
