// Pure merge helpers for cloud sync (no browser / Supabase access, so they can be
// unit-tested in plain Node — see scripts/test-sync.mjs).
//
// Why this exists: every list the app keeps (sales, purchases, items …) is saved
// to the cloud as ONE whole value. Before this, whichever device saved last simply
// replaced the cloud copy, so a device holding an older copy could wipe records
// another device had added (the "sales vanished" incident). Now a save is only
// accepted when the cloud copy is the one this device last saw; otherwise the two
// versions are merged record-by-record with a 3-way merge:
//
//     base   = the cloud copy this device last saw (before its own edits)
//     local  = this device's current copy (base + this device's edits)
//     remote = the cloud copy right now (base + other devices' edits)
//
// Result = remote + the edits this device made relative to base. Records added on
// either side survive; a record is only removed if the local device really deleted
// it (it was in base and is gone from local).

// Numeric fields merged by DELTA when both sides changed them (e.g. two devices each
// selling a few pieces of the same item): result = remote + (local − base).
const DELTA_FIELDS = new Set(['stock']);

export function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export function deepEqual(a, b) {
  if (a === b) return true;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// A list of records can be matched by `id` only if EVERY element has one.
function allHaveIds(arr) {
  return Array.isArray(arr) && arr.every(x => isPlainObject(x) && x.id != null);
}
function useIdsFor(...arrs) {
  return arrs.filter(a => Array.isArray(a)).every(allHaveIds);
}
function identity(x, byId) {
  return byId ? 'i:' + x.id : 'j:' + JSON.stringify(x);
}
function indexBy(arr, byId) {
  const m = new Map();
  if (!Array.isArray(arr)) return m;
  for (const x of arr) m.set(identity(x, byId), x);
  return m;
}

// Field-by-field 3-way merge of one record (or of a plain object used as a map).
export function mergeRecord(b, l, r) {
  if (deepEqual(l, r)) return r;
  if (!isPlainObject(l) || !isPlainObject(r)) return l;      // not mergeable per field → local edit wins
  if (b === undefined || !isPlainObject(b)) return r;        // same id added on both sides → keep the cloud one
  if (deepEqual(b, l)) return r;                              // local didn't touch it
  if (deepEqual(b, r)) return l;                              // cloud didn't touch it
  const out = { ...r };
  const fields = new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)]);
  for (const f of fields) {
    const bf = b[f], lf = l[f], rf = r[f];
    if (deepEqual(lf, rf)) continue;
    if (deepEqual(bf, lf)) continue;                          // only the cloud changed it → keep cloud's (already in out)
    if (deepEqual(bf, rf)) { if (lf === undefined) delete out[f]; else out[f] = lf; continue; }
    // both changed it differently
    if (DELTA_FIELDS.has(f) && typeof lf === 'number' && typeof rf === 'number' && typeof bf === 'number') {
      out[f] = rf + (lf - bf);
    } else if (lf === undefined) delete out[f];
    else out[f] = lf;                                         // local wins
  }
  return out;
}

function mergeArray3(base, local, remote) {
  const byId = useIdsFor(base, local, remote);
  const B = indexBy(base, byId), L = indexBy(local, byId), R = indexBy(remote, byId);
  const out = [];
  for (const rec of (remote || [])) {
    const id = identity(rec, byId);
    if (L.has(id)) {
      out.push(byId ? mergeRecord(B.get(id), L.get(id), rec) : rec);
    } else if (B.has(id)) {
      // in base, gone locally → this device deleted it. If the cloud ALSO edited it since,
      // keep it (never lose an edit someone else made).
      if (!deepEqual(B.get(id), rec)) out.push(rec);
    } else {
      out.push(rec);                                           // added elsewhere
    }
  }
  // Added locally, not in the cloud copy → newest-first convention: put in front.
  const added = [];
  for (const rec of (local || [])) {
    const id = identity(rec, byId);
    if (!R.has(id) && !B.has(id)) added.push(rec);
    // (in base but not in remote = the cloud deleted it; we don't resurrect it)
  }
  return [...added, ...out];
}

export function merge3(base, local, remote) {
  if (remote === undefined || remote === null) return local;
  if (local === undefined || local === null) return remote;
  if (deepEqual(remote, base)) return local;                   // nothing changed in the cloud → our copy wins
  if (deepEqual(local, base)) return remote;                   // we changed nothing → take the cloud copy
  if (Array.isArray(local) && Array.isArray(remote)) return mergeArray3(Array.isArray(base) ? base : [], local, remote);
  if (isPlainObject(local) && isPlainObject(remote)) return mergeRecord(isPlainObject(base) ? base : {}, local, remote);
  return local;                                                // scalars: our edit wins
}

// No known base (this device never saw the cloud copy of this key): ONLY ever add what
// the cloud lacks; never delete, never overwrite a record the cloud already has.
export function mergeAdditive(local, remote) {
  if (remote === undefined || remote === null) return local;
  if (local === undefined || local === null) return remote;
  if (Array.isArray(local) && Array.isArray(remote)) {
    const byId = useIdsFor(local, remote);
    const R = indexBy(remote, byId);
    const added = local.filter(x => !R.has(identity(x, byId)));
    return [...added, ...remote];
  }
  if (isPlainObject(local) && isPlainObject(remote)) return { ...local, ...remote };
  return remote;
}

// How many records a merge result drops compared with a reference copy.
export function recordsLost(reference, result) {
  if (!Array.isArray(reference) || !Array.isArray(result)) return { lost: 0, total: 0 };
  const byId = useIdsFor(reference, result);
  const res = indexBy(result, byId);
  let lost = 0;
  for (const x of reference) if (!res.has(identity(x, byId))) lost++;
  return { lost, total: reference.length };
}

// A save/merge that would remove a big share of a list is almost certainly a stale or
// empty copy, not a deliberate edit — refuse it.
export function shrinkRisk(reference, result) {
  const { lost, total } = recordsLost(reference, result);
  if (total >= 20 && lost >= 5 && lost > total * 0.2) {
    return { lost, total, reason: `this save would remove ${lost} of ${total} records` };
  }
  return null;
}

export function recordCount(v) {
  if (Array.isArray(v)) return v.length;
  if (isPlainObject(v)) return Object.keys(v).length;
  return null;
}

// Records present in `fromBackup` but not in `current` (used by "add back missing").
export function missingRecords(fromBackup, current) {
  if (!Array.isArray(fromBackup)) return [];
  const byId = useIdsFor(fromBackup, current);
  const C = indexBy(current, byId);
  return fromBackup.filter(x => !C.has(identity(x, byId)));
}
