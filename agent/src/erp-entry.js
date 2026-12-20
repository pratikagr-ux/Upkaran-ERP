// Entry point bundled by scripts/build-core.mjs: the app's own business logic (the same functions the
// screens use), so the agent quotes exactly the balances and overdue days you see in Upkaran.
export {
  state, loadAll, getCustomerBal, getPartyBills, getSalesFollowupCandidates,
  applyTemplate, DEFAULT_TEMPLATES, parseResponse,
  PARTY_HISTORY, getBestRate, getPrevItems, getFifoSaleMarginMap, getItemCustomerName, getTopTransportersForCity,
} from '../../src/store.js';
export { today, ACCOUNTS } from '../../src/constants.js';
export { auditBooks, businessBrief } from '../../src/booksAudit.mjs';
