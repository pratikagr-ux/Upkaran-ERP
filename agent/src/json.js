// JSON for the cloud. A message shortened in the middle of an emoji leaves half a character behind, and the database
// refuses the whole save ("Empty or invalid json") — so every string is made well-formed on the way out.
export const toJson = v => JSON.stringify(v, (k, x) => typeof x === 'string' ? x.toWellFormed() : x);
