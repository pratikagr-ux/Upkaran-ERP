import 'dotenv/config';
const n = (v, d) => (v === undefined || v === '' || isNaN(+v) ? d : +v);
export function loadConfig(env = process.env) {
  return {
    // shadow = decide and log what WOULD be sent, never touch WhatsApp. live = send. off = do nothing.
    mode: ['live', 'shadow', 'off'].includes(env.MODE) ? env.MODE : 'shadow',
    ownerPhone: (env.OWNER_PHONE || '').replace(/\D/g, ''),          // gets escalations, daily summary, and can pause the agent
    // when it may start a conversation (India time). 0 = Sunday
    hoursStart: n(env.HOURS_START, 10), hoursEnd: n(env.HOURS_END, 18), daysOn: (env.DAYS_ON || '1,2,3,4,5,6').split(',').map(Number),
    // replies to a customer who wrote to us are allowed a little wider
    replyHoursStart: n(env.REPLY_HOURS_START, 9), replyHoursEnd: n(env.REPLY_HOURS_END, 21),
    maxNewPerDay: n(env.MAX_NEW_PER_DAY, 10), maxPerHour: n(env.MAX_PER_HOUR, 4),
    // a brand-new automated sender looks suspicious: start small and grow by `rampStep` each day up to maxNewPerDay
    rampStart: n(env.RAMP_START, 3), rampStep: n(env.RAMP_STEP, 1),
    gapSecondsMin: n(env.GAP_SECONDS_MIN, 90), gapSecondsMax: n(env.GAP_SECONDS_MAX, 240),
    salesEvery: n(env.SALES_EVERY, 4),                      // every 4th new conversation is a sales check-in (when one is eligible); 0 = payment first, sales last
    statusAnyTime: n(env.STATUS_ANY_TIME, 1), maxPostsPerDay: n(env.MAX_POSTS_PER_DAY, 10), statusGapMinutes: n(env.STATUS_GAP_MINUTES, 30),     // Status posts: 0 per day turns them off
    dayPlan: env.DAY_PLAN !== '0',                           // 1 = build a daily list you approve; 0 = old behaviour (send straight from the ranked list)
    listReadyHour: n(env.LIST_READY_HOUR, 18), autoApproveNext: n(env.AUTO_APPROVE_NEXT, 1), sendRefreshMinutes: n(env.SEND_REFRESH_MINUTES, 15),
    paymentGapDays: n(env.PAYMENT_GAP_DAYS, 15), salesGapDays: n(env.SALES_GAP_DAYS, 21), salesCycleDays: n(env.SALES_CYCLE_DAYS, 30),
    maxUnansweredPayment: n(env.MAX_UNANSWERED_PAYMENT, 6),    // after this many unanswered reminders, hand over to the owner
    // payment reminders speed up as the oldest unpaid bill gets older (days since invoice); never within N days of a payment
    payWeeklyFromDays: n(env.PAY_WEEKLY_FROM_DAYS, 60), payWeeklyGapDays: n(env.PAY_WEEKLY_GAP_DAYS, 7),
    payFrequentFromDays: n(env.PAY_FREQUENT_FROM_DAYS, 90), payFrequentGapDays: n(env.PAY_FREQUENT_GAP_DAYS, 2),
    afterPaymentDays: n(env.AFTER_PAYMENT_DAYS, 15), chatQuietDays: n(env.CHAT_QUIET_DAYS, 3),
    thankYou: n(env.THANK_YOU, 1), goodPayerSlow: n(env.GOOD_PAYER_SLOW, 1), monthlyStatement: n(env.MONTHLY_STATEMENT, 1),
    minBalance: n(env.MIN_BALANCE, 500),
    maxRepliesPerCustomerPerDay: n(env.MAX_REPLIES_PER_CUSTOMER_PER_DAY, 6),
    model: env.CLAUDE_MODEL || 'claude-sonnet-5-5',
    apiKey: env.ANTHROPIC_API_KEY || '',
    supabaseUrl: env.SUPABASE_URL || '', serviceKey: env.SUPABASE_SERVICE_ROLE_KEY || '', ownerUserId: env.OWNER_USER_ID || '',
    exportFile: env.ERP_EXPORT_FILE || '',                      // for testing: read a downloaded backup instead of the cloud
    refreshMinutes: n(env.REFRESH_MINUTES, 120),
    instructionsFile: env.INSTRUCTIONS_FILE || new URL('../instructions.md', import.meta.url).pathname,   // your own notes for the AI, plain text
    stateDir: env.STATE_DIR || new URL('../state/', import.meta.url).pathname,
  };
}
