// The hard rules. Everything the agent sends passes through here first; none of it depends on the AI behaving.
// `st` is the agent's remembered state: { paused, optouts: [phone], log: [{ts, phone, kind, dir, mode}], lastOut: {phone: {payment, sales}} }
import { ist, daysBetween } from './time.js';

export function withinOutreachHours(now, cfg) {
  const t = ist(now);
  return cfg.daysOn.includes(t.dow) && t.hour >= cfg.hoursStart && t.hour < cfg.hoursEnd;
}
export function withinReplyHours(now, cfg) {
  const t = ist(now);
  return t.hour >= cfg.replyHoursStart && t.hour < cfg.replyHoursEnd;
}
// only messages WE start count towards the daily / hourly limits; replies to a customer (incl. product photos they asked for) don't
const sentOut = (st, mode) => st.log.filter(e => e.dir === 'out' && e.mode === mode && (e.kind === 'payment' || e.kind === 'sales') && e.status !== 'failed' && !e.test);   // test-customer messages never use up the real limits

// Can we START a conversation with this customer right now?
// the daily limit `n` days after the first sending day: rampStart for the first `rampHoldDays`, then + rampStep a day
export const rampLimit = (cfg, n) => Math.min(cfg.maxNewPerDay, cfg.rampStart + Math.max(0, n - (cfg.rampHoldDays || 0) + (cfg.rampHoldDays ? 1 : 0)) * cfg.rampStep);
// Daily limit: rampStart from the first sending day (held for `rampHoldDays`), then grows by rampStep per day, up to maxNewPerDay.
export function dailyLimit(cfg, st, now) {
  if (!st.firstOutreachYmd) return Math.min(cfg.rampStart, cfg.maxNewPerDay);
  return rampLimit(cfg, Math.max(0, daysBetween(st.firstOutreachYmd, ist(now).ymd)));
}

export const sentTodayCount = (cfg, st, now) => sentOut(st, cfg.mode).filter(e => ist(e.ts).ymd === ist(now).ymd).length;

// planning = building tomorrow's list: ignore pauses, hours and today's caps (they are checked again when the message is actually sent)
export function canSendOutreach({ cand, now, cfg, st, planning = false }) {
  if (cfg.mode === 'off') return { ok: false, reason: 'agent is off' };
  if (!planning && st.paused) return { ok: false, reason: 'paused by owner' };
  if (!planning && st.appPaused) return { ok: false, reason: 'paused from the app' };
  if (!cand.phone) return { ok: false, reason: 'no valid phone number' };
  if (cfg.ownerPhone && cand.phone === cfg.ownerPhone) return { ok: false, reason: 'owner number' };
  if (st.optouts.includes(cand.phone)) return { ok: false, reason: 'customer opted out' };
  if (cand.test) return { ok: true };                     // test customer: no hours, days, gaps or caps (pause and opt-out still apply)
  const mode = cfg.mode;
  const scheduled = !!cand.scheduled;                      // a WhatsApp you scheduled for this date: the per-customer gaps don't apply (hours and daily caps do)
  const out = sentOut(st, mode);
  const today = ist(now).ymd;
  if (!planning) {
    if (!withinOutreachHours(now, cfg)) return { ok: false, reason: 'outside business hours' };
    const todays = out.filter(e => ist(e.ts).ymd === today);
    if (todays.length >= dailyLimit(cfg, st, now)) return { ok: false, reason: 'daily limit reached' };
    if (out.filter(e => now - e.ts < 3600 * 1000).length >= cfg.maxPerHour) return { ok: false, reason: 'hourly limit reached' };
  }
  const last = (st.lastOut[cand.phone] || {})[cand.kind];
  // calendar items already follow the staged pace (15 days → weekly → every 2 days); the floor here is the fastest stage
  const gap = cand.kind === 'payment' ? (cand.planned ? Math.min(cfg.paymentGapDays, cfg.payFrequentGapDays ?? cfg.paymentGapDays) : cfg.paymentGapDays) : cand.photoNudge ? cfg.photoGapDays : cfg.salesGapDays;
  if (!scheduled && last && daysBetween(ist(last).ymd, today) < gap) return { ok: false, reason: `contacted ${cand.kind === 'payment' ? 'about payment' : 'about sales'} recently` };
  // never pitch a sale to someone we are chasing for money, and don't pile a sales message onto a payment one
  const lastAny = st.lastOut[cand.phone] || {};
  if (!scheduled && cand.kind === 'sales' && lastAny.payment && daysBetween(ist(lastAny.payment).ymd, today) < 14) return { ok: false, reason: 'payment follow-up in progress' };
  if (!scheduled && cand.kind === 'payment' && (st.unanswered?.[cand.phone] || 0) >= cfg.maxUnansweredPayment) return { ok: false, reason: 'no reply to several reminders — owner should call' };
  return { ok: true };
}

export function canReply({ phone, now, cfg, st, test = false }) {
  if (cfg.mode === 'off') return { ok: false, reason: 'agent is off' };
  if (cfg.pauseStopsReplies !== 0 && st.paused) return { ok: false, reason: 'paused by owner' };              // Settings → When paused: does a pause also stop the automatic replies
  if (cfg.pauseStopsReplies !== 0 && st.appPaused) return { ok: false, reason: 'paused from the app' };
  if (st.optouts.includes(phone)) return { ok: false, reason: 'customer opted out' };
  if (test) return { ok: true };
  if (!withinReplyHours(now, cfg)) return { ok: false, reason: 'outside reply hours' };
  const today = ist(now).ymd;
  const n = st.log.filter(e => e.dir === 'out' && e.phone === phone && e.kind === 'reply' && ist(e.ts).ymd === today).length;
  if (n >= cfg.maxRepliesPerCustomerPerDay) return { ok: false, reason: 'reply limit for this customer today' };
  return { ok: true };
}

// Random pause between messages so sends never look machine-regular.
export const nextGapMs = (cfg, rnd = Math.random) => Math.round((cfg.gapSecondsMin + rnd() * (cfg.gapSecondsMax - cfg.gapSecondsMin)) * 1000);

// ── message content checks ───────────────────────────────────────────────────────────────────────
const FORBIDDEN = /\b(discount|waive|waiver|concession|free of charge|court|legal|lawyer|police|fir|case file|threat|blacklist|interest|penalty|settle|settlement|loan|refund)\b|कोर्ट|पुलिस|वकील/i;
const URL_RE = /https?:\/\/|www\./i;
export function allowedAmounts(cand) {
  const set = new Set();
  const add = v => { if (v > 0) { set.add(Math.round(v)); set.add(Math.round(v * 100) / 100); } };
  add(cand.balance); add(cand.overdueAmount);
  for (const b of cand.bills || []) add(b.remaining);
  for (const r of cand.rates || []) add(r);                 // product rates on a sales message (from the ERP)
  return set;
}
// Any number written as an amount (₹/Rs prefix, or 3+ digits with commas) must be one we know. Dates/days are fine.
export function amountsIn(text) {
  const out = [];
  for (const m of text.matchAll(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)|([\d,]*\d,\d{3}(?:\.\d+)?)/gi)) {
    const v = parseFloat((m[1] || m[2]).replace(/,/g, ''));
    if (!isNaN(v)) out.push(v);
  }
  return out;
}
export function checkDraft(text, cand) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty message' };
  if (t.length > 700) return { ok: false, reason: 'message too long' };
  if (URL_RE.test(t)) return { ok: false, reason: 'contains a link' };
  if (FORBIDDEN.test(t)) return { ok: false, reason: 'contains a word we never send (discount/legal/…)' };
  if (cand) {
    const allowed = allowedAmounts(cand);
    for (const v of amountsIn(t)) {
      if (![...allowed].some(a => Math.abs(a - v) < 1)) return { ok: false, reason: `amount ${v} is not one of this customer's figures` };
    }
  } else if (amountsIn(t).length) return { ok: false, reason: 'contains an amount in a general reply' };
  return { ok: true };
}

// Words that always mean "stop writing to me" — handled in code, never left to the AI.
const STOP_RE = /\b(stop|unsubscribe|do not message|don'?t message|dont message|mat bhejo|message mat|band karo|band kar do|remove me|block)\b|मत भेजो|बंद करो/i;
export const isStopRequest = text => STOP_RE.test(String(text || ''));
// Anything the agent must never argue about: hand to the owner.
const ESCALATE_RE = /\b(wrong|galat|fraud|cheat|complaint|dispute|nahi liya|not received|did not receive|never ordered|already paid|paid already|pay kar diya|payment kar diya|bhej diya|transfer kar diya|cheque|legal|court|consumer|police|refund|return|damage|damaged|kharab|defect|rate|discount|gst|bill galat|mismatch|difference)\b|गलत|धोखा|शिकायत/i;
export const needsOwner = text => ESCALATE_RE.test(String(text || ''));

// Status posts: a daily cap and a gap between posts. Business hours apply only if "any time" is switched off in Settings.
export function canPostStatus({ now, cfg, st }) {
  if (cfg.mode === 'off') return { ok: false, reason: 'agent is off' };
  if (cfg.pauseStopsStatus === 1 && st.paused) return { ok: false, reason: 'paused by owner' };               // Settings → When paused: by default Status posts keep going while messages are paused
  if (cfg.pauseStopsStatus === 1 && st.appPaused) return { ok: false, reason: 'paused from the app' };
  if (!(cfg.maxPostsPerDay > 0)) return { ok: false, reason: 'status posts are turned off' };
  if (!cfg.statusAnyTime && !withinOutreachHours(now, cfg)) return { ok: false, reason: 'outside business hours' };
  const mine = (st.statusLog || []).filter(e => e.mode === cfg.mode);
  const today = ist(now).ymd;
  if (mine.filter(e => ist(e.ts).ymd === today).length >= cfg.maxPostsPerDay) return { ok: false, reason: 'daily post limit reached' };
  const last = mine.length ? Math.max(...mine.map(e => e.ts)) : 0;
  if (last && now - last < cfg.statusGapMinutes * 60000) return { ok: false, reason: 'too soon after the last post' };
  return { ok: true };
}
