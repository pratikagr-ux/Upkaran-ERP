// India time helpers (the office clock may be anything; business hours are always IST).
const IST = 5.5 * 3600 * 1000;
export function ist(ms) {
  const d = new Date(ms + IST);
  return { ymd: d.toISOString().slice(0, 10), hour: d.getUTCHours(), minute: d.getUTCMinutes(), dow: d.getUTCDay() };
}
export const daysBetween = (aYmd, bYmd) => Math.round((Date.parse(bYmd + 'T00:00:00Z') - Date.parse(aYmd + 'T00:00:00Z')) / 86400000);
