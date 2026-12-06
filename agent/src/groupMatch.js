// Finds the WhatsApp group a name in Settings means. Spelling differences that do not matter are ignored:
// capital letters, spaces and punctuation, "Dispatch" / "Despatch", and a trailing word "Group".
const key = s => String(s || '').toLowerCase().replace(/despatch/g, 'dispatch').replace(/[^a-z0-9ऀ-ॿ]+/g, '').replace(/group$/, '');
export function findGroup(list, name) {
  const n = key(name);
  if (!n) return { group: null, many: false };
  const exact = list.filter(g => key(g.subject) === n);
  if (exact.length) return { group: exact[0], many: false };
  const part = list.filter(g => key(g.subject).includes(n));
  return { group: part.length === 1 ? part[0] : null, many: part.length > 1 };
}
