// ─────────────────────────────────────────────────────────────────────────────
// Upkaran ERP v2.0 — Main application
// All components in one file for Claude Code to extend/split further.
// Data is imported from src/data/ — no more baked-in seed data.
// Storage uses localStorage via src/db.js (same API as artifact window.storage).
// ─────────────────────────────────────────────────────────────────────────────

import { Fragment, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
import { C, fmt, fmtL, fmtD, today, uid, ROUTES, ACCOUNTS, ACC_MAP, TXN_CATEGORIES, HISTORICAL_EXPENSES, TAG_COLORS, APP_VERSION, PAYEE_ITEM_DEFAULTS } from './constants.js';
import { DB } from './db.js';
import { BooksCheck } from './BooksCheck.jsx';
import { PaymentDrafts } from './PaymentDrafts.jsx';
import { startBackups, runBackup, listBackups, loadBackup, compareWithCurrent, restoreMissing, restoreReplace, downloadBackupFile, downloadLocalCopy, labelFor } from './backup.js';
import { supabase } from './supabaseClient.js';
import SourcingModule from './Sourcing.jsx';
import AgentModule from './AgentScreen.jsx';
import AppLockPanel from './lock/AppLockPanel.jsx';
import { useLockEnabled, lockNow } from './lock/lockStore.js';
import BankImportModal from './BankImport.jsx';
import { parseOrderText, qtyRateFor } from './orderText.mjs';
import { state, save, loadAll, updatePartyPhone, getBestRate, gPS, getPrevItems, parseQty, parseResponse, getAccBal, getSupplierBal, getCustomerBal, getPartyNetBal, getPartyBills, getSupplierBills, getBestPurchRate, getAllCustomerMetrics, getAllVendorMetrics, getExpenseReport, setCategoryBiz, getCategorySubLedger, getAllItemRows, getItemMetrics, getAllItemMetrics, getExpectedStockMap, getReservedStockMap, getFifoStockMap, getItemLandingCost, getFifoSaleMarginMap, getFifoSaleCosts, getFifoProfitInRange, getExpensesInRange, hideFromDashboardOOS, unhideFromDashboardOOS, getReorderItems, setReorderLevel, getSaleProfitAnalysis, getItemMarginByParty, getProfitBreakdownInRange, getCustomerProfitSummary, getRecentModeSaleRate, getMonthlyBI, getMonthlyBIByCategory, getSalesProfitByCategory, getPnL, getBalanceSheet, getRepairExpenseTotal, splitPosNegItems, recordCityTransport, getTopTransportersForCity, getAllTransporterNames, subscribeLive, isExternalNotify, getItemCustomerName, setItemCustomerName, PARTY_INVOICES, PARTY_HISTORY, SUPPLIER_HISTORY, ACCOUNT_OB, ACCOUNT_HISTORY, applyTemplate, DEFAULT_TEMPLATES, describeOrder, getSalesFollowupCandidates, hideSalesFollowup, unhideSalesFollowup, getLastSupplierForItem, hideCategoryFromAnalytics, unhideCategoryFromAnalytics } from './store.js';

// ── CONVENIENT ALIASES (same pattern as monolith) ─────────────────────────────
const _p  = () => state.parties;
const _i  = () => state.items;
const _s  = () => state.sales;
const _py = () => state.payments;
const _t  = () => state.txns;
const _fu = () => state.followups;

// ── TEAM / ROLES ───────────────────────────────────────────────────────────────
// Simple 2-role model: 'owner' (full access) vs 'staff' (can enter sales,
// purchases, dispatch, payments; cannot see purchase cost/margin, cannot
// open Accounts/Reports/Insights, cannot edit/delete past entries).
// state.users is a persisted, synced array of {id,email,role,createdAt}
// keyed by the signed-in Supabase auth email (state.currentUserEmail, set
// once at boot in App() — see bootAfterAuth — never itself persisted).
// A brand-new install has an empty state.users, so EVERY signed-in account
// is implicitly 'owner' until the Owner opens Team and the very first
// bootstrap row is written (see ensureOwnerBootstrap, called once at boot)
// — after that, any email not found in state.users defaults to 'staff'
// (least-privilege), not 'owner', so a staff account created afterwards by
// adding only their email is safely restricted by default.
function computeRole() {
  const email = (state.currentUserEmail || '').toLowerCase();
  if (!state.users || state.users.length === 0) return 'owner';
  const u = state.users.find(x => (x.email || '').toLowerCase() === email);
  return u ? u.role : 'staff';
}
// Data-entry forms that currently hold unsaved work register here (see useUnsavedGuard). While any
// does, a change that arrives from another tab/device must not remount the screen — that would wipe
// the sale/purchase/entry being typed. See the live-refresh effect in App().
const unsavedForms = new Set();
// A cross-tab change that arrived while something was open/unsaved: the screen is refreshed once the last
// such form/pop-up is closed, so lists don't stay stale (nothing is lost by then — it was all saved or closed).
let refreshWhenFormsClear = false;
let onFormsCleared = null;
function releaseUnsaved(id) {
  unsavedForms.delete(id);
  if (unsavedForms.size === 0 && refreshWhenFormsClear) { refreshWhenFormsClear = false; onFormsCleared && onFormsCleared(); }
}
function useUnsavedGuard(dirty) {
  const idRef = useRef({});
  useEffect(() => {
    if (dirty) unsavedForms.add(idRef.current); else releaseUnsaved(idRef.current);
    return () => { releaseUnsaved(idRef.current); };
  }, [dirty]);
}
// Re-renders the calling component on every live update; add the returned number to the deps of
// any useMemo that reads shared data (stock, purchases …) so it recomputes when another tab saves.
function useLiveVersion() {
  const [v, setV] = useState(0);
  useEffect(() => subscribeLive(() => setV(x => x + 1)), []);
  return v;
}
function useRole() {
  const [, setTick] = useState(0);
  useEffect(() => subscribeLive(() => setTick(t => t + 1)), []);
  return computeRole();
}
// Called once per boot, right after the signed-in email is known — writes
// the first-ever users row so this email never falls through to the
// not-found "staff" default once other staff rows exist later.
function ensureOwnerBootstrap(email) {
  if (!email || (state.users && state.users.length > 0)) return;
  state.users = [{ id: uid('USR'), email, role: 'owner', createdAt: new Date().toISOString() }];
  save.users();
}
// Shared guard for destructive/past-entry actions (delete sale/purchase/
// return, etc.) — staff are blocked, with a toast explaining why, rather
// than the button silently doing nothing or being removed entirely (removal
// would need every call site restyled; this is the smallest-diff approach).
function requireOwner(toast) {
  if (computeRole() === 'owner') return true;
  toast?.('Owners only — ask an owner to do this', 'error');
  return false;
}

// Remembers the last value typed into a data-entry field (device-local) so the next entry
// starts from it — survives saves, screen remounts and reloads. sameDayOnly: a remembered
// DATE is only reused today, so a back-dated session never leaks into tomorrow's entries.
function lastUsed(key, fallback, { sameDayOnly = false } = {}) {
  try {
    const o = JSON.parse(localStorage.getItem('ui:last:' + key) || 'null');
    if (!o || o.v == null || o.v === '') return fallback;
    if (sameDayOnly && o.day !== today()) return fallback;
    return o.v;
  } catch { return fallback; }
}
function rememberLast(key, v) {
  if (v == null || v === '') return;
  try { localStorage.setItem('ui:last:' + key, JSON.stringify({ v, day: today() })); } catch {}
}

// delta>0 = stock in (purchase/return), delta<0 = stock out (sale)
function adjustStock(itemId, delta) {
  if (!itemId || !delta) return;
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  state.items = state.items.map(x => x.id === itemId ? { ...x, stock: (x.stock||0) + delta } : x);
  save.items();
}

// Folds a duplicate party record into another — every in-app sale, payment,
// and follow-up gets re-pointed to the target's id, the opening balances add
// up, a blank phone is backfilled from the source, and the source's name is
// remembered on the target (mergedNames) so getPartyBills keeps pulling its
// historical invoices in too. The source record is then dropped from
// state.parties entirely — with everything re-pointed first, nothing is left
// referencing it, and removing it (rather than just hiding it) means every
// existing party picker/list across the app already excludes it for free.
function mergeParties(sourceId, targetId) {
  if (!sourceId || !targetId || sourceId === targetId) return;
  const source = state.parties.find(p => p.id === sourceId);
  const target = state.parties.find(p => p.id === targetId);
  if (!source || !target) return;

  state.sales = state.sales.map(s => s.partyId === sourceId ? { ...s, partyId: targetId, partyName: target.name } : s);
  save.sales();
  state.payments = state.payments.map(p => p.partyId === sourceId ? { ...p, partyId: targetId, partyName: target.name } : p);
  save.payments();
  state.followups = state.followups.map(f => f.partyId === sourceId ? { ...f, partyId: targetId } : f);
  save.followups();

  state.parties = state.parties
    .map(p => p.id === targetId ? {
      ...p,
      ob: (p.ob||0) + (source.ob||0),
      phone: p.phone || source.phone || '',
      mergedNames: [...new Set([...(p.mergedNames||[]), source.name, ...(source.mergedNames||[])])],
    } : p)
    .filter(p => p.id !== sourceId);
  save.parties();
}

// Folds a duplicate item into another — same pattern as mergeParties. Every
// sale/purchase line referencing the source itemId gets re-pointed, the
// stock/damaged/repaired counts add up, and the source's names are
// remembered on the target (mergedNames) so getItemMetrics keeps attributing
// historical (pre-app, name-matched) sales/purchase rows filed under the old
// name. The source item is then dropped from state.items entirely, so it
// disappears from every item picker across the app without needing to touch
// each one individually.
function mergeItems(sourceId, targetId) {
  if (!sourceId || !targetId || sourceId === targetId) return;
  const source = state.items.find(x => x.id === sourceId);
  const target = state.items.find(x => x.id === targetId);
  if (!source || !target) return;

  state.sales = state.sales.map(s => ({ ...s, items: (s.items||[]).map(l => l.itemId === sourceId ? { ...l, itemId: targetId } : l) }));
  save.sales();
  state.purchases = state.purchases.map(p => ({ ...p, items: (p.items||[]).map(l => l.itemId === sourceId ? { ...l, itemId: targetId } : l) }));
  save.purchases();

  const sourceNames = [source.internal, source.name, source.customer].filter(Boolean);
  state.items = state.items
    .map(x => x.id === targetId ? {
      ...x,
      stock: (x.stock||0) + (source.stock||0),
      damaged: (x.damaged||0) + (source.damaged||0),
      repaired: (x.repaired||0) + (source.repaired||0),
      mergedNames: [...new Set([...(x.mergedNames||[]), ...sourceNames, ...(source.mergedNames||[])])],
      // A discontinued duplicate is often exactly WHY the other side has 0
      // stock in the first place, and the merge picker now allows either
      // side to be the target — so if either predecessor was still active,
      // the merged result should be too, instead of silently vanishing into
      // the Discontinued tab just because the discontinued one happened to
      // be picked as the target.
      active: x.active !== false || source.active !== false,
    } : x)
    .filter(x => x.id !== sourceId);
  save.items();
}

// Shared audit-log writer for every single-item stock movement that isn't a
// sale/purchase/item-to-item transfer — damaged/repaired moves and
// corrections below previously mutated item.stock with NO trace left behind
// anywhere (no date, no qty, nothing), which is exactly what let the Item
// Ledger's running-balance column drift silently: that column is computed by
// walking every known dated row and reconciling to the item's current stock,
// and an invisible mutation has no row to walk, so its effect either got
// smeared backward across the entire historical ledger (corrupting every
// older balance) or showed up as an unexplained gap with no record of why.
// Logging these from here on (reusing state.stockAdjustments, same table
// moveItemStock already audits to, distinguished by `type`) means every
// future movement of this kind becomes a dated, visible ledger row — see
// ItemDetail's transferRows below, which now reads these back in.
// Bucket-movement types (same item, moving between fresh/damaged/repaired
// pools, as opposed to moveItemStock's inter-item transfer) previously left
// fromItemId/toItemId/fromItemName/toItemName hardcoded to null/'' no matter
// what was passed in — StockAdjustmentLog's "From Item"/"To Item" columns
// then rendered as bare dashes with no indication anything useful even
// happened to the named item. Fixed by describing which bucket the same
// item moved from/to for each known type, so the log row reads e.g.
// "Item X (Fresh) → Item X (Damaged)" instead of "— → —".
const BUCKET_LABELS = {
  toDamaged: { from: 'Fresh', to: 'Damaged' },
  shiftToFresh: { from: 'Repaired', to: 'Fresh' },
  correction: { from: 'Damaged', to: 'Fresh' },
};
function logStockAdjustment({itemId, itemName, qty, type, note}) {
  const buckets = BUCKET_LABELS[type];
  const entry = {
    id: uid('ADJ'), date: today(), type, itemId, itemName: itemName||'',
    fromItemId: itemId, toItemId: itemId,
    fromItemName: buckets ? `${itemName||''} (${buckets.from})` : '',
    toItemName: buckets ? `${itemName||''} (${buckets.to})` : '',
    qty, reason: note||'', createdAt: new Date().toISOString(),
  };
  state.stockAdjustments = [entry, ...state.stockAdjustments];
  save.stockAdjustments();
}

// Relocates a quantity of sellable stock from one item to another, unlike
// mergeItems: neither item is touched otherwise — no history reassignment, no
// mergedNames, and the source item is never deleted. For cases where two
// items are genuinely distinct SKUs and a purchase/count was simply logged
// under the wrong one, so only the stock number itself needs to move.
// `reason` is required and persisted to state.stockAdjustments as an audit
// trail — this is the only thing that makes an otherwise-silent stock
// transfer explainable later (who/when is implicit in date; why is the
// reason text the user types in MoveStockModal).
function moveItemStock(sourceId, targetId, qty, reason) {
  if (!sourceId || !targetId || sourceId === targetId || !qty || qty <= 0) return;
  const source = state.items.find(x => x.id === sourceId);
  const target = state.items.find(x => x.id === targetId);
  if (!source || !target) return;
  const move = Math.min(qty, source.stock||0);
  if (move <= 0) return;
  state.items = state.items.map(x => {
    if (x.id === sourceId) return { ...x, stock: (x.stock||0) - move };
    if (x.id === targetId) return { ...x, stock: (x.stock||0) + move };
    return x;
  });
  save.items();
  const entry = {
    id: uid('ADJ'), date: today(), type: 'itemTransfer', fromItemId: sourceId, toItemId: targetId,
    fromItemName: source.internal||source.customer||source.name||'', toItemName: target.internal||target.customer||target.name||'',
    qty: move, reason: (reason||'').trim(), createdAt: new Date().toISOString(),
  };
  state.stockAdjustments = [entry, ...state.stockAdjustments];
  save.stockAdjustments();
}

// Physical-count reconciliation: the user counts actual shelf stock for an
// item and enters it here against the book qty the app currently shows.
// Any mismatch is logged with a profit/loss `value` (diff × purchase rate)
// that flows straight into getPnL()'s netProfit — a shortfall (physical <
// book) is a loss, an excess (physical > book) is a profit, exactly as
// described: "lost items will lead to loss, and excess will lead to
// profit." Unlike moveItemStock this touches only one item — there's no
// second item on the other side of a reconciliation, just a correction
// against reality.
function reconcileItemStock(itemId, physicalQty, notes) {
  const item = state.items.find(x => x.id === itemId);
  if (!item || physicalQty == null || physicalQty < 0) return;
  const bookQty = item.stock || 0;
  const diff = physicalQty - bookQty;
  // Previously bailed out silently when diff===0 (physical count confirmed
  // the book qty, e.g. both genuinely 0) — from the UI that looked exactly
  // like "nothing happened, didn't save" with zero feedback. A zero-diff
  // count is still a real, useful audit entry ("checked on this date,
  // confirmed correct"), so it's logged too now, same as any other count.
  state.items = state.items.map(x => x.id === itemId ? { ...x, stock: physicalQty } : x);
  save.items();
  const rate = item.purchRaw ?? item.purch ?? 0;
  const entry = {
    id: uid('REC'), date: today(), itemId, itemName: item.internal||item.customer||item.name||'',
    bookQty, physicalQty, diff, value: Math.round(diff * rate), notes: (notes||'').trim(),
    createdAt: new Date().toISOString(),
  };
  state.stockReconciliations = [entry, ...state.stockReconciliations];
  save.stockReconciliations();
}

// ── PURCHASE ORDER STATUS (Dashboard order-status board, linked backorder) ──
// A purchase's `status` ('ordered'|'dispatched'|'received') is new, tracked
// alongside the pre-existing `receivedDate` (kept exactly as-is — markReceived
// in PurchLog still sets it the same way it always did; it now also stamps
// status:'received' for consistency). Purchases created before this feature
// shipped have no `status` field at all, so getPurchaseStatus treats missing
// status as 'ordered' whenever there's no receivedDate yet — the natural
// default for "booked but nothing else recorded".
function getPurchaseStatus(p) {
  if (p.receivedDate) return 'received';
  return p.status || 'ordered';
}
function markPurchaseOrdered(id) {
  state.purchases = state.purchases.map(p => p.id===id ? { ...p, status:'ordered', expectedDate:null } : p);
  save.purchases();
}
// Dispatched date is the purchase's own booking date (p.bookedDate/p.date —
// already entered when the purchase was recorded), not "today" — by the time
// someone clicks "Mark Dispatched" in the app it's often days after the
// supplier actually dispatched, and the booking date is the accurate record
// of when that happened, not whenever this button got clicked. The date the
// user types in the "Mark Dispatched" flow is the separate, forward-looking
// "expected (arrival)" date.
function markPurchaseDispatched(id, expectedDate) {
  state.purchases = state.purchases.map(p => p.id===id ? { ...p, status:'dispatched', dispatchedOn: p.dispatchedOn||p.bookedDate||p.date||today(), expectedDate: expectedDate||p.expectedDate||'' } : p);
  save.purchases();
}
// Request #92: dispatch/expected dates shouldn't be a one-time, write-once
// action — a supplier's dispatch can slip, or get entered wrong the first
// time. This lets both dates be revised at any point up until the purchase
// is actually received (after that it's a closed record), unlike
// markPurchaseDispatched above which only ever sets them once on the
// ordered→dispatched transition.
function updatePurchaseDispatchDates(id, { dispatchedOn, expectedDate }) {
  state.purchases = state.purchases.map(p => p.id===id ? {
    ...p,
    status: p.status==='received' ? p.status : 'dispatched',
    dispatchedOn: dispatchedOn || p.dispatchedOn || p.bookedDate || p.date || today(),
    expectedDate: expectedDate || '',
  } : p);
  save.purchases();
}
// Data-only — adjusts stock exactly like PurchLog's original local
// markReceived did. UI wrappers (toast/forceUpdate) stay at the call site.
function markPurchaseReceived(id) {
  const p = state.purchases.find(x => x.id === id);
  if (!p || p.receivedDate) return;
  const rd = today();
  state.purchases = state.purchases.map(x => x.id===id ? { ...x, receivedDate: rd, status:'received' } : x);
  save.purchases();
  (p.items||[]).forEach(l => adjustStock(l.itemId, l.qty));
}
// Live-computed display status for a sales-order line (never stored beyond
// `availability`/`linkedPoId` on the line itself — see SaleEntry mode='order'
// and OrdersModule) — this is what makes PO status changes auto-propagate to
// every sales-order line waiting on that PO with no separate sync step.
function computeOrderLineStatus(line) {
  if (line.availability !== 'outOfStock') return { label:'Available', color:'gray' };
  // Check real current stock first. markPurchaseReceived() already calls
  // adjustStock() to put the item back in stock the moment a PO is marked
  // Received — but the auto-detect fallback below only searches *open*
  // (not-yet-received) purchases, so the instant the one relevant PO flips
  // to 'received' it drops out of that search and this line fell back to
  // "Out of Stock" again even though the stock was actually sitting right
  // there. Checking state.items directly sidesteps that (and also covers
  // stock coming back via some other route entirely — a different PO, a
  // stock adjustment/reconciliation, etc. — not just the one we'd have
  // auto-detected or linked).
  const it = line.itemId ? state.items.find(x => x.id === line.itemId) : null;
  if (it && (it.stock||0) >= (line.qty||0)) return { label:'Available', color:'green' };
  let po = line.linkedPoId ? state.purchases.find(p => p.id === line.linkedPoId) : null;
  if (!po) {
    // No explicit link yet — auto-detect: if a supplier already has an open
    // (not-yet-received) PO covering this item, show that status directly
    // instead of forcing the user to manually link one first (request #89).
    // Prefer a dispatched PO over a merely-ordered one as the more advanced,
    // more informative status when several are open for the same item.
    const open = state.purchases.filter(p => getPurchaseStatus(p) !== 'received' && (p.items||[]).some(l => l.itemId === line.itemId));
    po = open.find(p => getPurchaseStatus(p) === 'dispatched') || open[0] || null;
  }
  if (!po) return { label:'Out of Stock', color:'red' };
  const st = getPurchaseStatus(po);
  if (st === 'received') return { label:'Available', color:'green' };
  if (st === 'dispatched') return { label:(po.dispatchedOn?('Dispatched '+fmtD(po.dispatchedOn)):'Dispatched')+(po.expectedDate?(' · exp '+fmtD(po.expectedDate)):''), color:'amber' };
  return { label:'Ordered', color:'blue' };
}
// One-row-per-order status (request #91: collapse a multi-item order's
// several lines into a single concise row) — worst-case line wins, in order
// of urgency: an item nobody's even ordered yet beats one already on its way,
// which beats one already in stock. An order with every line already
// available (nothing to chase) reads as "Ready to Dispatch" rather than the
// per-line "Available" wording, since at the order level that IS the actionable state.
function computeOrderStatus(order) {
  const lines = (order.items || []).filter(l => (l.qty || 0) > 0);
  if (!lines.length) return { label:'Ready to Dispatch', color:'green' };
  const statuses = lines.map(computeOrderLineStatus);
  if (statuses.some(s => s.label === 'Out of Stock')) return { label:'Out of Stock', color:'red' };
  if (statuses.some(s => s.label === 'Ordered')) return { label:'Ordered', color:'blue' };
  const dispatched = statuses.find(s => s.color === 'amber');
  if (dispatched) return dispatched;
  return { label:'Ready to Dispatch', color:'green' };
}

// Infrared/Induction goods coming back via a sales return aren't known-good —
// they land in the damaged bucket first and only become sellable stock again
// once someone repairs them (see repairStock below). Purchases, by contrast,
// go straight to sellable stock — the user pulls units out to "damaged"
// manually (moveToDamaged) once a problem is actually found.
const DAMAGE_TRACKED_CATS = new Set(['Infrared','Induction Cooker']);
const WARRANTY_OPTIONS = ['1yr warranty','1yr glass warranty','6 months warranty','no warranty'];

// One-shot filter hint for Dashboard "View all"/StatCard links that jump
// into Inventory — without this, clicking "Out of Stock · 12" or "Reorder
// List" on the Dashboard just lands on the full, unfiltered Item List,
// forcing the user to re-find the same items by hand. Set right before
// navigate('items'), consumed once by ItemMasters on mount (which clears it
// immediately after reading), then cleared — a plain module-level variable
// rather than a full routing-params system, since this is the only
// cross-module filter hand-off anywhere in the app.
let pendingItemsFilter = null;

// Same pattern as pendingItemsFilter above, for a different problem: App()'s
// `key={mod+'#'+liveTick}` remount trick (see App() for why — it exists so a
// save ANYWHERE, including same-tab, guarantees a fresh re-render) wipes
// every bit of local React state in whichever module is currently mounted,
// not just its data. For ItemMasters that meant typing one sub-category
// reassignment in the Sub-Categories tab (SubHeadManager, whose own save
// calls save.items() like everything else) immediately remounted ItemMasters
// from scratch the instant it saved — kicking the user back to the "Item
// List" tab/"All categories" filter after every single entry (request
// #131), since those are just initial useState values with nothing else
// keeping them alive across a remount. Mirroring pendingItemsFilter's fix:
// stash the handful of pure-navigation values (which tab/filter the user is
// looking at, not data) in a module-level object that survives the
// remount, and seed each useState from it instead of a hardcoded default.
// Backed by sessionStorage (request #130) so the same values also survive a
// real browser refresh, not just a same-tab liveTick remount — a plain
// module-level variable alone is wiped when the whole JS bundle
// re-executes on F5, sessionStorage is not.
const ITEM_MASTERS_UI_KEY = 'uk:tab:items.ui';
let itemMastersUIState = (() => {
  try {
    const raw = sessionStorage.getItem(ITEM_MASTERS_UI_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return { view: 'list', catF: '', search: '', statusF: 'active', discInStockOnly: false };
})();
const persistItemMastersUIState = () => {
  try { sessionStorage.setItem(ITEM_MASTERS_UI_KEY, JSON.stringify(itemMastersUIState)); } catch {}
};

// Request #132 — "stale UI, needs a manual refresh" traced to a concrete
// repro in Inventory: ItemDetail's own stock-moving actions (doRepair/
// doMoveDamaged/doCorrect — "Move to damaged", "Repair", "Not damaged →
// stock") call repairStock()/moveToDamaged()/correctDamagedToStock(),
// which (like every stock mutation) ends in save.items() -> notifyLive()
// -> bumps liveTick in App() -> remounts the whole ItemMasters module (see
// itemMastersUIState above for the same mechanism). `detailItem` held the
// actual item OBJECT in plain useState, so that remount reset it to null —
// the ledger modal you were just looking at silently closed out from under
// the click, and the toast confirming the move never got to render either
// (both were part of the subtree that just got torn down). Reopening the
// item afterwards DOES show the correct, fresh number — which reads
// exactly like "nothing updated until I went back in", i.e. the reported
// bug. Fix mirrors pendingItemsFilter/itemMastersUIState: stash just the
// open item's ID here (survives the remount since it's module-level), and
// have ItemMasters re-derive the detail item fresh from state.items on
// (re)mount instead of carrying a stale object snapshot — so the ledger
// modal stays open, showing the just-updated numbers, instead of vanishing.
let pendingDetailItemId = null;

// One-shot hand-off from the Dashboard Reorder List's "Place Order" button
// (request #5) into PurchaseEntry — same pattern as pendingItemsFilter above:
// a plain module-level variable, set right before navigate('purch-log'),
// consumed once by PurchaseEntry on mount (which clears it immediately).
// Shape: { partyId, partyName, items:[{itemId,itemName,customerName,supplierName,peti,qty,rate}] }.
let pendingPurchasePrefill = null;

// A party can now be both a customer and a supplier (e.g. a vendor who also
// buys from us) — `type==='both'` is a third value alongside the existing
// 'customer'/'supplier'/'transporter', and every place that used to test
// `p.type==='customer'` or `p.type==='supplier'` directly should go through
// these two helpers instead so a 'both' party shows up in both pickers/lists.
function isCustomerParty(p){ return p.type==='customer'||p.type==='both'; }
function isSupplierParty(p){ return p.type==='supplier'||p.type==='both'; }

// A Jaali line added alongside an Infrared line (see the "Include Jaali"
// bundling in SaleEntry) is kept as its own line for stock/rate purposes, but
// customer/dispatch-facing text shows it folded into the Infrared line above
// it — one combined "<Infrared model> +Jaali" bullet with summed rate and amount,
// rather than two separate bullets.
function mergeBundledLines(items){
  const out=[];
  for(const l of (items||[])){
    if(l.bundledJaali && out.length>0){
      const prev=out[out.length-1];
      prev.rate=(prev.rate||0)+(l.rate||0);
      prev.amount=(prev.amount||0)+(l.amount??(l.qty*l.rate));
    }else{
      out.push({...l});
    }
  }
  return out;
}
// Historical (pre-app) sale lines only ever recorded an item name, never an
// itemId — resolves one back to today's Item Master the same way
// getItemMetrics matches historical rows, so a return against an old
// invoice can still find the right item to credit.
function findItemByName(name) {
  const n = (name||'').toLowerCase().trim();
  if (!n) return null;
  return state.items.find(it => [it.internal, it.name, it.customer, ...(it.mergedNames||[])].filter(Boolean).some(s => s.toLowerCase().trim() === n)) || null;
}

// Credits a sales-return quantity to whichever bucket the user picked for
// that line (stock / damaged / repaired) — SalesReturnModal defaults
// damage-tracked categories to 'damaged' and everything else to 'stock',
// but lets the user override per line instead of silently assuming the
// goods came back faulty.
function applyReturnStock(itemId, qty, destination) {
  if (!itemId || !qty) return;
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const field = destination === 'repaired' ? 'repaired' : destination === 'damaged' ? 'damaged' : 'stock';
  state.items = state.items.map(x => x.id === itemId ? { ...x, [field]: (x[field]||0) + qty } : x);
  save.items();
}

// Logs a warranty/repair cost against a party — either a standalone entry
// (a faulty PCB comes back, 'return') or a reimbursement recorded alongside
// a payment receipt ('payment', see AccountsModule/OutstandingDetail). Kept
// as its own array (not folded into txns/payments) so it can be reported as
// a distinct P&L line and totalled per party regardless of which of the two
// triggered it.
function recordRepairExpense({partyId,partyName,date,itemId,itemName,qty,billedAmount,expenseAmount,source,linkedTxnId,notes}) {
  if (!partyId || !expenseAmount) return;
  const rec = {id:uid('RPX'),partyId,partyName,date,itemId:itemId||'',itemName:itemName||'',qty:qty||0,
    billedAmount:billedAmount||0,expenseAmount,source,linkedTxnId:linkedTxnId||null,notes:notes||'',createdAt:new Date().toISOString()};
  state.repairExpenses=[rec,...state.repairExpenses];
  save.repairExpenses();
}

// Moves qty from damaged into its OWN separate "repaired" pool — repaired
// stock is not folded back into plain sellable stock, it's tracked and (in
// future) sold on its own, typically at a discount, so fresh and repaired
// units never get mixed together in the same count.
function repairStock(itemId, qty) {
  if (!itemId || !qty || qty <= 0) return;
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const move = Math.min(qty, it.damaged||0);
  if (move <= 0) return;
  state.items = state.items.map(x => x.id === itemId ? { ...x, damaged: (x.damaged||0)-move, repaired: (x.repaired||0)+move } : x);
  save.items();
  // Moves between damaged/repaired, not plain stock — doesn't touch item.stock,
  // so it has no effect on the sellable-stock running balance and isn't logged
  // to stockAdjustments (which only tracks movements affecting item.stock).
}

// Explicit, user-initiated promotion of repaired units into plain sellable
// stock — repaired stock is kept separate by default (see repairStock above)
// but the user still wants a way to merge a batch back into fresh stock once
// they're satisfied it's as good as new, rather than it being stuck selling
// only through the separate repaired-stock channel forever.
function shiftRepairedToFresh(itemId, qty) {
  if (!itemId || !qty || qty <= 0) return;
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const move = Math.min(qty, it.repaired||0);
  if (move <= 0) return;
  state.items = state.items.map(x => x.id === itemId ? { ...x, repaired: (x.repaired||0)-move, stock: (x.stock||0)+move } : x);
  save.items();
  logStockAdjustment({itemId, itemName: it.internal||it.customer||it.name||'', qty: move, type: 'shiftToFresh', note: 'Repaired stock promoted to fresh'});
}

// The reverse of repairStock's damaged side — manually pull qty out of
// sellable stock into the damaged bucket, for goods found faulty after they
// were already counted as available (purchases land straight in stock, so
// this is how units get flagged as damaged going forward).
function moveToDamaged(itemId, qty) {
  if (!itemId || !qty || qty <= 0) return;
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const move = Math.min(qty, it.stock||0);
  if (move <= 0) return;
  state.items = state.items.map(x => x.id === itemId ? { ...x, stock: (x.stock||0)-move, damaged: (x.damaged||0)+move } : x);
  save.items();
  logStockAdjustment({itemId, itemName: it.internal||it.customer||it.name||'', qty: -move, type: 'toDamaged', note: 'Moved to damaged'});
}

// A correction, not a business transaction: for units that were never
// actually damaged — e.g. a purchase mis-routed into the damaged bucket by a
// since-fixed bug — this moves them straight back to plain stock, unlike
// repairStock, which is for genuinely damaged goods and feeds the separate
// repaired pool instead.
function correctDamagedToStock(itemId, qty) {
  if (!itemId || !qty || qty <= 0) return;
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const move = Math.min(qty, it.damaged||0);
  if (move <= 0) return;
  state.items = state.items.map(x => x.id === itemId ? { ...x, damaged: (x.damaged||0)-move, stock: (x.stock||0)+move } : x);
  save.items();
  logStockAdjustment({itemId, itemName: it.internal||it.customer||it.name||'', qty: move, type: 'correction', note: 'Not actually damaged — corrected back to stock'});
}

// Reassigns an item's sub-category (subHead) within its category, and keeps
// it visually grouped with its new siblings in Item Masters' table — that
// table's groupHeader only prints a subHead banner when adjacent rows share
// the same subHead (see ItemMasters' groupHeader), so just changing the text
// field isn't enough; an item landing with a non-adjacent sortOrder would
// show a stray duplicate mini-header instead of actually joining the group.
// This also assigns a sortOrder that places the item right after the rest of
// its new subHead cluster (or at the end of the category, for a brand-new
// subHead) — self-healing, so reassigning items one at a time via the
// Sub-Categories manager always produces a correctly clustered table without
// needing to hand-renumber every item in the category.
// Shared normalization for subHead text comparisons: trimmed, case-folded,
// collapsed whitespace. Used both when deciding whether a newly-typed
// subHead actually matches an existing group (setItemSubHead below) and
// when deciding whether to print a group header in the item tables
// (ItemMasters/MobileInventoryList/SubHeadManager) — the same drift that
// would fork a duplicate group must also not print a redundant header for
// an item that's really already in the group, just spelled slightly
// differently ("1B Variants" vs "1b variants ").
const normSubHeadDisplay = s => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');

function setItemSubHead(itemId, newSubHead) {
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const trimmed = (newSubHead||'').trim();
  if (!trimmed) {
    state.items = state.items.map(x => x.id === itemId ? { ...x, subHead: '' } : x);
    save.itemsSilent();
    return;
  }
  // Match siblings by normalized text (trimmed, case-insensitive, collapsed
  // whitespace) rather than an exact string. Typing "other glass top" or
  // "1b variants " (a slightly different case/spacing than what's already
  // in the category) must join the REAL existing group, not silently fork
  // a lookalike duplicate that sorts and displays as its own stray
  // one-item group — that drift is exactly how a variant item ends up
  // looking "misfiled" even though someone did mean to group it correctly.
  // When a normalized match is found, snap to that group's exact existing
  // spelling so the group stays single-spelled going forward.
  const target = normSubHeadDisplay(trimmed);
  const siblings = state.items.filter(x => x.id !== itemId && x.cat === it.cat && x.subHead && normSubHeadDisplay(x.subHead) === target);
  const canonical = siblings.length ? siblings[0].subHead : trimmed;
  let newSortOrder;
  if (siblings.length) {
    newSortOrder = Math.max(...siblings.map(s => s.sortOrder ?? 0)) + 0.5;
  } else {
    const catItems = state.items.filter(x => x.cat === it.cat && x.id !== itemId);
    newSortOrder = catItems.length ? Math.max(...catItems.map(x => x.sortOrder ?? 0)) + 1 : 0;
  }
  state.items = state.items.map(x => x.id === itemId ? { ...x, subHead: canonical, sortOrder: newSortOrder } : x);
  save.itemsSilent();
}


// ── ICONS + NAV ───────────────────────────────────────────────────────────────
const SvgIcon = ({d, d2, viewBox='0 0 24 24', stroke=true, size=18}) => (
  <svg width={size} height={size} viewBox={viewBox}
    fill={stroke?'none':'currentColor'} stroke={stroke?'currentColor':'none'}
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={d}/>{d2 && <path d={d2}/>}
  </svg>
);

const NAV = [
  {id:'dashboard',  label:'Dashboard',   icon:<SvgIcon d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>},
  {id:'sale',       label:'New Sale',    icon:<SvgIcon d="M12 5v14M5 12h14"/>},
  {id:'orders',     label:'Sales Order', icon:<SvgIcon d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2" d2="M9 5a2 2 0 012-2h2a2 2 0 012 2v0a2 2 0 01-2 2h-2a2 2 0 01-2-2v0z"/>},
  {id:'outstanding',label:'Outstanding', icon:<SvgIcon d="M12 2a10 10 0 110 20A10 10 0 0112 2z" d2="M12 6v6l4 2"/>},
  {id:'sales-followup',label:'Sales Follow-up', icon:<SvgIcon d="M23 4v6h-6" d2="M1 20v-6h6M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/>},
  {id:'agent',      label:'WhatsApp Agent', icon:<SvgIcon d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>},
  {id:'parties',    label:'Parties',     icon:<SvgIcon d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" d2="M9 11a4 4 0 100-8 4 4 0 000 8zm8 2c1.66 0 3 1.34 3 3v2"/>},
  {id:'items',      label:'Inventory',   icon:<SvgIcon d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16zM3.27 6.96L12 12.01l8.73-5.05M12 22.08V12"/>},
  {id:'accounts',   label:'Accounts',    icon:<SvgIcon d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"/>},
  {id:'reports',    label:'Reports',     icon:<SvgIcon d="M18 20V10M12 20V4M6 20v-6"/>},
  {id:'insights',   label:'Insights',    icon:<SvgIcon d="M3 3v18h18" d2="M18 9l-5 5-3-3-5 5"/>},
  {id:'profit',     label:'Profit Analysis', icon:<SvgIcon d="M12 1v22" d2="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/>},
  {id:'sales-log',  label:'Sales Log',   icon:<SvgIcon d="M4 6h16M4 10h16M4 14h10"/>},
  {id:'deliveries', label:'Deliveries',  icon:<SvgIcon d="M1 3h15v13H1zM16 8h4l3 3v5h-7V8z" d2="M5.5 21a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM18.5 21a2.5 2.5 0 100-5 2.5 2.5 0 000 5z"/>},
  {id:'purch-log',  label:'Purchases',   icon:<SvgIcon d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" stroke={false}/>},
  {id:'sourcing',   label:'Sourcing',    icon:<SvgIcon d="M9 11l3 3L22 4" d2="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/>},
  {id:'team',       label:'Team',       icon:<SvgIcon d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" d2="M9 11a4 4 0 100-8 4 4 0 000 8zm8-5a3 3 0 010 6M23 21v-2a4 4 0 00-3-3.87"/>},
  {id:'settings',   label:'Settings',    icon:<SvgIcon d="M12 15a3 3 0 100-6 3 3 0 000 6z" d2="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>},
];

// Modules that expose cost/margin/profit figures or team management — hidden
// from the nav and blocked (restricted-access message instead of content)
// for the 'staff' role. See useRole()/computeRole() above.
const OWNER_ONLY_NAV = new Set(['accounts','reports','insights','team','profit','sourcing','agent']);

// Curated 4-tab set for the mobile bottom tab bar — a deliberate subset of
// NAV (not NAV.slice(0,5)), in a fixed order chosen for what's reached most
// on a phone. Everything else in NAV stays reachable via the hamburger
// drawer; "New Sale" additionally has its own shortcut in the top bar.
const BOTTOM_NAV = ['dashboard','items','outstanding','accounts'].map(id=>NAV.find(n=>n.id===id));

// ── RESPONSIVE HELPERS ─────────────────────────────────────────────────────────
// Single source of truth for the mobile breakpoint — every component that
// needs to branch desktop/mobile calls this instead of rolling its own
// resize listener. Matches the breakpoint App() already used for the
// sidebar/bottom-tab-bar swap.
const MOBILE_BREAKPOINT = 768;
function useIsMobile(bp = MOBILE_BREAKPOINT){
  const [mobile,setMobile] = useState(()=>window.innerWidth < bp);
  useEffect(()=>{
    const onResize = () => setMobile(window.innerWidth < bp);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  },[bp]);
  return mobile;
}

// Request #130 — "App-wide: preserve current page/view across refresh".
// The top-level nav module (`mod` in App()) already survives a real browser
// refresh via window.location.hash, but sub-navigation INSIDE a module
// (which tab of Reports you were on, which view of Profit Analysis, which
// tab of Inventory) is plain useState — gone the instant the JS bundle
// re-executes from scratch on F5. This hook is the one place that fixes
// that for every call site at once: same useState-shaped return value
// (`const[tab,setTab]=usePersistedTab('reports.tab','expenses')`), but
// backed by sessionStorage so a refresh (or even closing/reopening the tab
// in the same browser session) restores exactly where the user was. Scoped
// to sessionStorage rather than localStorage deliberately — it should not
// outlive the browser session/device the way cloud-synced business data
// does, it's just "don't lose my place on this device right now".
// `key` must be unique per call site (e.g. 'module.fieldName') since all
// persisted values share one storage namespace.
function usePersistedTab(key, initial){
  const storageKey = 'uk:tab:' + key;
  const [val, setValRaw] = useState(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      return raw !== null ? JSON.parse(raw) : initial;
    } catch { return initial; }
  });
  const setVal = (next) => {
    setValRaw(prev => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      try { sessionStorage.setItem(storageKey, JSON.stringify(resolved)); } catch {}
      return resolved;
    });
  };
  return [val, setVal];
}

// ── SHARED UI ──────────────────────────────────────────────────────────────────
function Badge({v,color='blue'}){
  const m={blue:[C.blueSoft,C.blue],green:[C.greenSoft,C.green],red:[C.redSoft,C.red],
    amber:[C.amberSoft,C.amber],purple:[C.purpleSoft,C.purple],gray:['#F3F4F6',C.sub]};
  const[bg,tc]=m[color]||m.blue;
  return <span style={{background:bg,color:tc,fontSize:11,fontWeight:600,padding:'2px 9px',borderRadius:20,whiteSpace:'nowrap'}}>{v}</span>;
}

function Btn({children,onClick,variant='primary',size='md',icon,disabled,full}){
  const sz={sm:{p:'5px 12px',fs:12},md:{p:'8px 16px',fs:13},lg:{p:'10px 22px',fs:14}}[size]||{p:'8px 16px',fs:13};
  const v={primary:{bg:C.blue,tc:'#fff',bd:'none'},secondary:{bg:C.surf,tc:C.txt,bd:`1px solid ${C.bdr}`},
    ghost:{bg:'transparent',tc:C.sub,bd:'none'},success:{bg:C.greenSoft,tc:C.green,bd:`1px solid ${C.green}40`},
    danger:{bg:C.redSoft,tc:C.red,bd:`1px solid ${C.red}40`},amber:{bg:C.amberSoft,tc:C.amber,bd:`1px solid ${C.amber}40`}}[variant]||{bg:C.blue,tc:'#fff',bd:'none'};
  return <button onClick={onClick} disabled={disabled} style={{padding:sz.p,fontSize:sz.fs,background:v.bg,
    color:v.tc,border:v.bd,borderRadius:7,cursor:disabled?'not-allowed':'pointer',fontWeight:600,
    display:'inline-flex',alignItems:'center',gap:5,opacity:disabled?0.5:1,fontFamily:'inherit',
    width:full?'100%':'auto',justifyContent:'center'}}>
    {icon&&<span>{icon}</span>}{children}
  </button>;
}

// Fixed-size icon action button — used where several row actions (view/edit/
// return/delete) sit side by side, so columns stay aligned regardless of how
// many actions a given row shows (a text-label button's width varies with
// its word, an icon's doesn't).
function IconBtn({onClick,title,color=C.sub,bg='transparent',children}){
  return <button onClick={onClick} title={title} style={{width:26,height:26,flexShrink:0,display:'inline-flex',
    alignItems:'center',justifyContent:'center',borderRadius:6,border:`1px solid ${color}40`,background:bg,
    color,cursor:'pointer',fontSize:13,padding:0,fontFamily:'inherit',lineHeight:1}}>{children}</button>;
}

// Collapses a row's N quick-action buttons (Share/Move/Reconcile/Merge/Edit/…)
// into one kebab button + dropdown, so a row with many possible actions stays
// exactly one icon wide instead of growing with every action added — the
// Inventory list row was getting visibly wider/taller as actions piled up
// (6 × 26px IconBtns + gaps, wrapping to a 2nd line on narrower screens).
// Pass `items`: [{label, icon, onClick, show=true, danger}] — hidden ones
// (show:false) are simply left out of the menu, same as before.
function RowActionsMenu({items}){
  const[open,setOpen]=useState(false);
  const[dropUp,setDropUp]=useState(false);
  const ref=useRef(null);
  useEffect(()=>{
    if(!open)return;
    const h=e=>{ if(ref.current&&!ref.current.contains(e.target))setOpen(false); };
    document.addEventListener('mousedown',h);
    return()=>document.removeEventListener('mousedown',h);
  },[open]);
  const visible=items.filter(it=>it.show!==false);
  if(visible.length===0)return null;
  const toggle=()=>{
    if(!open&&ref.current){
      // Decide drop direction before opening: estimate the menu's rendered
      // height (each row ~37px + 1px border, same metrics as the row style
      // below) and compare the space below the trigger button against it —
      // if it won't fit before the viewport bottom, open upward instead.
      // Fixes the last ~5 rows of a long list (Inventory etc.) always
      // rendering the dropdown clipped off-screen below.
      const rect=ref.current.getBoundingClientRect();
      const estH=visible.length*38+8;
      const spaceBelow=window.innerHeight-rect.bottom;
      setDropUp(spaceBelow<estH&&rect.top>estH);
    }
    setOpen(o=>!o);
  };
  return <div ref={ref} style={{position:'relative',display:'inline-block'}} onClick={e=>e.stopPropagation()}>
    <IconBtn onClick={toggle} title="Actions">⋮</IconBtn>
    {open&&<div style={{position:'absolute',[dropUp?'bottom':'top']:'calc(100% + 4px)',right:0,background:C.surf,
      border:`1px solid ${C.bdr}`,borderRadius:8,boxShadow:'0 8px 24px rgba(0,0,0,0.15)',zIndex:200,
      minWidth:170,overflow:'hidden'}}>
      {visible.map((it,i)=><div key={i} onClick={()=>{setOpen(false);it.onClick();}}
        style={{display:'flex',alignItems:'center',gap:9,padding:'9px 13px',fontSize:13,
          color:it.danger?C.red:C.txt,cursor:'pointer',whiteSpace:'nowrap',
          borderTop:i>0?`1px solid ${C.bdr}`:'none'}}>
        <span style={{fontSize:14,width:16,textAlign:'center'}}>{it.icon}</span>{it.label}
      </div>)}
    </div>}
  </div>;
}

function Inp({id,label,value,onChange,placeholder,type='text',required,hint,autoFocus,autoComplete='off',onKeyDown}){
  return <div style={{display:'flex',flexDirection:'column',gap:3}}>
    {label&&<label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>
      {label}{required&&<span style={{color:C.red}}> *</span>}</label>}
    <input id={id} type={type} value={value||''} onChange={e=>onChange(e.target.value)}
      placeholder={placeholder} autoFocus={autoFocus} autoComplete={autoComplete} onKeyDown={onKeyDown}
      style={{padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,
        color:C.txt,outline:'none',fontFamily:'inherit',background:C.surf}}
      onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
    {hint&&<span style={{fontSize:11,color:C.muted}}>{hint}</span>}
  </div>;
}

// Read-only stand-in for Inp — used by the item Edit form's stock/damaged/
// repaired fields once an item exists, so a quick "fix the number" edit here
// can't silently desync item.stock from its ledger (see call site comment).
function StockFieldLocked({label,value,hint}){
  return <div style={{display:'flex',flexDirection:'column',gap:3}}>
    {label&&<label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>{label}</label>}
    <div style={{padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.muted,background:C.bg||'#F6F8FA'}}>{value}</div>
    {hint&&<span style={{fontSize:11,color:C.muted}}>{hint}</span>}
  </div>;
}

function Sel({label,value,onChange,options,placeholder,required}){
  return <div style={{display:'flex',flexDirection:'column',gap:3}}>
    {label&&<label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>
      {label}{required&&<span style={{color:C.red}}> *</span>}</label>}
    <select value={value||''} onChange={e=>onChange(e.target.value)} style={{padding:'8px 12px',borderRadius:7,
      border:`1.5px solid ${C.bdr}`,fontSize:13,color:value?C.txt:C.muted,outline:'none',background:C.surf,fontFamily:'inherit'}}>
      {placeholder&&<option value="">{placeholder}</option>}
      {options.map(o=><option key={o.value||o} value={o.value||o}>{o.label||o}</option>)}
    </select>
  </div>;
}

let modalIdCounter = 0;
function Modal({title,onClose,children,width=560,full=false}){
  const mobile = useIsMobile();
  useUnsavedGuard(true);     // an open pop-up (edit sale, payment, reconcile …) must not be wiped by another tab's save
  // Make the hardware/browser Back button close this modal instead of
  // navigating away underneath it (or exiting the PWA). We push one dummy
  // history entry when the modal mounts; a Back press fires `popstate`,
  // which we intercept to call onClose() instead of letting the browser's
  // default back-navigation proceed. If the modal is closed any other way
  // (×, Cancel, overlay click), we pop that dummy entry ourselves via
  // history.back() so it doesn't sit there requiring a second back-press
  // later. onCloseRef keeps the popstate listener calling the latest
  // onClose without having to re-run the effect.
  //
  // Nested modals (e.g. PartySaleProfitModal opened from inside PartyLedger,
  // both of which render their own <Modal>) used to all close together: the
  // inner modal's × click calls onClose() directly, which unmounts it; that
  // unmount's cleanup below calls history.back() to pop ITS OWN dummy entry
  // — but history.back() fires `popstate` asynchronously, and by the time
  // it fires the OUTER modal's popstate listener is still attached and
  // treated ANY popstate as "close me," cascading the close upward and
  // dropping the user all the way back to the page behind both modals.
  // Fix: tag each modal's pushed entry with its own id, and only close when
  // the entry that's now active (event.state) is NOT this modal's own —
  // i.e. this modal's entry was the one actually left/popped. If the active
  // entry IS still this modal's own (e.g. a deeper, unrelated modal's entry
  // was the one popped), this modal must stay open.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closedByPopRef = useRef(false);
  const idRef = useRef(null);
  if (idRef.current === null) idRef.current = ++modalIdCounter;
  useEffect(() => {
    window.history.pushState({ modalOpen: true, modalId: idRef.current }, '');
    const onPop = (e) => {
      if (e.state && e.state.modalId === idRef.current) return; // our entry is still the active one — not for us
      closedByPopRef.current = true;
      onCloseRef.current();
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (!closedByPopRef.current) window.history.back();
    };
  }, []);
  return <div style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.5)',zIndex:1000,
    display:'flex',alignItems:'center',justifyContent:'center',padding:(mobile||full)?0:16}}
    onClick={e=>{if(e.target===e.currentTarget)onClose();}}>
    <div style={{background:C.surf,borderRadius:(mobile||full)?0:12,width:'100%',maxWidth:(mobile||full)?'100%':width,
      height:(mobile||full)?'100%':'auto',maxHeight:(mobile||full)?'100%':'90vh',
      overflow:'auto',boxShadow:(mobile||full)?'none':'0 20px 60px rgba(0,0,0,0.3)'}}>
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'16px 22px',
        borderBottom:`1px solid ${C.bdr}`,position:'sticky',top:0,background:C.surf,zIndex:1}}>
        <h2 style={{margin:0,fontSize:16,fontWeight:700,color:C.txt}}>{title}</h2>
        <button onClick={onClose} style={{background:'none',border:'none',cursor:'pointer',
          fontSize:20,color:C.sub,padding:4,borderRadius:5}}>×</button>
      </div>
      <div style={{padding:22}}>{children}</div>
    </div>
  </div>;
}

function Grid2({children}){
  const mobile = useIsMobile();
  return <div style={{display:'grid',gridTemplateColumns:mobile?'1fr':'1fr 1fr',gap:14}}>{children}</div>;
}

function SectionHead({title,sub,action}){
  const mobile=useIsMobile();
  return <div style={{display:'flex',alignItems:mobile?'stretch':'flex-start',justifyContent:'space-between',flexWrap:'wrap',gap:mobile?10:0,marginBottom:mobile?14:18}}>
    <div style={{minWidth:0}}>
      <h2 style={{margin:0,fontSize:mobile?16:18,fontWeight:800,color:C.txt,letterSpacing:-.3}}>{title}</h2>
      {sub&&<p style={{margin:'3px 0 0',fontSize:12,color:C.sub}}>{sub}</p>}
    </div>
    {action&&<div style={mobile?{width:'100%'}:undefined}>{action}</div>}
  </div>;
}

function StatCard({label,value,sub,color=C.blue,icon,onClick}){
  return <div onClick={onClick} style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,
    borderTop:`3px solid ${color}`,padding:'16px 18px',cursor:onClick?'pointer':'default'}}>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start'}}>
      <div>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.7,marginBottom:5}}>{label}</div>
        <div style={{fontSize:22,fontWeight:800,color,fontVariantNumeric:'tabular-nums',letterSpacing:-.5}}>{value}</div>
        {sub&&<div style={{fontSize:11,color:C.sub,marginTop:3}}>{sub}</div>}
      </div>
      {icon&&<span style={{fontSize:24,opacity:.2}}>{icon}</span>}
    </div>
  </div>;
}

function Chip({v,active,onClick,color}){
  return <button onClick={onClick} style={{padding:'5px 13px',borderRadius:20,fontFamily:'inherit',
    border:`1.5px solid ${active?(color||C.blue):'transparent'}`,
    background:active?((color||C.blue)+'12'):'#F3F4F6',
    color:active?(color||C.blue):C.sub,fontSize:12,fontWeight:600,cursor:'pointer',whiteSpace:'nowrap'}}>{v}</button>;
}

// Dual-rendering table: a verbatim desktop <table> (pass the exact markup
// you already have via the `columns`/`rows` contract below), or — below the
// mobile breakpoint — one bordered card per row with label:value lines.
// Call with `mobile` from useIsMobile() at the call site (not computed
// internally) so callers that already need the flag for other layout
// decisions don't end up with two separate resize listeners.
//
// columns: [{ key, label, cardLabel?, align, render(row,i)=>node, hideOnMobile? }]
// rows: array of row data objects
// keyFn: (row,i)=>string|number — React key, also passed to onRowClick/renderSubRow
// onRowClick?: (row)=>void — desktop <tr> onClick AND mobile card onClick
// renderSubRow?: (row)=>node|null — extra content rendered after the main
//    cells, inside the same <tr> colSpan block on desktop and inside the same
//    card on mobile (e.g. DamagedInventory's "Recovered from" breakdown)
// groupHeader?: (row, prevRow)=>node|null — returns a header element to
//    splice in before this row (desktop: full-width <tr><td colSpan>, mobile:
//    a plain heading above the card) when it differs from prevRow, e.g.
//    category separators in ItemMasters
// footer?: node — desktop: rendered as a <tfoot> row spanning all columns;
//    mobile: rendered as its own summary card after the last row
// emptyLabel?: string — shown when rows.length===0
function CardTable({columns,rows,keyFn,mobile,onRowClick,renderSubRow,groupHeader,emptyLabel='No records',footer,rowStyle}){
  const kf = keyFn || ((r,i)=>r.id ?? i);
  if(!rows || rows.length===0){
    return <div style={{padding:'30px 10px',textAlign:'center',color:C.sub,fontSize:13}}>{emptyLabel}</div>;
  }
  if(!mobile){
    return <table style={{width:'100%',borderCollapse:'collapse'}}>
      <thead>
        <tr style={{borderBottom:`1.5px solid ${C.bdr}`}}>
          {columns.map(c=><th key={c.key} style={{textAlign:c.align||'left',padding:'8px 10px',
            fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>{c.label}</th>)}
        </tr>
      </thead>
      <tbody>
        {rows.map((row,i)=>{
          const prev = i>0 ? rows[i-1] : null;
          const gh = groupHeader ? groupHeader(row,prev) : null;
          const sub = renderSubRow ? renderSubRow(row) : null;
          const rs = rowStyle ? rowStyle(row) : null;
          return <Fragment key={kf(row,i)}>
            {gh && <tr><td colSpan={columns.length} style={{padding:0}}>{gh}</td></tr>}
            <tr onClick={onRowClick?()=>onRowClick(row):undefined}
              style={{borderBottom:sub?'none':`1px solid ${C.bdr}`,cursor:onRowClick?'pointer':'default',...rs}}>
              {columns.map(c=><td key={c.key} style={{textAlign:c.align||'left',padding:'8px 10px',fontSize:13,color:C.txt}}>
                {c.render?c.render(row,i):row[c.key]}
              </td>)}
            </tr>
            {sub && <tr style={{borderBottom:`1px solid ${C.bdr}`}}><td colSpan={columns.length} style={{padding:0,...(rs?{background:rs.background}:{})}}>{sub}</td></tr>}
          </Fragment>;
        })}
      </tbody>
      {footer && <tfoot><tr><td colSpan={columns.length} style={{padding:0}}>{footer}</td></tr></tfoot>}
    </table>;
  }
  // Mobile: one card per row.
  return <div style={{display:'flex',flexDirection:'column',gap:10}}>
    {rows.map((row,i)=>{
      const prev = i>0 ? rows[i-1] : null;
      const gh = groupHeader ? groupHeader(row,prev) : null;
      const sub = renderSubRow ? renderSubRow(row) : null;
      const rs = rowStyle ? rowStyle(row) : null;
      const visibleCols = columns.filter(c=>!c.hideOnMobile);
      return <Fragment key={kf(row,i)}>
        {gh && <div>{gh}</div>}
        <div onClick={onRowClick?()=>onRowClick(row):undefined}
          style={{border:`1px solid ${C.bdr}`,borderRadius:9,padding:'12px 14px',background:C.surf,
            cursor:onRowClick?'pointer':'default',display:'flex',flexDirection:'column',gap:7,...rs}}>
          {visibleCols.map(c=><div key={c.key} style={{display:'flex',justifyContent:'space-between',
            alignItems:'flex-start',gap:10}}>
            <span style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',
              letterSpacing:.5,whiteSpace:'nowrap',flexShrink:0}}>{c.cardLabel||c.label}</span>
            <span style={{fontSize:13,color:C.txt,textAlign:'right'}}>{c.render?c.render(row,i):row[c.key]}</span>
          </div>)}
          {sub && <div style={{marginTop:2}}>{sub}</div>}
        </div>
      </Fragment>;
    })}
    {footer && <div style={{marginTop:2}}>{footer}</div>}
  </div>;
}

function useToast(){
  const[toasts,setToasts]=useState([]);
  const toast=useCallback((msg,type='success')=>{
    const id=Date.now();
    setToasts(t=>[...t,{id,msg,type}]);
    setTimeout(()=>setToasts(t=>t.filter(x=>x.id!==id)),3000);
  },[]);
  const TC=()=><div style={{position:'fixed',top:20,right:20,zIndex:9999,display:'flex',flexDirection:'column',gap:8}}>
    {toasts.map(t=><div key={t.id} style={{padding:'11px 16px',borderRadius:9,fontSize:13,fontWeight:600,
      background:t.type==='error'?C.red:t.type==='warn'?C.amber:C.green,
      color:'#fff',boxShadow:'0 4px 20px rgba(0,0,0,0.2)',maxWidth:300}}>{t.msg}</div>)}
  </div>;
  return{toast,TC};
}

// First-letter shortcut for a category <select> — typing "p" jumps to Party
// Payment/Receipt, "v" to Vendor Payment, etc. Native <select> typeahead
// already does this by matching the option text, but our category options
// are rendered as "💰 Party Payment / Receipt" (icon + label), so the browser
// matches against the emoji, not the letter, and the shortcut silently does
// nothing — this matches against the label alone instead, always landing on
// the first category (in TXN_CATEGORIES order) whose label starts with that
// letter — e.g. "p" always lands on Party Payment/Receipt, never Petrol or
// Personal/Family, since it's declared first.
function useCategoryTypeahead(cats, onPick) {
  return e => {
    if (e.ctrlKey||e.metaKey||e.altKey||e.key.length!==1) return;
    const key = e.key.toLowerCase();
    if (!/[a-z0-9]/.test(key)) return;
    const match = cats.find(c=>(c.label||'').toLowerCase().startsWith(key));
    if (!match) return;
    e.preventDefault();
    onPick(match.id);
  };
}

// ── ICONS + NAV ───────────────────────────────────────────────────────────────
function OutstandingDetail({party,od,onClose}){
  const mobile=useIsMobile();
  const newSales=state.sales.filter(s=>s.partyId===party.id).reduce((s,t)=>s+t.total,0);
  const payments=state.payments.filter(p=>p.partyId===party.id).reduce((s,p)=>s+p.amount,0);
  // 'both'-type parties (buy from AND sell to) show the one netted balance
  // here too (per the single-ledger redesign), instead of the gross
  // sales-only running total — od+newSales-payments is otherwise exactly
  // getCustomerBal(party.id) (party.ob + sales - payments), which ignores the
  // purchase/payable side entirely.
  const currentOD=party.type==='both'?getPartyNetBal(party.id):od+newSales-payments;
  const[response,setResponse]=useState('');
  const[saved,setSaved]=useState(false);
  const[notRecoverable,setNotRecoverable]=useState(!!party.notRecoverable);
  const[phone,setPhone]=useState(party.phone||'');
  const[phEdit,setPhEdit]=useState(false);
  const[phVal,setPhVal]=useState(party.phone||'');
  const[discounts,setDiscounts]=useState({});   // {billKey: amountStr} — write-off amounts entered against each invoice
  const[repairs,setRepairs]=useState({});        // {billKey: amountStr} — repair-expenditure deduction per invoice
  const[repairExpOv,setRepairExpOv]=useState({}); // {billKey: amountStr} — expense-to-book override, defaults to repairs amount
  const{toast,TC}=useToast();
  // Full history, not just the latest — previously only a "Last: <tag> · <date>"
  // pill was shown here with no way to see what was actually said on earlier
  // follow-ups ("i find no place to see the notes made on payment follow ups").
  const fuHistory=useMemo(()=>[...state.followups].filter(f=>f.partyId===party.id).sort((a,b)=>b.date.localeCompare(a.date)),[]);
  const lastFU=fuHistory[0];
  const[showFUHistory,setShowFUHistory]=useState(false);
  // Explicit "set a follow-up date" action — separate from the free-text
  // Capture Response box below, which only ever gets a follow-up date if the
  // text happens to parse to one ("kal"/"Monday"/etc). This lets a date be
  // picked directly, and tagged as either a Payment or a Sales follow-up —
  // the latter feeds the separate Sales Follow-up module's rotating list.
  const[fuType,setFuType]=useState('payment');
  const[fuDate,setFuDate]=useState('');
  const[fuNote,setFuNote]=useState('');
  const[fuWa,setFuWa]=useState(true);const[fuWaText,setFuWaText]=useState('');
  const setManualFollowUp=()=>{
    if(!fuDate)return toast('Pick a date','error');
    const fu={id:uid('FU'),partyId:party.id,partyName:party.name,date:today(),
      response:fuNote.trim()||(fuType==='sales'?'Sales follow-up scheduled':'Payment follow-up scheduled'),
      tags:[fuType==='sales'?'sales-followup':'promise'],followUpDate:fuDate,
      label:fuType==='sales'?'Sales follow-up':'Payment follow-up',type:fuType,status:'open',
      ...(fuWa?{wa:true,waText:fuWaText.trim()||null}:{})};
    if(fuWa&&fuDate<today())return toast('Pick today or a later date for the WhatsApp','error');
    state.followups=[fu,...state.followups];save.followups();
    setFuDate('');setFuNote('');setFuWaText('');
    toast('Follow-up set for '+fmtD(fuDate)+' ('+(fuType==='sales'?'Sales':'Payment')+')'+(fuWa?' · WhatsApp goes on that day after you approve it':'')+' ✓');
  };
  // getPartyBills covers opening balance + historical + NEW in-app sales via
  // FIFO — the raw PARTY_INVOICES map only has historical rows, which left the
  // WhatsApp reminder's invoice breakdown blank for any party whose outstanding
  // comes from opening balance or new sales instead of a historical bill.
  const bills=useMemo(()=>getPartyBills(party).filter(b=>b.remaining>0.5),[party.id,state.sales.length,state.payments.length]);

  const saveResponse=()=>{
    if(!response.trim())return;
    const parsed=parseResponse(response);
    const fu={id:uid('FU'),partyId:party.id,partyName:party.name,date:today(),response,
      tags:parsed.tags,followUpDate:parsed.followUpDate,label:parsed.label,type:'payment',status:'open'};
    state.followups=[fu,...state.followups];save.followups();setSaved(true);
    toast('Saved'+(parsed.followUpDate?' · Reminder '+fmtD(parsed.followUpDate):''));
  };

  const invDetails=bills.map(b=>'• '+fmtD(b.date)+' — '+fmt(b.remaining)+' ('+b.daysSince+'d from invoice)').join('\n');
  const waUrl='https://wa.me/91'+phone+'?text='+encodeURIComponent(applyTemplate('payment',{partyName:party.name,amount:fmt(currentOD),invoiceDetails:invDetails}));
  const savePhone=()=>{
    if(!phVal||phVal.length<10)return toast('Enter a 10-digit number','error');
    updatePartyPhone(party.id,phVal);
    setPhone(phVal); setPhEdit(false); toast('Number updated ✓');
  };

  // Same write-off mechanics as the Accounts module's per-invoice discount
  // panel (a 'writeoff' txn + a linked payments record, no real cash account
  // involved) — surfaced here too so a discount can be recorded right where
  // the invoice is being reviewed, without a trip to Accounts.
  const discTotal=Object.values(discounts).reduce((s,v)=>s+(parseFloat(v)||0),0);
  const doWriteOff=()=>{
    if(discTotal<=0)return;
    const woDate=today();
    const notes='Discount/write-off '+bills.filter(b=>parseFloat(discounts[b.key])>0).map(b=>fmtD(b.date)+' ₹'+discounts[b.key]).join(', ');
    const wo={id:uid('WO'),type:'writeoff',date:woDate,partyId:party.id,partyName:party.name,amount:discTotal,account:'writeoff',notes,createdAt:new Date().toISOString()};
    state.txns=[wo,...state.txns]; save.txns();
    const woPmt={id:uid('WOP'),txnId:wo.id,date:woDate,partyId:party.id,partyName:party.name,amount:discTotal,account:'writeoff',notes:'Discount write-off'};
    state.payments=[woPmt,...state.payments]; save.payments();
    setDiscounts({});
    toast('Wrote off '+fmt(discTotal)+' ✓');
  };

  // Repair expenditure: reduces the bill exactly like the write-off above
  // (same 'writeoff' account, no cash involved) but reimburses the party for
  // a repair they paid for themselves, and books a repairExpenses record per
  // bill so it's reported separately from plain discounts/write-offs.
  const repairTotal=Object.values(repairs).reduce((s,v)=>s+(parseFloat(v)||0),0);
  const doRepairExpense=()=>{
    if(repairTotal<=0)return;
    const rDate=today();
    const notes='Repair expenditure '+bills.filter(b=>parseFloat(repairs[b.key])>0).map(b=>fmtD(b.date)+' ₹'+repairs[b.key]).join(', ');
    const wo={id:uid('WO'),type:'writeoff',date:rDate,partyId:party.id,partyName:party.name,amount:repairTotal,account:'writeoff',notes,createdAt:new Date().toISOString()};
    state.txns=[wo,...state.txns]; save.txns();
    const woPmt={id:uid('WOP'),txnId:wo.id,date:rDate,partyId:party.id,partyName:party.name,amount:repairTotal,account:'writeoff',notes:'Repair expenditure adjustment'};
    state.payments=[woPmt,...state.payments]; save.payments();
    bills.forEach(b=>{
      const amt=parseFloat(repairs[b.key])||0;
      if(amt<=0)return;
      const expAmt=parseFloat(repairExpOv[b.key])||amt;
      recordRepairExpense({partyId:party.id,partyName:party.name,date:rDate,itemId:'',itemName:'',qty:0,billedAmount:0,expenseAmount:expAmt,source:'payment',linkedTxnId:wo.id,notes:'Reimbursed against '+fmtD(b.date)+' invoice'});
    });
    setRepairs({});setRepairExpOv({});
    toast('Repair expenditure recorded — '+fmt(repairTotal)+' adjusted ✓');
  };

  return <Modal title={party.name} onClose={onClose} width={520}>
    <TC/>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:16}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:2}}>Outstanding</div>
        <div style={{fontSize:28,fontWeight:800,color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(currentOD)}</div>
      </div>
      <div style={{display:'flex',flexDirection:'column',gap:8,alignItems:'flex-end'}}>
        {phEdit
          ?<div style={{display:'flex',gap:4,alignItems:'center'}}>
            <input value={phVal} onChange={e=>setPhVal(e.target.value)} placeholder="10-digit number" autoFocus autoComplete="off"
              onKeyDown={e=>{if(e.key==='Enter')savePhone();if(e.key==='Escape')setPhEdit(false);}}
              style={{width:130,padding:'6px 9px',borderRadius:6,border:`1.5px solid ${C.blue}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
            <button onClick={savePhone} style={{padding:'6px 10px',borderRadius:6,background:C.blue,color:'#fff',border:'none',cursor:'pointer',fontSize:12,fontFamily:'inherit',fontWeight:600}}>✓</button>
            <button onClick={()=>setPhEdit(false)} style={{padding:'6px 8px',borderRadius:6,background:'none',color:C.muted,border:`1px solid ${C.bdr}`,cursor:'pointer',fontSize:12}}>✕</button>
          </div>
          :<div style={{display:'flex',gap:6,alignItems:'center'}}>
            {phone&&<a href={waUrl} target="_blank" rel="noreferrer"
              style={{padding:'8px 16px',background:'#25D366',color:'#fff',borderRadius:8,textDecoration:'none',fontWeight:700,fontSize:13}}>📲 WhatsApp</a>}
            <button onClick={()=>{setPhVal(phone);setPhEdit(true);}} title={phone?'Edit number':'Add number'}
              style={{padding:'6px 8px',borderRadius:6,border:`1px solid ${C.bdr}`,background:C.surf,color:C.sub,cursor:'pointer',fontSize:13}}>✎</button>
          </div>}
        {lastFU&&<span style={{fontSize:11,padding:'3px 8px',borderRadius:20,fontWeight:600,
          background:(TAG_COLORS[lastFU.tags[0]]||C.blue)+'18',color:TAG_COLORS[lastFU.tags[0]]||C.blue}}>
          Last: {lastFU.label} · {fmtD(lastFU.date)}
        </span>}
        <label style={{display:'flex',alignItems:'center',gap:6,fontSize:11,color:C.sub,cursor:'pointer'}}>
          <input type="checkbox" checked={notRecoverable} onChange={e=>{
            const v=e.target.checked;
            setNotRecoverable(v);
            state.parties=state.parties.map(x=>x.id===party.id?{...x,notRecoverable:v}:x);
            save.parties();
            toast(v?'Marked as Not Recoverable':'Unmarked ✓');
          }}/>
          Not Recoverable
        </label>
      </div>
    </div>

    {bills.length>0&&<div style={{marginBottom:16}}>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Outstanding Invoices</div>
      {bills.map(b=>(
        <div key={b.key} style={{padding:'10px 13px',borderRadius:8,marginBottom:6,
          border:`1.5px solid ${b.overdue>0?C.red+'50':C.bdr}`,background:b.overdue>0?C.redSoft:'#F6F8FA'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:3}}>
            <div style={{display:'flex',alignItems:'center',gap:8}}>
              <span style={{fontWeight:700,color:C.txt,fontSize:13}}>{fmtD(b.date)}</span>
              <span style={{fontSize:11,fontWeight:700,padding:'2px 8px',borderRadius:20,
                background:b.overdue>0?C.red:C.green,color:'#fff'}}>
                {b.overdue>0?b.overdue+'d overdue':'Within credit'}
              </span>
            </div>
            <span style={{fontWeight:800,color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(b.remaining)}</span>
          </div>
          <div style={{fontSize:11,color:C.sub,marginBottom:6}}>Billed {fmt(b.total)} · {b.items||'—'}</div>
          <div style={{display:'flex',alignItems:mobile?'flex-start':'center',gap:mobile?8:6,flexWrap:'wrap',flexDirection:mobile?'column':'row'}}>
            <div style={{display:'flex',alignItems:'center',gap:6}}>
              <span style={{fontSize:11,color:C.sub}}>Write off ₹</span>
              <input type="number" placeholder="0" value={discounts[b.key]||''}
                onChange={e=>setDiscounts(d=>({...d,[b.key]:e.target.value}))}
                style={{width:70,padding:'4px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',textAlign:'right'}}
                onFocus={e=>e.target.style.borderColor=C.amber} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            </div>
            <div style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
              <span style={{fontSize:11,color:C.sub,marginLeft:mobile?0:10}}>Repair ₹</span>
              <input type="number" placeholder="0" value={repairs[b.key]||''}
                onChange={e=>setRepairs(d=>({...d,[b.key]:e.target.value}))}
                style={{width:70,padding:'4px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',textAlign:'right'}}
                onFocus={e=>e.target.style.borderColor=C.purple} onBlur={e=>e.target.style.borderColor=C.bdr}/>
              {parseFloat(repairs[b.key])>0&&<>
                <span style={{fontSize:10,color:C.muted}}>↳ Expense ₹</span>
                <input type="number" placeholder={repairs[b.key]} value={repairExpOv[b.key]||''}
                  onChange={e=>setRepairExpOv(d=>({...d,[b.key]:e.target.value}))}
                  style={{width:60,padding:'3px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:11,outline:'none',fontFamily:'inherit',textAlign:'right',color:C.muted}}
                  onFocus={e=>e.target.style.borderColor=C.purple} onBlur={e=>e.target.style.borderColor=C.bdr}/>
              </>}
            </div>
            {(parseFloat(discounts[b.key])>0||parseFloat(repairs[b.key])>0)&&<span style={{fontSize:11,color:C.amber,width:'100%'}}>→ net {fmt(Math.max(0,b.remaining-(parseFloat(discounts[b.key])||0)-(parseFloat(repairs[b.key])||0)))}</span>}
          </div>
        </div>
      ))}
      {discTotal>0&&<div style={{display:'flex',justifyContent:'space-between',alignItems:'center',
        padding:'8px 4px 0'}}>
        <span style={{fontSize:12,color:C.amber,fontWeight:600}}>Total write-off: {fmt(discTotal)}</span>
        <Btn onClick={doWriteOff} size="sm">Write Off {fmt(discTotal)}</Btn>
      </div>}
      {repairTotal>0&&<div style={{display:'flex',justifyContent:'space-between',alignItems:'center',
        padding:'8px 4px 0'}}>
        <span style={{fontSize:12,color:C.purple,fontWeight:600}}>Total repair expenditure: {fmt(repairTotal)}</span>
        <Btn onClick={doRepairExpense} size="sm">Record Repair Expenditure {fmt(repairTotal)}</Btn>
      </div>}
    </div>}

    {fuHistory.length>0&&<div style={{marginBottom:16}}>
      <button onClick={()=>setShowFUHistory(v=>!v)} style={{display:'flex',alignItems:'center',gap:6,background:'none',border:'none',cursor:'pointer',padding:0,fontFamily:'inherit'}}>
        <span style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>Follow-up Notes ({fuHistory.length})</span>
        <span style={{fontSize:11,color:C.muted}}>{showFUHistory?'▲ hide':'▼ show'}</span>
      </button>
      {showFUHistory&&<div style={{marginTop:8,display:'flex',flexDirection:'column',gap:6}}>
        {fuHistory.map(f=><div key={f.id} style={{padding:'8px 11px',borderRadius:7,background:'#F6F8FA',border:`1px solid ${C.bdr}`}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,marginBottom:3}}>
            <div style={{display:'flex',alignItems:'center',gap:5}}>
              <span style={{fontSize:11,fontWeight:700,padding:'2px 8px',borderRadius:20,background:(TAG_COLORS[f.tags?.[0]]||C.blue)+'18',color:TAG_COLORS[f.tags?.[0]]||C.blue}}>{f.label}</span>
              {f.type==='sales'&&<span style={{fontSize:10,fontWeight:700,padding:'2px 7px',borderRadius:20,background:'#0D948818',color:'#0D9488'}}>🛒 Sales</span>}
            </div>
            <span style={{fontSize:11,color:C.muted}}>{fmtD(f.date)}{f.status==='open'?' · open':''}</span>
          </div>
          <div style={{fontSize:12,color:C.txt,fontStyle:'italic'}}>"{f.response}"</div>
          {f.followUpDate&&<div style={{fontSize:11,color:C.green,fontWeight:600,marginTop:3}}>📅 Reminder {fmtD(f.followUpDate)}{f.wa&&<span style={{color:'#16A34A',marginLeft:8}}>📲 WhatsApp{f.waText?' (your message)':''}</span>}</div>}
        </div>)}
      </div>}
    </div>}

    <div style={{borderTop:`1px solid ${C.bdr}`,paddingTop:16,marginBottom:16}}>
      <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Set Follow-up Date</div>
      <div style={{display:'flex',gap:8,marginBottom:8}}>
        {[['payment','💰 Payment'],['sales','🛒 Sales']].map(([v,l])=>
          <button key={v} onClick={()=>setFuType(v)} style={{padding:'6px 12px',borderRadius:20,fontSize:12,fontWeight:600,
            cursor:'pointer',fontFamily:'inherit',border:`1.5px solid ${fuType===v?C.blue:C.bdr}`,
            background:fuType===v?C.blue+'15':'transparent',color:fuType===v?C.blue:C.sub}}>{l}</button>)}
      </div>
      <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
        <input type="date" value={fuDate} onChange={e=>setFuDate(e.target.value)}
          style={{padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'inherit',outline:'none',color:C.txt}}/>
        <input value={fuNote} onChange={e=>setFuNote(e.target.value)} placeholder="Note (optional)"
          style={{flex:1,minWidth:140,padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'inherit',outline:'none',color:C.txt}}/>
        <Btn onClick={setManualFollowUp} size="sm">Set Reminder</Btn>
      </div>
      <FuWaOption wa={fuWa} setWa={setFuWa} text={fuWaText} setText={setFuWaText}/>
    </div>

    <div style={{borderTop:`1px solid ${C.bdr}`,paddingTop:16}}>
      <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Capture Response</div>
      {!saved
        ?<>
          <textarea value={response} onChange={e=>setResponse(e.target.value)} rows={3}
            placeholder="What did they say? e.g. Will pay Monday / Already paid / Busy 2 days"
            style={{width:'100%',padding:'10px 12px',borderRadius:8,border:`1.5px solid ${C.bdr}`,
              fontSize:13,fontFamily:'inherit',resize:'none',outline:'none',boxSizing:'border-box',color:C.txt}}
            onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
          {response.trim()&&(()=>{const p=parseResponse(response);return <div style={{marginTop:6,display:'flex',gap:6,flexWrap:'wrap',alignItems:'center'}}>
            <span style={{fontSize:11,color:C.sub}}>Tag:</span>
            {p.tags.map(t=><span key={t} style={{fontSize:11,fontWeight:700,padding:'2px 9px',borderRadius:20,background:(TAG_COLORS[t]||C.blue)+'18',color:TAG_COLORS[t]||C.blue}}>{t}</span>)}
            {p.followUpDate&&<span style={{fontSize:11,color:C.green,fontWeight:600}}>📅 {fmtD(p.followUpDate)}</span>}
          </div>;})()} 
          <div style={{display:'flex',justifyContent:'flex-end',marginTop:10}}>
            <Btn onClick={saveResponse} size="sm">Save Response</Btn>
          </div>
        </>
        :<div style={{padding:'10px 14px',background:C.greenSoft,borderRadius:8,fontSize:13,color:C.green,fontWeight:600}}>✓ Response saved</div>
      }
    </div>
  </Modal>;
}

// Mobile Outstanding: a real party/days/amount table (not the generic
// CardTable card-per-row) — the user explicitly asked for a table here, like
// Mobile Inventory. Tapping a row opens OutstandingDetail directly, which
// already combines follow-up response capture with the WhatsApp
// payment-reminder link, so no separate drill-down step is needed (unlike
// Mobile Inventory's expand-then-ledger pattern) — "clicking the line item
// will open up follow up recording and send whatsapp message for payment
// reminder" is exactly what OutstandingDetail already does.
function MobileOutstandingTable({rows,amountOf,onRowClick,follow,onFollow}){
  if(!rows.length)return <div style={{padding:'30px 10px',textAlign:'center',color:C.sub,fontSize:13}}>No parties match the filter</div>;
  return <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
    <thead><tr style={{background:'#F6F8FA'}}>
      {['Party','Days','Amount'].map((h,i)=><th key={i} style={{padding:'8px 10px',textAlign:i===0?'left':'right',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`,whiteSpace:'nowrap'}}>{h}</th>)}
    </tr></thead>
    <tbody>
      {rows.map(p=>(
        <tr key={p.id} onClick={()=>onRowClick(p)} style={{borderBottom:`1px solid ${C.bdr}`,cursor:'pointer',
          background:p.isLighter?'#FAF5FF':p.overdueDays>90?C.redSoft:p.overdueDays>30?C.amberSoft:'transparent'}}>
          <td style={{padding:'9px 10px',fontWeight:600,color:C.txt}}>
            {p.name}
            <div style={{display:'flex',gap:5,marginTop:2,flexWrap:'wrap'}}>
              {p.isLighter&&<span style={{fontSize:9,background:'#FAF5FF',color:'#7C3AED',fontWeight:700,padding:'1px 6px',borderRadius:20,border:'1px solid #DDD6FE'}}>Lighter</span>}
              {p.notRecoverable&&<span style={{fontSize:9,background:'#F3F4F6',color:C.muted,fontWeight:700,padding:'1px 6px',borderRadius:20,border:`1px solid ${C.bdr}`}}>Not Recoverable</span>}
            </div>
            {onFollow&&<div style={{marginTop:3,fontWeight:400}}><FollowCell p={p} ag={(follow||{})[p.id]} onEdit={onFollow} compact/></div>}
          </td>
          <td style={{padding:'9px 10px',textAlign:'right',fontSize:11.5,fontWeight:700,whiteSpace:'nowrap',
            color:p.overdueDays>90?C.red:p.overdueDays>30?C.amber:p.isLighter?C.purple:C.green}}>
            {p.overdueDays>0?p.overdueDays+'d':(p.isLighter?'3d credit':'In credit')}
          </td>
          <td style={{padding:'9px 10px',textAlign:'right',fontWeight:800,whiteSpace:'nowrap',
            color:p.isLighter?'#7C3AED':C.red,fontVariantNumeric:'tabular-nums'}}>
            {fmt(amountOf(p))}
          </td>
        </tr>
      ))}
    </tbody>
  </table>;
}

// ── CAPTURED RESPONSES (shared by Outstanding + Sales Follow-up) ───────────────
// Request #3: "a place to see the captured responses in both sales follow up
// and outstandings" — OutstandingDetail/SalesFollowupDetail each already show
// a per-party history, but there was no single place to scan every response
// across ALL parties at once. This reads the same state.followups array both
// those per-party views write to, just unfiltered-by-party and with a
// type (Payment/Sales) toggle + search, newest first.
function AllResponsesModal({defaultType='all',onClose}){
  const mobile=useIsMobile();
  const[typeF,setTypeF]=useState(defaultType); // 'all' | 'payment' | 'sales'
  const[search,setSearch]=useState('');
  const rows=useMemo(()=>[...state.followups]
    .filter(f=>typeF==='all'||f.type===typeF)
    .filter(f=>!search||f.partyName?.toLowerCase().includes(search.toLowerCase())||f.response?.toLowerCase().includes(search.toLowerCase()))
    .sort((a,b)=>b.date.localeCompare(a.date)),
    [typeF,search]);
  return <Modal title="Captured Responses" onClose={onClose} width={560}>
    <div style={{display:'flex',gap:8,marginBottom:10,flexWrap:'wrap'}}>
      <Chip v="All" active={typeF==='all'} onClick={()=>setTypeF('all')}/>
      <Chip v="💰 Payment" active={typeF==='payment'} onClick={()=>setTypeF('payment')}/>
      <Chip v="🛒 Sales" active={typeF==='sales'} onClick={()=>setTypeF('sales')}/>
    </div>
    <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search party or response text…"
      style={{width:'100%',padding:'8px 12px',borderRadius:8,border:`1.5px solid ${C.bdr}`,fontSize:13,
        fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12,color:C.txt}}/>
    <div style={{maxHeight:mobile?'55vh':440,overflowY:'auto',display:'flex',flexDirection:'column',gap:6}}>
      {rows.length===0&&<div style={{padding:'24px 10px',textAlign:'center',color:C.sub,fontSize:13}}>No responses found</div>}
      {rows.map(f=><div key={f.id} style={{padding:'9px 12px',borderRadius:7,background:'#F6F8FA',border:`1px solid ${C.bdr}`}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,marginBottom:3,flexWrap:'wrap'}}>
          <div style={{display:'flex',alignItems:'center',gap:5,flexWrap:'wrap'}}>
            <span style={{fontWeight:700,color:C.txt,fontSize:13}}>{f.partyName}</span>
            <span style={{fontSize:11,fontWeight:700,padding:'2px 8px',borderRadius:20,background:(TAG_COLORS[f.tags?.[0]]||C.blue)+'18',color:TAG_COLORS[f.tags?.[0]]||C.blue}}>{f.label}</span>
            <span style={{fontSize:10,fontWeight:700,padding:'2px 7px',borderRadius:20,
              background:f.type==='sales'?'#0D948818':C.blueSoft,color:f.type==='sales'?'#0D9488':C.blue}}>
              {f.type==='sales'?'🛒 Sales':'💰 Payment'}
            </span>
          </div>
          <span style={{fontSize:11,color:C.muted,whiteSpace:'nowrap'}}>{fmtD(f.date)}{f.status==='open'?' · open':''}</span>
        </div>
        <div style={{fontSize:12,color:C.txt,fontStyle:'italic'}}>"{f.response}"</div>
        {f.followUpDate&&<div style={{fontSize:11,color:C.green,fontWeight:600,marginTop:3}}>📅 Reminder {fmtD(f.followUpDate)}{f.wa&&<span style={{color:'#16A34A',marginLeft:8}}>📲 WhatsApp{f.waText?' (your message)':''}</span>}</div>}
      </div>)}
    </div>
  </Modal>;
}

// ── OUTSTANDING ───────────────────────────────────────────────────────────────
// ── Follow-ups in the Outstanding list: the last WhatsApp (the agent's reminder or your own message) and the next one
// planned (from the WhatsApp agent's calendar, or a follow-up date you set), plus a quick editor for a party's follow-ups.
// The agent publishes the per-party facts with its calendar (agent_plan.plan.parties); without the agent only the ERP's
// own follow-up dates show.
function useAgentFollow(){
  const[info,setInfo]=useState({});
  useEffect(()=>{
    if(!supabase)return;
    let alive=true;
    const load=async()=>{ try{ const{data}=await supabase.from('agent_plan').select('plan').maybeSingle(); if(alive&&data&&data.plan)setInfo(data.plan.parties||{}); }catch{} };
    load(); const t=setInterval(()=>{ if(document.visibilityState!=='hidden')load(); },120000);
    return()=>{alive=false;clearInterval(t);};
  },[]);
  return info;
}
const shortD=iso=>{ try{ return new Date(iso).toLocaleDateString('en-IN',{day:'numeric',month:'short'}); }catch{ return ''; } };
const ymdShort=ymd=>ymd?new Date(ymd+'T00:00:00').toLocaleDateString('en-IN',{weekday:'short',day:'numeric',month:'short'}):'';
// what the Outstanding list shows for one party
function followFacts(p,ag){
  const a=ag||{}, todayY=today();
  const fu=state.followups.filter(f=>f.partyId===p.id&&f.status==='open'&&f.followUpDate&&f.followUpDate>=todayY).sort((x,y)=>x.followUpDate.localeCompare(y.followUpDate))[0];
  const last=[a.lastPay&&{at:a.lastPay.at,who:'Reminder',text:a.lastPay.text},a.lastYou&&{at:a.lastYou.at,who:'You',text:a.lastYou.text}].filter(Boolean).sort((x,y)=>y.at.localeCompare(x.at))[0]||null;
  let next=null;
  if(a.nextPay) next={day:a.nextPay,label:'WhatsApp reminder'};
  if(fu&&(!next||fu.followUpDate<=next.day)) next={day:fu.followUpDate,label:fu.wa?'WhatsApp (your follow-up)':'Your follow-up',fu};
  return{last,next,held:a.held||null,why:!next&&!a.held?a.why||null:null,tone:a.tone||null};
}
function FollowCell({p,ag,onEdit,compact}){
  const f=followFacts(p,ag);
  return <div onClick={e=>e.stopPropagation()} style={{fontSize:11.5,lineHeight:1.45,minWidth:compact?0:150}}>
    {f.last?<div title={f.last.text} style={{color:C.sub}}>Last: <b style={{color:C.txt}}>{shortD(f.last.at)}</b> · {f.last.who}</div>:<div style={{color:C.muted}}>No WhatsApp yet</div>}
    {f.next?<div title={f.next.fu?f.next.fu.response:''}>Next: <b style={{color:f.next.day<=today()?C.green:C.blue}}>{f.next.day<=today()?'Today':ymdShort(f.next.day)}</b> <span style={{color:C.sub}}>· {f.next.label}</span></div>
      :f.held?<div style={{color:C.amber}} title={f.held}>On hold: {f.held.length>42?f.held.slice(0,40)+'…':f.held}</div>
      :f.why?<div style={{color:C.muted}} title={f.why}>{f.why.length>42?f.why.slice(0,40)+'…':f.why}</div>:null}
    {f.tone==='firm'&&<span style={{fontSize:10,color:C.red,fontWeight:700}}>Firm tone </span>}
    <button onClick={()=>onEdit(p)} style={{all:'unset',cursor:'pointer',color:C.blue,fontWeight:600,fontSize:11.5}}>✎ Follow-up</button>
  </div>;
}
// add / change / close a party's follow-ups (same records as the party's detail screen and the WhatsApp agent use)
function FollowUpEditor({party,onClose}){
  const{toast,TC}=useToast();
  const[,bump]=useState(0);
  const open=state.followups.filter(f=>f.partyId===party.id&&f.status==='open'&&f.followUpDate).sort((a,b)=>a.followUpDate.localeCompare(b.followUpDate));
  const notes=state.followups.filter(f=>f.partyId===party.id&&f.response).sort((a,b)=>(b.date||'').localeCompare(a.date||'')).slice(0,4);
  const[edit,setEdit]=useState(null);           // {id|null, date, type, note, wa}
  const blank=()=>({id:null,date:'',type:'payment',note:'',wa:true});
  const saveFU=()=>{
    if(!edit.date)return toast('Pick a date','error');
    if(edit.wa&&edit.date<today())return toast('Pick today or a later date for the WhatsApp','error');
    if(edit.id){
      state.followups=state.followups.map(f=>f.id!==edit.id?f:{...f,followUpDate:edit.date,type:edit.type,response:edit.note.trim()||f.response,
        label:edit.type==='sales'?'Sales follow-up':'Payment follow-up',tags:[edit.type==='sales'?'sales-followup':'promise'],...(edit.wa?{wa:true,waText:f.waText||null}:{wa:false})});
    }else{
      state.followups=[{id:uid('FU'),partyId:party.id,partyName:party.name,date:today(),response:edit.note.trim()||(edit.type==='sales'?'Sales follow-up scheduled':'Payment follow-up scheduled'),
        tags:[edit.type==='sales'?'sales-followup':'promise'],followUpDate:edit.date,label:edit.type==='sales'?'Sales follow-up':'Payment follow-up',type:edit.type,status:'open',...(edit.wa?{wa:true,waText:null}:{})},...state.followups];
    }
    save.followups(); toast('Follow-up '+(edit.id?'changed':'set')+' for '+fmtD(edit.date)+(edit.wa?' · the WhatsApp goes that day after you approve it':'')+' ✓'); setEdit(null); bump(n=>n+1);
  };
  const closeFU=f=>{ state.followups=state.followups.map(x=>x.id===f.id?{...x,status:'done'}:x); save.followups(); toast('Follow-up closed'); bump(n=>n+1); };
  const inp={padding:'6px 9px',border:`1px solid ${C.bdr}`,borderRadius:7,fontFamily:'inherit',fontSize:13,boxSizing:'border-box'};
  return <Modal title={'Follow-ups — '+party.name} onClose={onClose} width={480}>
    <TC/>
    <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:6}}>Coming up</div>
    {!open.length&&<div style={{fontSize:13,color:C.sub,marginBottom:8}}>No follow-up date set. The WhatsApp agent follows its usual pace for them.</div>}
    {open.map(f=><div key={f.id} style={{display:'flex',justifyContent:'space-between',gap:8,alignItems:'center',padding:'8px 0',borderTop:`1px solid ${C.bdr}`,flexWrap:'wrap'}}>
      <div style={{minWidth:0,flex:1}}>
        <b style={{fontSize:13}}>{ymdShort(f.followUpDate)}</b> <Badge v={f.type==='sales'?'Sales':'Payment'} color={f.type==='sales'?'purple':'amber'}/>{f.wa&&<span style={{fontSize:11,color:C.green,marginLeft:6}}>💬 WhatsApp</span>}
        {f.response&&<div style={{fontSize:12,color:C.sub}}>{f.response}</div>}
      </div>
      <div style={{display:'flex',gap:6}}>
        <Btn size="sm" variant="secondary" onClick={()=>setEdit({id:f.id,date:f.followUpDate,type:f.type||'payment',note:/scheduled$/.test(f.response||'')?'':f.response||'',wa:!!f.wa})}>Change</Btn>
        <Btn size="sm" variant="ghost" onClick={()=>closeFU(f)}>Done</Btn>
      </div>
    </div>)}
    {!edit&&<div style={{marginTop:10}}><Btn size="sm" onClick={()=>setEdit(blank())}>＋ Add a follow-up</Btn></div>}
    {edit&&<div style={{marginTop:10,padding:10,border:`1px solid ${C.bdr}`,borderRadius:8,background:C.bg}}>
      <div style={{fontWeight:700,fontSize:13,marginBottom:8}}>{edit.id?'Change follow-up':'New follow-up'}</div>
      <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center',marginBottom:8}}>
        <input type="date" value={edit.date} min={today()} onChange={e=>setEdit({...edit,date:e.target.value})} style={inp}/>
        {[[1,'Tomorrow'],[3,'+3 days'],[7,'+1 week'],[15,'+15 days']].map(([n,l])=><button key={n} onClick={()=>{const d=new Date();d.setDate(d.getDate()+n);setEdit({...edit,date:d.toISOString().slice(0,10)});}} style={{...inp,padding:'4px 8px',cursor:'pointer',background:C.surf,fontSize:12}}>{l}</button>)}
      </div>
      <div style={{display:'flex',gap:12,fontSize:13,marginBottom:8}}>
        {[['payment','Payment'],['sales','Sales']].map(([v,l])=><label key={v} style={{display:'flex',gap:4,alignItems:'center'}}><input type="radio" checked={edit.type===v} onChange={()=>setEdit({...edit,type:v})}/>{l}</label>)}
        <label style={{display:'flex',gap:4,alignItems:'center'}}><input type="checkbox" checked={edit.wa} onChange={e=>setEdit({...edit,wa:e.target.checked})}/>Send WhatsApp that day</label>
      </div>
      <textarea rows={2} value={edit.note} onChange={e=>setEdit({...edit,note:e.target.value})} placeholder="Note (optional) — e.g. said he will pay after Diwali" style={{...inp,width:'100%',resize:'vertical'}}/>
      <div style={{display:'flex',gap:8,marginTop:8}}><Btn size="sm" onClick={saveFU}>Save</Btn><Btn size="sm" variant="ghost" onClick={()=>setEdit(null)}>Cancel</Btn></div>
    </div>}
    {notes.length>0&&<div style={{marginTop:14}}>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:4}}>Recent notes</div>
      {notes.map(f=><div key={f.id} style={{fontSize:12,padding:'4px 0',color:C.sub}}><b style={{color:C.txt}}>{fmtD(f.date)}</b> — {f.response}</div>)}
    </div>}
  </Modal>;
}

function Outstanding(){
  const mobile=useIsMobile();
  const[routeF,setRouteF]=useState('');   // '' | 'CG North' | 'CG South' | 'Odisha' | 'Raipur' | 'Lighter'
  const[ageF,setAgeF]    =useState('');   // '' | '0-30' | '30-60' | '60+'
  const[profile,setProfile]=useState(null);
  const[search,setSearch]=useState('');
  const[detail,setDetail]=useState(null);
  const[cityView,setCityView]=useState(false);
  const[showCityOrder,setShowCityOrder]=useState(false);
  const[showResponses,setShowResponses]=useState(false);
  const agFollow=useAgentFollow();
  const[fuFor,setFuFor]=useState(null);

  // All parties with OD (full unfiltered list for summary cards)
  const allOD=useMemo(()=>{
    return state.parties.filter(isCustomerParty).map(p=>{
      // getPartyBills does FIFO payment allocation against the oldest bill first
      // and computes overdue from the real current date — the old static
      // PARTY_INVOICES[3] day-count was frozen at whenever the historical data
      // was generated and never accounted for payments made since, so it drifted
      // stale (wrong bucket) as real time passed and payments came in.
      const bills=getPartyBills(p).filter(b=>b.remaining>0.5);
      const od=bills.reduce((s,b)=>s+b.remaining,0);
      // getPartyBills stamps any opening-balance excess with a synthetic
      // 1900-01-01 date so it sorts first for FIFO payment purposes — that's
      // fine for payment order, but "days since 1900" is nonsense for the age
      // bucket, so pick the oldest bill with a real invoice date instead.
      const realBills=bills.filter(b=>b.date!=='1900-01-01');
      // Split outstanding by EACH bill's own overdue status, not the party's
      // oldest bill — a party with one within-credit invoice and one overdue
      // invoice must contribute to both buckets separately, otherwise the
      // whole balance gets dumped into whichever bucket the oldest bill lands
      // in and the age-bucket totals overstate one bucket at the other's expense.
      const withinAmt=bills.filter(b=>b.overdue<=0).reduce((s,b)=>s+b.remaining,0);
      const overdue030Amt=bills.filter(b=>b.overdue>0&&b.overdue<=30).reduce((s,b)=>s+b.remaining,0);
      const overdue31Amt=bills.filter(b=>b.overdue>30).reduce((s,b)=>s+b.remaining,0);
      // 'both'-type parties (buy from AND sell to): the headline "amount owed"
      // here is the single netted balance (sales owed to us minus purchases we
      // owe them), per the single-ledger redesign — NOT the gross sales-only
      // total, so a party we net owe doesn't wrongly show as owing us. The
      // per-bill aging buckets above stay GROSS (real invoice dates/amounts) —
      // that's a collections-risk signal about which actual sales invoices are
      // overdue, which netting against unrelated purchase payments would
      // corrupt — but their total is rescaled to match the netted headline so
      // the bucket breakdown still adds up to `od` on screen.
      let net=od;
      if(p.type==='both'){
        net=getPartyNetBal(p.id);
        const factor=od>0?Math.max(0,net)/od:0;
        return{...p,od:Math.max(0,net),overdueDays:realBills.length?realBills[0].overdue:0,
          withinAmt:withinAmt*factor,overdue030Amt:overdue030Amt*factor,overdue31Amt:overdue31Amt*factor,
          isLighter:p.credit===3,notRecoverable:!!p.notRecoverable};
      }
      return{...p,od,overdueDays:realBills.length?realBills[0].overdue:0,withinAmt,overdue030Amt,overdue31Amt,isLighter:p.credit===3,notRecoverable:!!p.notRecoverable};
    }).filter(p=>p.od>0);
  },[state.payments.length,state.sales.length,state.txns.length,state.parties]);

  // Which per-bill bucket amount a given ageF corresponds to, if any (the
  // three amount buckets only — Not Recoverable isn't bill-split).
  const isAmountBucket = f => f==='within-credit'||f==='0-30'||f==='31+';
  const bucketAmt = (p,f) => f==='within-credit'?p.withinAmt:f==='0-30'?p.overdue030Amt:p.overdue31Amt;

  // Filtered list (applies route + age + search filters). A party matches an
  // amount bucket if ANY of its bills fall in that bucket — the same party
  // can show up under more than one bucket when its invoices span both.
  const odList=useMemo(()=>allOD.filter(p=>{
    const routeMatch = !routeF ||(routeF==='Lighter'?p.isLighter&&!p.notRecoverable:p.route===routeF&&!p.isLighter&&!p.notRecoverable);
    // Not Recoverable parties are hidden from the plain, unfiltered list —
    // they only surface via the dedicated "🚫 Not Recoverable" bucket below,
    // same as they're already excluded from the route/Lighter cards above.
    const ageMatch   = !ageF  ?!p.notRecoverable:(ageF==='not-recoverable'?p.notRecoverable:!p.notRecoverable&&bucketAmt(p,ageF)>0.5);
    const srchMatch  = !search||p.name.toLowerCase().includes(search.toLowerCase())||p.city?.toLowerCase().includes(search.toLowerCase());
    return routeMatch&&ageMatch&&srchMatch;
  }).sort((a,b)=>b.overdueDays-a.overdueDays||b.od-a.od),[allOD,routeF,ageF,search]);

  // When an amount bucket is active, sum that bucket's portion (not the
  // party's full OD) so this total matches the bucket card above it.
  const total=useMemo(()=>{
    if(isAmountBucket(ageF)) return odList.reduce((s,p)=>s+bucketAmt(p,ageF),0);
    return odList.reduce((s,p)=>s+p.od,0);
  },[odList,ageF]);

  // Summary by segment (always from allOD, unfiltered) — route/lighter only;
  // Not Recoverable lives in the age-bucket row below instead (2nd filter level).
  const segments=useMemo(()=>{
    const regular=allOD.filter(p=>!p.isLighter&&!p.notRecoverable);
    const lighter=allOD.filter(p=>p.isLighter&&!p.notRecoverable);
    const byRoute=ROUTES.map(r=>{
      const ps=regular.filter(p=>p.route===r);
      return{id:r,label:r,total:ps.reduce((s,p)=>s+p.od,0),count:ps.length,
        color:r==='CG North'?C.blue:r==='CG South'?C.green:r==='Odisha'?C.amber:C.purple};
    }).filter(x=>x.count>0);
    const lighterSeg={id:'Lighter',label:'Lighter Dues',total:lighter.reduce((s,p)=>s+p.od,0),count:lighter.length,color:'#7C3AED'};
    const segs=[...byRoute];
    if(lighterSeg.count>0)segs.push(lighterSeg);
    return segs;
  },[allOD]);

  const grandTotal=allOD.reduce((s,p)=>s+p.od,0);

  // Scope the age-bucket row to whichever route/Lighter card is selected up
  // top, so the breakup reflects that region instead of always the global
  // total. Not Recoverable still needs a region's own not-recoverable parties
  // included here (they're excluded from the route cards above), so this
  // matches purely on region/Lighter, not on the notRecoverable flag.
  const regionOD=useMemo(()=>{
    if(!routeF) return allOD;
    if(routeF==='Lighter') return allOD.filter(p=>p.isLighter);
    return allOD.filter(p=>p.route===routeF&&!p.isLighter);
  },[allOD,routeF]);

  // Second-level filter row: within-credit / 0-30 overdue / 31+ overdue / Not
  // Recoverable — mutually exclusive with each other and with the route row.
  // The three amount buckets sum each party's bill-level split (withinAmt /
  // overdue030Amt / overdue31Amt) rather than the whole party OD, so a party
  // with one within-credit invoice and one overdue invoice contributes the
  // right amount to each bucket instead of dumping its whole balance into one.
  const ageBuckets=useMemo(()=>{
    const recoverable=regionOD.filter(p=>!p.notRecoverable);
    const notRecoverablePs=regionOD.filter(p=>p.notRecoverable);
    return [
      {id:'within-credit',  label:'Within Credit Period', color:C.green,
        total:recoverable.reduce((s,p)=>s+p.withinAmt,0),    count:recoverable.filter(p=>p.withinAmt>0.5).length},
      {id:'0-30',           label:'0–30 Days Overdue',    color:C.amber,
        total:recoverable.reduce((s,p)=>s+p.overdue030Amt,0),count:recoverable.filter(p=>p.overdue030Amt>0.5).length},
      {id:'31+',            label:'31+ Days Overdue',     color:C.red,
        total:recoverable.reduce((s,p)=>s+p.overdue31Amt,0), count:recoverable.filter(p=>p.overdue31Amt>0.5).length},
      {id:'not-recoverable',label:'🚫 Not Recoverable',   color:C.muted,
        total:notRecoverablePs.reduce((s,p)=>s+p.od,0),      count:notRecoverablePs.length},
    ];
  },[regionOD]);

  const setRouteFilter = r => { setRouteF(routeF===r?'':r); setAgeF(''); };
  const setAgeFilter   = a => { setAgeF(ageF===a?'':a);     };

  // City breakdown — grouped from whatever's currently filtered (odList), so
  // it respects the route/age filters already on screen rather than always
  // showing every city. Sorted highest-total first: when visiting a city for
  // collection, that's the order worth checking off first.
  const partyAmt = p => isAmountBucket(ageF)?bucketAmt(p,ageF):p.od;
  // Cities the user has manually ordered (state.cityOrder, set via
  // CityOrderModal) come first in that exact sequence — matching the actual
  // route walked on a collection trip — with any city not yet placed in the
  // route falling after, ranked by total due like before.
  const cityRouteIdx = city => { const i=(state.cityOrder||[]).indexOf(city); return i===-1?Infinity:i; };
  const byCity=useMemo(()=>{
    const map={};
    for(const p of odList){
      const city=p.city||'Unknown';
      if(!map[city])map[city]={city,parties:[],total:0};
      map[city].parties.push(p);
      map[city].total+=partyAmt(p);
    }
    return Object.values(map).map(c=>({...c,parties:[...c.parties].sort((a,b)=>partyAmt(b)-partyAmt(a))}))
      .sort((a,b)=>{
        const ia=cityRouteIdx(a.city),ib=cityRouteIdx(b.city);
        return ia!==ib?ia-ib:b.total-a.total;
      });
  },[odList,ageF,state.cityOrder]);

  // Plain-text collection lists, meant to be shared with whoever's doing the
  // rounds (self, a collection agent) rather than sent to one specific
  // customer — wa.me with no phone number opens WhatsApp's own contact/group
  // picker instead of presetting a recipient.
  const cityMsg = c => {
    const lines=c.parties.map((p,i)=>(i+1)+'. '+p.name+(p.city?'':'')+' — '+fmt(partyAmt(p))+(p.overdueDays>0?' ('+p.overdueDays+'d overdue)':'')).join('\n');
    return '📍 *'+c.city+'* — Collection List\nTotal: *'+fmt(c.total)+'* from '+c.parties.length+(c.parties.length===1?' party':' parties')+'\n\n'+lines;
  };
  const shareCity = c => window.open('https://wa.me/?text='+encodeURIComponent(cityMsg(c)),'_blank');
  const shareAllCities = () => {
    const grand=byCity.reduce((s,c)=>s+c.total,0);
    const header='🧾 *Outstanding Collection List*\nTotal: *'+fmt(grand)+'* across '+byCity.length+(byCity.length===1?' city':' cities');
    const body=byCity.map(cityMsg).join('\n\n──────────\n\n');
    window.open('https://wa.me/?text='+encodeURIComponent(header+'\n\n'+body),'_blank');
  };

  return <div>
    {profile&&<PartyLedger party={profile} onClose={()=>setProfile(null)}/>}
    {detail&&<OutstandingDetail party={detail.party} od={detail.od} onClose={()=>setDetail(null)}/>}
    {showCityOrder&&<CityOrderModal cities={byCity.map(c=>c.city)} onClose={()=>setShowCityOrder(false)}/>}
    {showResponses&&<AllResponsesModal defaultType="payment" onClose={()=>setShowResponses(false)}/>}
    {fuFor&&<FollowUpEditor party={fuFor} onClose={()=>setFuFor(null)}/>}

    <SectionHead title="Outstanding"
      sub={(routeF||ageF)?`${odList.length} parties · ${fmtL(total)} (filtered)`:  `${allOD.length} parties · ${fmtL(grandTotal)}`}
      action={<Btn onClick={()=>setShowResponses(true)} size="sm" variant="secondary">📋 Captured Responses</Btn>}/>

    {/* Route + Lighter summary cards — clickable */}
    <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(140px,1fr))',gap:10,marginBottom:14}}>
      {/* Grand total card */}
      <button onClick={()=>{setRouteF('');setAgeF('');setSearch('');}} style={{
        padding:'13px 16px',borderRadius:8,cursor:'pointer',fontFamily:'inherit',textAlign:'left',
        border:`2px solid ${!routeF&&!ageF?C.red:C.bdr}`,
        background:!routeF&&!ageF?C.redSoft:C.surf,transition:'all .15s'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:4}}>Total Due</div>
        <div style={{fontSize:18,fontWeight:800,color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmtL(grandTotal)}</div>
        <div style={{fontSize:11,color:C.muted,marginTop:2}}>{allOD.length} parties</div>
      </button>
      {/* Per-segment cards */}
      {segments.map(seg=>(
        <button key={seg.id} onClick={()=>setRouteFilter(seg.id)} style={{
          padding:'13px 16px',borderRadius:8,cursor:'pointer',fontFamily:'inherit',textAlign:'left',
          border:`2px solid ${routeF===seg.id?seg.color:C.bdr}`,
          background:routeF===seg.id?seg.color+'12':C.surf,transition:'all .15s'}}>
          <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:4}}>
            {seg.id==='Lighter'?'🕯 Lighter':seg.label}
          </div>
          <div style={{fontSize:18,fontWeight:800,color:seg.color,fontVariantNumeric:'tabular-nums'}}>{fmtL(seg.total)}</div>
          <div style={{fontSize:11,color:C.muted,marginTop:2}}>{seg.count} parties</div>
        </button>
      ))}
    </div>

    {/* Aging bucket cards — clickable (2nd-level filter: within-credit / 0-30 / 31+ / Not Recoverable) */}
    <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(150px,1fr))',gap:10,marginBottom:14}}>
      {ageBuckets.map(b=>(
        <button key={b.id} onClick={()=>setAgeFilter(b.id)} style={{
          padding:'12px 16px',borderRadius:8,cursor:'pointer',fontFamily:'inherit',textAlign:'left',
          border:`2px solid ${ageF===b.id?b.color:C.bdr}`,
          background:ageF===b.id?b.color+'12':C.surf,transition:'all .15s'}}>
          <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:4}}>{b.label}</div>
          <div style={{fontSize:18,fontWeight:800,color:b.color,fontVariantNumeric:'tabular-nums'}}>{fmtL(b.total)}</div>
          <div style={{fontSize:11,color:C.muted,marginTop:2}}>{b.count} parties</div>
        </button>
      ))}
    </div>

    {/* Active filter banner */}
    {(routeF||ageF)&&<div style={{display:'flex',alignItems:mobile?'flex-start':'center',gap:8,marginBottom:10,padding:'8px 14px',
      background:C.blueSoft,borderRadius:8,border:`1px solid ${C.blue}20`,fontSize:12,flexDirection:mobile?'column':'row'}}>
      <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
        <span style={{color:C.blue,fontWeight:600}}>Showing:</span>
        {routeF&&<span style={{background:C.blue,color:'#fff',padding:'2px 9px',borderRadius:20,fontSize:11,fontWeight:600}}>{routeF}</span>}
        {ageF&&<span style={{background:C.amber,color:'#fff',padding:'2px 9px',borderRadius:20,fontSize:11,fontWeight:600}}>{ageF}</span>}
      </div>
      <button onClick={()=>{setRouteF('');setAgeF('');}} style={{marginLeft:mobile?0:'auto',alignSelf:mobile?'flex-end':'auto',background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.sub,fontFamily:'inherit'}}>Clear filters ✕</button>
    </div>}

    {/* Search */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'8px 12px',marginBottom:12}}>
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search party or city…"
        style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>

    {/* By Party / By City toggle + consolidated share — city view exists for
        collection trips: check every party in a city off in one place, and
        share the whole list (or just one city's) to WhatsApp beforehand. */}
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12,flexWrap:'wrap',gap:8}}>
      <div style={{display:'flex',gap:8}}>
        <Chip v="By Party" active={!cityView} onClick={()=>setCityView(false)}/>
        <Chip v="By City" active={cityView} onClick={()=>setCityView(true)}/>
      </div>
      {cityView&&byCity.length>0&&<div style={{display:'flex',gap:8}}>
        <button onClick={()=>setShowCityOrder(true)} style={{display:'inline-flex',alignItems:'center',gap:6,padding:'7px 14px',
          borderRadius:7,border:`1.5px solid ${C.bdr}`,color:C.sub,background:C.surf,cursor:'pointer',fontSize:12,fontWeight:700,fontFamily:'inherit'}}>
          ↕️ Reorder Route
        </button>
        <button onClick={shareAllCities} style={{display:'inline-flex',alignItems:'center',gap:6,padding:'7px 14px',
          borderRadius:7,border:'1.5px solid #25D366',color:'#15803D',background:'#F0FDF4',cursor:'pointer',fontSize:12,fontWeight:700,fontFamily:'inherit'}}>
          📲 Share All Cities (Consolidated)
        </button>
      </div>}
    </div>

    {cityView?
    /* City-grouped view */
    <div style={{display:'flex',flexDirection:'column',gap:14}}>
      {byCity.length===0&&<div style={{padding:'40px',textAlign:'center',color:C.muted,background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`}}>No parties match the filter</div>}
      {byCity.map(c=>(
        <div key={c.city} style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'10px 14px',background:'#F6F8FA',borderBottom:`1px solid ${C.bdr}`}}>
            <div>
              <span style={{fontWeight:700,color:C.txt,fontSize:14}}>📍 {c.city}</span>
              <span style={{fontSize:12,color:C.sub,marginLeft:8}}>{c.parties.length} {c.parties.length===1?'party':'parties'} · <b style={{color:C.red}}>{fmtL(c.total)}</b></span>
            </div>
            <button onClick={()=>shareCity(c)} style={{display:'inline-flex',alignItems:'center',gap:5,padding:'5px 12px',
              borderRadius:6,border:'1.5px solid #25D366',color:'#15803D',background:'#F0FDF4',cursor:'pointer',fontSize:11,fontWeight:700,fontFamily:'inherit'}}>
              📲 Share
            </button>
          </div>
          {mobile?<MobileOutstandingTable rows={c.parties} amountOf={partyAmt} onRowClick={p=>setDetail({party:p,od:p.ob})} follow={agFollow} onFollow={setFuFor}/>:
          <CardTable mobile={mobile} rows={c.parties} keyFn={p=>p.id} onRowClick={p=>setDetail({party:p,od:p.ob})}
            rowStyle={p=>({background:p.isLighter?'#FAF5FF':p.overdueDays>90?C.redSoft:p.overdueDays>30?C.amberSoft:'transparent'})}
            columns={[
              {key:'idx',label:'#',render:(p,i)=><span style={{color:C.muted,fontSize:11}}>{i+1}</span>,hideOnMobile:true},
              {key:'party',label:'Party',render:p=>{
                const lastFU=state.followups.find(f=>f.partyId===p.id&&f.status==='open');
                return <div onClick={e=>{e.stopPropagation();setProfile(p);}}>
                  <div style={{fontWeight:600,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted',fontSize:13}}>{p.name}</div>
                  <div style={{display:'flex',gap:6,marginTop:2,flexWrap:'wrap'}}>
                    {p.isLighter&&<span style={{fontSize:10,background:'#FAF5FF',color:'#7C3AED',fontWeight:700,padding:'1px 7px',borderRadius:20,border:'1px solid #DDD6FE'}}>Lighter</span>}
                    {p.notRecoverable&&<span style={{fontSize:10,background:'#F3F4F6',color:C.muted,fontWeight:700,padding:'1px 7px',borderRadius:20,border:`1px solid ${C.bdr}`}}>Not Recoverable</span>}
                    {lastFU&&<span style={{fontSize:10,color:TAG_COLORS[lastFU.tags[0]]||C.blue,fontWeight:600}}>{lastFU.label}</span>}
                  </div>
                </div>;
              }},
              {key:'overdue',label:'Overdue',render:p=>p.overdueDays>0
                ?<span style={{fontWeight:700,fontSize:12,color:p.overdueDays>90?C.red:p.overdueDays>30?C.amber:C.sub}}>{p.overdueDays}d overdue</span>
                :<span style={{fontSize:12,color:p.isLighter?C.purple:C.green,fontWeight:600}}>{p.isLighter?'3d credit':'In credit'}</span>},
              {key:'follow',label:'Follow-up',render:p=><FollowCell p={p} ag={agFollow[p.id]} onEdit={setFuFor}/>},
              {key:'amt',label:'Outstanding',align:'right',render:p=>
                <span style={{fontWeight:800,color:p.isLighter?'#7C3AED':C.red,fontVariantNumeric:'tabular-nums',fontSize:14,whiteSpace:'nowrap'}}>{fmt(partyAmt(p))}</span>},
            ]}/>}
        </div>
      ))}
    </div>
    :<>
    {/* Party table */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      {mobile?<MobileOutstandingTable rows={odList} amountOf={partyAmt} onRowClick={p=>setDetail({party:p,od:p.ob})} follow={agFollow} onFollow={setFuFor}/>:
      <CardTable mobile={mobile} rows={odList} keyFn={(p,i)=>p.id||i} emptyLabel="No parties match the filter"
        onRowClick={p=>setDetail({party:p,od:p.ob})}
        rowStyle={p=>({background:p.isLighter?'#FAF5FF':p.overdueDays>90?C.redSoft:p.overdueDays>30?C.amberSoft:'transparent'})}
        columns={[
          {key:'idx',label:'#',render:(p,i)=><span style={{color:C.muted,fontSize:11}}>{i+1}</span>,hideOnMobile:true},
          {key:'party',label:'Party',render:p=>{
            const lastFU=state.followups.find(f=>f.partyId===p.id&&f.status==='open');
            return <div onClick={e=>{e.stopPropagation();setProfile(p);}}>
              <div style={{fontWeight:600,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}}>{p.name}</div>
              <div style={{display:'flex',gap:6,marginTop:2,flexWrap:'wrap'}}>
                {p.isLighter&&<span style={{fontSize:10,background:'#FAF5FF',color:'#7C3AED',fontWeight:700,padding:'1px 7px',borderRadius:20,border:'1px solid #DDD6FE'}}>Lighter</span>}
                {p.notRecoverable&&<span style={{fontSize:10,background:'#F3F4F6',color:C.muted,fontWeight:700,padding:'1px 7px',borderRadius:20,border:`1px solid ${C.bdr}`}}>Not Recoverable</span>}
                {lastFU&&<span style={{fontSize:10,color:TAG_COLORS[lastFU.tags[0]]||C.blue,fontWeight:600}}>{lastFU.label}</span>}
              </div>
            </div>;
          }},
          {key:'city',label:'City',render:p=><span style={{color:C.sub,fontSize:12}}>{p.city||'—'}</span>},
          {key:'route',label:'Route',render:p=><Badge v={p.isLighter?'Raipur':p.route||'—'} color={p.route==='CG North'?'blue':p.route==='CG South'?'green':p.route==='Odisha'?'amber':'gray'}/>},
          {key:'overdue',label:'Overdue',render:p=>p.overdueDays>0
            ?<span style={{fontWeight:700,fontSize:12,color:p.overdueDays>90?C.red:p.overdueDays>30?C.amber:C.sub}}>{p.overdueDays}d overdue</span>
            :<span style={{fontSize:12,color:p.isLighter?C.purple:C.green,fontWeight:600}}>{p.isLighter?'3d credit':'In credit'}</span>},
          {key:'follow',label:'Follow-up',render:p=><FollowCell p={p} ag={agFollow[p.id]} onEdit={setFuFor}/>},
          {key:'amt',label:'Outstanding',align:'right',render:p=><>
            <span style={{fontWeight:800,color:p.isLighter?'#7C3AED':C.red,fontVariantNumeric:'tabular-nums',fontSize:14}}>{fmt(isAmountBucket(ageF)?bucketAmt(p,ageF):p.od)}</span>
            {isAmountBucket(ageF)&&p.od!==bucketAmt(p,ageF)&&<div style={{fontSize:10,fontWeight:600,color:C.muted}}>of {fmt(p.od)}</div>}
          </>},
          {key:'wa',label:'WA',align:'center',render:p=>{
            const pBills=getPartyBills(p).filter(b=>b.remaining>0.5);
            const pInvDetails=pBills.map(b=>'• '+fmtD(b.date)+' — '+fmt(b.remaining)+' ('+b.daysSince+'d from invoice)').join('\n');
            const waMsg=applyTemplate('payment',{partyName:p.name,amount:fmt(p.od),invoiceDetails:pInvDetails});
            return <div onClick={e=>e.stopPropagation()}>
              {p.phone
                ?<a href={'https://wa.me/91'+p.phone+'?text='+encodeURIComponent(waMsg)} target="_blank" rel="noreferrer" title={'Send to '+p.phone}
                    style={{display:'inline-flex',alignItems:'center',gap:5,padding:'5px 10px',
                      borderRadius:6,border:'1.5px solid #25D366',color:'#15803D',
                      textDecoration:'none',fontSize:12,fontWeight:700,background:'#F0FDF4'}}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                      <path d="M17.47 14.38c-.3-.15-1.77-.87-2.04-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.17-.17.2-.35.22-.65.07-.3-.15-1.26-.46-2.4-1.47-.89-.79-1.49-1.76-1.66-2.06-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.07-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51-.17-.01-.37-.01-.57-.01-.2 0-.52.07-.79.37-.27.3-1.04 1.01-1.04 2.47 0 1.46 1.07 2.87 1.22 3.07.15.2 2.1 3.2 5.08 4.49.71.31 1.26.5 1.69.64.71.22 1.36.19 1.87.11.57-.08 1.77-.72 2.02-1.42.25-.7.25-1.3.17-1.42-.07-.13-.27-.2-.57-.35z"/>
                      <path d="M12 2C6.48 2 2 6.48 2 12c0 1.85.5 3.58 1.37 5.07L2 22l5.07-1.35C8.5 21.5 10.22 22 12 22c5.52 0 10-4.48 10-10S17.52 2 12 2z" fillRule="evenodd"/>
                    </svg>WA
                  </a>
                :<span style={{fontSize:11,color:C.muted}}>—</span>}
            </div>;
          }},
        ]}/>}
    </div>
    </>}
  </div>;
}

// Lets the user set the order cities appear in throughout the city-wise
// Outstanding view (and its WhatsApp shares) to match the actual route they
// walk on a collection trip, rather than always ranking by amount due.
// Persisted in state.cityOrder (a plain array of city names) — cities not
// yet placed keep falling back to amount-desc order, so a newly-appearing
// city is never lost, just unordered until added here.
function CityOrderModal({cities,onClose}){
  const[order,setOrder]=useState(()=>{
    const saved=(state.cityOrder||[]).filter(c=>cities.includes(c));
    const rest=cities.filter(c=>!saved.includes(c));
    return [...saved,...rest];
  });
  const move=(i,dir)=>{
    const j=i+dir;
    if(j<0||j>=order.length)return;
    const next=[...order];
    [next[i],next[j]]=[next[j],next[i]];
    setOrder(next);
  };
  const doSave=()=>{
    state.cityOrder=order;
    save.cityOrder();
    onClose?.();
  };
  return <Modal title="Reorder Cities — Collection Route" onClose={onClose} width={440}>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Set the order you visit cities for collection. Applies to the city-wise Outstanding list and its WhatsApp shares.</div>
    <div style={{maxHeight:380,overflowY:'auto',border:`1px solid ${C.bdr}`,borderRadius:8}}>
      {order.map((c,i)=><div key={c} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'9px 12px',borderBottom:i<order.length-1?`1px solid ${C.bdr}`:'none'}}>
        <div style={{display:'flex',alignItems:'center',gap:8}}>
          <span style={{fontSize:11,color:C.muted,width:18,textAlign:'right'}}>{i+1}.</span>
          <span style={{fontWeight:600,fontSize:13,color:C.txt}}>{c}</span>
        </div>
        <div style={{display:'flex',gap:4}}>
          <button onClick={()=>move(i,-1)} disabled={i===0} style={{width:26,height:26,borderRadius:6,border:`1px solid ${C.bdr}`,background:i===0?'#F6F8FA':C.surf,color:i===0?C.muted:C.txt,cursor:i===0?'default':'pointer',fontFamily:'inherit'}}>↑</button>
          <button onClick={()=>move(i,1)} disabled={i===order.length-1} style={{width:26,height:26,borderRadius:6,border:`1px solid ${C.bdr}`,background:i===order.length-1?'#F6F8FA':C.surf,color:i===order.length-1?C.muted:C.txt,cursor:i===order.length-1?'default':'pointer',fontFamily:'inherit'}}>↓</button>
        </div>
      </div>)}
    </div>
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:14}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doSave}>Save Order</Btn>
    </div>
  </Modal>;
}

// ── SALES FOLLOW-UP MODULE (request #2) ─────────────────────────────────────
// Customers who haven't bought anything in 30+ days, most-delayed first — a
// rotating outreach queue, not a static list: Hide drops a customer out for
// good, Skip/Set Follow-up Date drop them out until a chosen date, at which
// point they resurface at the very TOP (ahead of everyone ranked purely by
// days-since-last-sale) — see getSalesFollowupCandidates() in store.js for
// the actual rotation rule.
function SalesFollowupDetail({row,onClose,onChanged}){
  const party=state.parties.find(p=>p.id===row.partyId);
  const[response,setResponse]=useState('');
  const[saved,setSaved]=useState(false);
  const[fuDate,setFuDate]=useState('');
  const[fuNote,setFuNote]=useState('');
  const[fuWa,setFuWa]=useState(true);const[fuWaText,setFuWaText]=useState('');
  const{toast,TC}=useToast();
  const fuHistory=useMemo(()=>[...state.followups].filter(f=>f.partyId===row.partyId&&f.type==='sales').sort((a,b)=>b.date.localeCompare(a.date)),[]);
  // Last item bought — for the WhatsApp follow-up template ("aapki last
  // purchase X thi Y ko") and for context in the detail header.
  const lastSale=useMemo(()=>{
    const ps=state.sales.filter(s=>s.partyId===row.partyId&&s.type!=='return').sort((a,b)=>b.date.localeCompare(a.date));
    return ps[0]||null;
  },[]);
  const lastItem=lastSale?.items?.[0]?(lastSale.items[0].customerName||lastSale.items[0].itemName):'';
  const waMsg=applyTemplate('followup',{partyName:row.partyName,lastItem:lastItem||'—',lastDate:fmtD(row.lastSaleDate)});
  const waUrl=party?.phone?('https://wa.me/91'+party.phone+'?text='+encodeURIComponent(waMsg)):null;

  const saveResponse=()=>{
    if(!response.trim())return;
    const parsed=parseResponse(response);
    const fu={id:uid('FU'),partyId:row.partyId,partyName:row.partyName,date:today(),response,
      tags:parsed.tags,followUpDate:parsed.followUpDate,label:parsed.label,type:'sales',status:'open'};
    state.followups=[fu,...state.followups];save.followups();setSaved(true);
    toast('Saved'+(parsed.followUpDate?' · Reminder '+fmtD(parsed.followUpDate):''));
    onChanged?.();
  };
  const setManualFollowUp=()=>{
    if(!fuDate)return toast('Pick a date','error');
    const fu={id:uid('FU'),partyId:row.partyId,partyName:row.partyName,date:today(),
      response:fuNote.trim()||'Sales follow-up scheduled',tags:['sales-followup'],
      followUpDate:fuDate,label:'Sales follow-up',type:'sales',status:'open',
      ...(fuWa?{wa:true,waText:fuWaText.trim()||null}:{})};
    if(fuWa&&fuDate<today())return toast('Pick today or a later date for the WhatsApp','error');
    state.followups=[fu,...state.followups];save.followups();
    toast('Follow-up set for '+fmtD(fuDate)+(fuWa?' · WhatsApp goes on that day after you approve it':'')+' ✓');
    onChanged?.();onClose?.();
  };
  const doSkip=()=>{
    const d=new Date();d.setDate(d.getDate()+3);
    const fu={id:uid('FU'),partyId:row.partyId,partyName:row.partyName,date:today(),
      response:'Skipped — check back in a few days',tags:['sales-followup'],
      followUpDate:d.toISOString().slice(0,10),label:'Skipped',type:'sales',status:'open'};
    state.followups=[fu,...state.followups];save.followups();
    toast('Skipped — back in 3 days');
    onChanged?.();onClose?.();
  };
  const doHide=()=>{
    hideSalesFollowup(row.partyId);
    toast('Hidden from Sales Follow-up list');
    onChanged?.();onClose?.();
  };

  return <Modal title={row.partyName} onClose={onClose} width={480}>
    <TC/>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:16}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:2}}>Last Purchase</div>
        <div style={{fontSize:18,fontWeight:800,color:C.txt}}>{fmtD(row.lastSaleDate)}</div>
        <div style={{fontSize:12,color:C.red,fontWeight:600,marginTop:2}}>{row.daysSince} days ago{lastItem?' · '+lastItem:''}</div>
      </div>
      {waUrl&&<a href={waUrl} target="_blank" rel="noreferrer"
        style={{padding:'8px 16px',background:'#25D366',color:'#fff',borderRadius:8,textDecoration:'none',fontWeight:700,fontSize:13}}>📲 WhatsApp</a>}
    </div>

    <div style={{display:'flex',gap:8,marginBottom:16}}>
      <Btn onClick={doSkip} variant="secondary" size="sm">⏭ Skip (3 days)</Btn>
      <Btn onClick={doHide} variant="secondary" size="sm">🙈 Hide</Btn>
    </div>

    {fuHistory.length>0&&<div style={{marginBottom:16}}>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Follow-up Notes ({fuHistory.length})</div>
      <div style={{display:'flex',flexDirection:'column',gap:6,maxHeight:180,overflowY:'auto'}}>
        {fuHistory.map(f=><div key={f.id} style={{padding:'8px 11px',borderRadius:7,background:'#F6F8FA',border:`1px solid ${C.bdr}`}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,marginBottom:3}}>
            <span style={{fontSize:11,fontWeight:700,padding:'2px 8px',borderRadius:20,background:(TAG_COLORS[f.tags?.[0]]||C.blue)+'18',color:TAG_COLORS[f.tags?.[0]]||C.blue}}>{f.label}</span>
            <span style={{fontSize:11,color:C.muted}}>{fmtD(f.date)}{f.status==='open'?' · open':''}</span>
          </div>
          <div style={{fontSize:12,color:C.txt,fontStyle:'italic'}}>"{f.response}"</div>
          {f.followUpDate&&<div style={{fontSize:11,color:C.green,fontWeight:600,marginTop:3}}>📅 Reminder {fmtD(f.followUpDate)}{f.wa&&<span style={{color:'#16A34A',marginLeft:8}}>📲 WhatsApp{f.waText?' (your message)':''}</span>}</div>}
        </div>)}
      </div>
    </div>}

    <div style={{borderTop:`1px solid ${C.bdr}`,paddingTop:16,marginBottom:16}}>
      <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Set Follow-up Date</div>
      <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
        <input type="date" value={fuDate} onChange={e=>setFuDate(e.target.value)}
          style={{padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'inherit',outline:'none',color:C.txt}}/>
        <input value={fuNote} onChange={e=>setFuNote(e.target.value)} placeholder="Note (optional)"
          style={{flex:1,minWidth:140,padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'inherit',outline:'none',color:C.txt}}/>
        <Btn onClick={setManualFollowUp} size="sm">Set Reminder</Btn>
      </div>
      <FuWaOption wa={fuWa} setWa={setFuWa} text={fuWaText} setText={setFuWaText}/>
    </div>

    <div style={{borderTop:`1px solid ${C.bdr}`,paddingTop:16}}>
      <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Capture Response</div>
      {!saved
        ?<>
          <textarea value={response} onChange={e=>setResponse(e.target.value)} rows={3}
            placeholder="What did they say? e.g. Will order Monday / Not interested right now / Busy 2 days"
            style={{width:'100%',padding:'10px 12px',borderRadius:8,border:`1.5px solid ${C.bdr}`,
              fontSize:13,fontFamily:'inherit',resize:'none',outline:'none',boxSizing:'border-box',color:C.txt}}
            onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
          {response.trim()&&(()=>{const p=parseResponse(response);return <div style={{marginTop:6,display:'flex',gap:6,flexWrap:'wrap',alignItems:'center'}}>
            <span style={{fontSize:11,color:C.sub}}>Tag:</span>
            {p.tags.map(t=><span key={t} style={{fontSize:11,fontWeight:700,padding:'2px 9px',borderRadius:20,background:(TAG_COLORS[t]||C.blue)+'18',color:TAG_COLORS[t]||C.blue}}>{t}</span>)}
            {p.followUpDate&&<span style={{fontSize:11,color:C.green,fontWeight:600}}>📅 {fmtD(p.followUpDate)}</span>}
          </div>;})()}
          <div style={{display:'flex',justifyContent:'flex-end',marginTop:10}}>
            <Btn onClick={saveResponse} size="sm">Save Response</Btn>
          </div>
        </>
        :<div style={{padding:'10px 14px',background:C.greenSoft,borderRadius:8,fontSize:13,color:C.green,fontWeight:600}}>✓ Response saved</div>
      }
    </div>
  </Modal>;
}

function SalesFollowupModule(){
  const mobile=useIsMobile();
  const[detail,setDetail]=useState(null);
  const[showHidden,setShowHidden]=useState(false);
  const[showResponses,setShowResponses]=useState(false);
  const[_fv,_setFv]=useState(0); const forceUpdate=()=>_setFv(v=>v+1);
  const rows=useMemo(()=>getSalesFollowupCandidates(),
    [state.sales.length,state.followups.length,state.salesFollowupHidden.length,state.parties.length,_fv]);
  const hiddenParties=useMemo(()=>(state.salesFollowupHidden||[])
    .map(id=>state.parties.find(p=>p.id===id)).filter(Boolean),
    [state.salesFollowupHidden.length,_fv]);
  const dueCount=rows.filter(r=>r.dueFollowUp).length;
  const unhide=id=>{unhideSalesFollowup(id);forceUpdate();};

  return <div>
    {detail&&<SalesFollowupDetail row={detail} onClose={()=>setDetail(null)} onChanged={forceUpdate}/>}
    {showResponses&&<AllResponsesModal defaultType="sales" onClose={()=>setShowResponses(false)}/>}
    <SectionHead title="Sales Follow-up" sub={`${rows.length} customers haven't bought in 30+ days${dueCount?` · ${dueCount} due now`:''}`}
      action={<Btn onClick={()=>setShowResponses(true)} size="sm" variant="secondary">📋 Captured Responses</Btn>}/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Most-delayed customers first. Setting a follow-up date (or Skip) removes a customer from this list until that date — they then resurface at the top.</div>

    <div style={{display:'flex',justifyContent:'flex-end',marginBottom:10}}>
      <button onClick={()=>setShowHidden(v=>!v)} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.sub,fontFamily:'inherit',textDecoration:'underline'}}>
        {showHidden?'Hide':'Show'} hidden customers ({hiddenParties.length})
      </button>
    </div>
    {showHidden&&<div style={{background:'#F6F8FA',border:`1px solid ${C.bdr}`,borderRadius:8,padding:12,marginBottom:14}}>
      {hiddenParties.length===0?<span style={{fontSize:12,color:C.muted}}>No hidden customers</span>:
        hiddenParties.map(p=><div key={p.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'6px 0',borderBottom:`1px solid ${C.bdr}`}}>
          <span style={{fontSize:13,color:C.txt}}>{p.name}</span>
          <Btn onClick={()=>unhide(p.id)} size="sm" variant="secondary">Unhide</Btn>
        </div>)}
    </div>}

    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <CardTable mobile={mobile} rows={rows} keyFn={r=>r.partyId} emptyLabel="No customers currently due for a sales follow-up"
        onRowClick={r=>setDetail(r)}
        rowStyle={r=>({background:r.dueFollowUp?C.amberSoft:'transparent'})}
        columns={[
          {key:'party',label:'Customer',render:r=><div>
            <div style={{fontWeight:600,color:C.blue,textDecoration:'underline',textDecorationStyle:'dotted'}}>{r.partyName}</div>
            {r.lastNote&&<div style={{fontSize:11,color:C.sub,marginTop:2,fontStyle:'italic'}}>"{r.lastNote}"</div>}
          </div>},
          {key:'last',label:'Last Purchase',render:r=><span style={{color:C.sub,fontSize:12}}>{fmtD(r.lastSaleDate)}</span>},
          {key:'days',label:'Days Since',align:'right',render:r=><span style={{fontWeight:700,color:r.daysSince>60?C.red:C.amber}}>{r.daysSince}d</span>},
          {key:'status',label:'Status',align:'right',render:r=>r.dueFollowUp
            ?<Badge v={'Due '+fmtD(r.dueFollowUp)} color="amber"/>
            :<span style={{fontSize:11,color:C.muted}}>—</span>},
        ]}/>
    </div>
  </div>;
}

// ── PARTY INFO CARD ───────────────────────────────────────────────────────────
function PartyInfoCard({party}){
  const mobile=useIsMobile();
  const st=gPS(party.name);
  const ns=state.sales.filter(s=>s.partyId===party.id).reduce((s,t)=>s+t.total,0);
  // 'both'-type parties get one netted outstanding figure (receivable minus
  // payable) per the single-ledger redesign, instead of just the customer
  // side — collapses to getCustomerBal unchanged for non-'both' parties.
  const od=party.type==='both'?getPartyNetBal(party.id):getCustomerBal(party.id);
  const tp=(st?.ts||0)+ns;
  const grade=od>100000?'D':od>50000?'C':od<=0?'A':'B';
  const gc={A:C.green,B:C.blue,C:C.amber,D:C.red};
  return <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(4,1fr)',gap:8,marginTop:10,marginBottom:2}}>
    {[['Total Purchase',tp>0?fmtL(tp):'New party',C.blue],
      ['Avg / Month',st?.am?fmtL(st.am):'—',C.purple],
      ['Outstanding',od>0?fmtL(od):od<0?'Credit '+fmtL(-od):'Clear ✓',od>0?C.red:C.green],
      ['Grade',grade,gc[grade]],
    ].map(([l,v,col],i)=><div key={i} style={{background:col+'0D',borderRadius:7,padding:'7px 10px',border:`1px solid ${col}20`}}>
      <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.4,marginBottom:2}}>{l}</div>
      <div style={{fontSize:14,fontWeight:800,color:col,fontVariantNumeric:'tabular-nums'}}>{v}</div>
    </div>)}
  </div>;
}

// Renders the estimate as a PNG (via canvas, no library) so it can be shared
// as an image alongside the WhatsApp text — a plain wa.me link can only carry
// text, so an actual image needs either this + the Web Share API, or a manual
// download the user attaches themselves.
function buildInvoiceCanvas(sale,party){
  const W=680;
  const rows=[];
  rows.push({text:fmtD(sale.date)+'   ·   ESTIMATE',size:11,color:'#6B7280'});
  rows.push({text:party?.name||sale.partyName,size:17,color:'#111827',bold:true});
  if(sale.transport)rows.push({text:'Transport: '+sale.transport+(sale.bilty?'   |   LR: '+sale.bilty:''),size:12,color:'#4B5563'});
  if(sale.freightMode==='paid')rows.push({text:'Freight: '+fmt(sale.freightAmt)+' (paid by us)',size:12,color:'#4B5563'});
  else if(sale.freightMode==='topay')rows.push({text:'Freight: To Pay by party',size:12,color:'#4B5563'});
  rows.push({spacer:16});
  for(const l of (sale.items||[])){
    const name=(l.customerName||l.itemName)+(l.warranty&&l.warranty!=='no warranty'?'  ['+l.warranty+']':'');
    rows.push({cols:[name,l.qty+' × '+fmt(l.rate),fmt(l.amount)],size:13,color:'#111827'});
  }
  rows.push({spacer:10});
  rows.push({rule:true});
  rows.push({spacer:10});
  rows.push({cols:['TOTAL','',fmt(sale.total)],size:16,bold:true,color:'#2563EB'});
  const padX=28,padTop=34,rowH=25;
  let h=padTop;
  for(const r of rows)h+=r.spacer!=null?r.spacer:r.rule?9:rowH;
  h+=26;
  const scale=2;
  const canvas=document.createElement('canvas');
  canvas.width=W*scale;canvas.height=h*scale;
  const ctx=canvas.getContext('2d');
  ctx.scale(scale,scale);
  ctx.fillStyle='#FFFFFF';ctx.fillRect(0,0,W,h);
  let y=padTop;
  for(const r of rows){
    if(r.spacer!=null){y+=r.spacer;continue;}
    if(r.rule){ctx.strokeStyle='#E5E7EB';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(padX,y);ctx.lineTo(W-padX,y);ctx.stroke();y+=9;continue;}
    ctx.font=(r.bold?'700 ':'400 ')+r.size+'px -apple-system,Segoe UI,sans-serif';
    ctx.fillStyle=r.color||'#111827';
    if(r.cols){
      ctx.textAlign='left';ctx.fillText(r.cols[0],padX,y,W-padX-220);
      ctx.textAlign='right';
      if(r.cols[1])ctx.fillText(r.cols[1],W-padX-110,y);
      ctx.fillText(r.cols[2],W-padX,y);
    } else {
      ctx.textAlign='left';ctx.fillText(r.text,padX,y);
    }
    y+=rowH;
  }
  return canvas;
}

// Normalizes any image (a catalogue photo may be a camera JPEG, HEIC-derived
// JPEG, etc.) to a PNG Blob before it goes anywhere near the clipboard — same
// reasoning as buildInvoiceCanvas above: ClipboardItem's image support is
// most reliable (and in some browsers, the *only* supported image type) for
// image/png, so every clipboard-bound image in this app is funneled through
// a canvas re-encode rather than trusting the source blob's native type.
function blobToPngBlob(blob){
  return new Promise((resolve,reject)=>{
    const img=new Image();
    const url=URL.createObjectURL(blob);
    img.onload=()=>{
      const canvas=document.createElement('canvas');
      canvas.width=img.naturalWidth||1; canvas.height=img.naturalHeight||1;
      canvas.getContext('2d').drawImage(img,0,0);
      canvas.toBlob(b=>{ URL.revokeObjectURL(url); b?resolve(b):reject(new Error('toBlob failed')); },'image/png');
    };
    img.onerror=()=>{ URL.revokeObjectURL(url); reject(new Error('image decode failed')); };
    img.src=url;
  });
}

// ── INVOICE MODAL ─────────────────────────────────────────────────────────────
function InvoiceModal({sale,party,onClose,viewOnly=false}){
  const[ph,setPh]=useState(party?.phone||'');
  const[phSaved,setPhSaved]=useState(!!party?.phone);
  const{toast,TC}=useToast();
  // Line items are editable right here — the customer-facing name is often
  // slightly different from what the item master has, and correcting it here
  // (a) fixes this invoice's text/image immediately and (b) is remembered for
  // *every* customer's invoices going forward, without overwriting item.customer
  // — that's the shared "system" name used by search and the item master.
  const[editableItems,setEditableItems]=useState(()=>(sale.items||[]).map(l=>({...l})));
  const updateName=(idx,val)=>setEditableItems(items=>items.map((l,i)=>i===idx?{...l,customerName:val}:l));
  const commitName=idx=>{
    const line=editableItems[idx];
    if(!line.itemId||!line.customerName)return;
    if(getItemCustomerName(line.itemId,null)!==line.customerName){
      setItemCustomerName(line.itemId,line.customerName);
      toast('Remembered "'+line.customerName+'" ✓');
    }
    if(sale.id){
      state.sales=state.sales.map(s=>s.id===sale.id?{...s,items:s.items.map(l=>l.itemId===line.itemId?{...l,customerName:line.customerName}:l)}:s);
      save.sales();
    }
  };
  const mergedItems=mergeBundledLines(editableItems);
  const effectiveSale={...sale,items:mergedItems};
  const due=()=>{if(!sale.creditDays)return'';const d=new Date(sale.date+'T00:00:00');d.setDate(d.getDate()+sale.creditDays);return d.toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'2-digit'});};
  const text=()=>applyTemplate('invoice',{
    date:fmtD(sale.date),partyName:sale.partyName,
    transport:sale.transport?'*Transport:* '+sale.transport+(sale.bilty?' | LR: '+sale.bilty:''):'',
    freight:sale.freightMode==='paid'?'*Freight:* Rs'+sale.freightAmt+' (paid by us)':sale.freightMode==='topay'?'*Freight:* To Pay by party':'',
    items:mergedItems.map(l=>'• '+(l.customerName||l.itemName)+' x '+l.qty+' pcs @ '+fmt(l.rate)+(l.warranty&&l.warranty!=='no warranty'?' ['+l.warranty+']':'')+' = *'+fmt(l.amount)+'*').join('\n'),
    total:fmt(sale.total),credit:sale.creditDays?'Credit '+sale.creditDays+'d | Due by '+due():'',
  });
  const savePh=()=>{if(!ph||ph.length<10)return toast('Enter 10-digit number','error');updatePartyPhone(party.id,ph);setPhSaved(true);toast('Saved ✓');};
  const[sharing,setSharing]=useState(false);
  const nameableIdx=editableItems.map((l,i)=>l.itemId&&!l.bundledJaali?i:-1).filter(i=>i>=0);
  const[step,setStep]=useState(!viewOnly&&nameableIdx.length>0?'names':'send');

  const sendText=()=>{window.open('https://wa.me/91'+ph+'?text='+encodeURIComponent(text()),'_blank');onClose();};
  // Pre-render the share image as soon as we reach the send step, so clicking
  // "Share Estimate" can call navigator.share() synchronously — canvas.toBlob()
  // is asynchronous, and doing it inside the click handler burns the browser's
  // user-activation window, which silently no-ops the WhatsApp share sheet.
  const[shareFile,setShareFile]=useState(null);
  useEffect(()=>{
    if(step!=='send'){setShareFile(null);return;}
    setSharing(true);
    let cancelled=false;
    buildInvoiceCanvas(effectiveSale,party).toBlob(blob=>{
      if(cancelled)return;
      setSharing(false);
      if(blob)setShareFile(new File([blob],'estimate-'+sale.id+'.png',{type:'image/png'}));
    },'image/png');
    return()=>{cancelled=true;};
  },[step]);
  const downloadImage=()=>{
    const url=URL.createObjectURL(shareFile);
    const a=document.createElement('a');
    a.href=url;a.download='estimate-'+sale.id+'.png';
    document.body.appendChild(a);a.click();document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };
  // Desktop share sheets (macOS Chrome etc.) don't list WhatsApp as a target, and
  // using their "Copy" action pastes image+text as two separate items into
  // WhatsApp. So instead of navigator.share(), copy ONLY the image to the
  // clipboard (image/png ClipboardItem) and send the text as a separate,
  // always-available WhatsApp link — matching what actually pastes cleanly.
  const copyImage=async()=>{
    if(!shareFile)return;
    try{
      await navigator.clipboard.write([new ClipboardItem({'image/png':shareFile})]);
      toast('Image copied — paste it in WhatsApp ✓');
    }catch(e){
      downloadImage();
      toast('Copy not supported here — image downloaded instead','error');
    }
  };
  // Dispatch photos (new request #4) — uploaded on ReviewOrderModal at the
  // moment of dispatch, ride along on sale.dispatchPhotos. Same copy-loop
  // pattern as ShareItemModal.copyPhoto below (one image on the clipboard
  // at a time is a hard wa.me/WhatsApp-paste limitation, not something this
  // app can route around).
  const dispatchPhotos=sale.dispatchPhotos||[];
  const[dpIdx,setDpIdx]=useState(0);
  const[dpCopying,setDpCopying]=useState(false);
  const copyDispatchPhoto=async()=>{
    const url=dispatchPhotos[dpIdx];
    if(!url)return;
    setDpCopying(true);
    try{
      const resp=await fetch(url);
      const raw=await resp.blob();
      const png=await blobToPngBlob(raw);
      await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
      toast(dispatchPhotos.length>1?'Dispatch photo '+(dpIdx+1)+' of '+dispatchPhotos.length+' copied — paste it, then click Next':'Dispatch photo copied — paste it in WhatsApp');
    }catch(e){
      toast('Could not copy this photo — try again','error');
    }finally{
      setDpCopying(false);
    }
  };

  useEffect(()=>{
    const onDocKey=e=>{
      if(e.key==='Enter'&&e.target.tagName!=='INPUT'){
        e.preventDefault();
        if(step==='names')setStep('send');
        else if(phSaved&&ph)sendText();
      }else if(e.key==='Escape'){e.preventDefault();onClose();}
    };
    document.addEventListener('keydown',onDocKey);
    return()=>document.removeEventListener('keydown',onDocKey);
  },[step,phSaved,ph]);

  if(step==='names')return <Modal title="Confirm Customer-Facing Names" onClose={onClose} width={480}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>How each item should read on estimates — edit any that don't match. Remembered for every customer going forward.</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',marginBottom:16}}>
      {nameableIdx.map((idx,j)=><div key={idx} style={{display:'flex',alignItems:'center',gap:8,padding:'8px 10px',borderBottom:j<nameableIdx.length-1?`1px solid ${C.bdr}`:'none'}}>
        <span style={{fontSize:11,color:C.muted,flexShrink:0,maxWidth:110,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={editableItems[idx].itemName}>{editableItems[idx].itemName}</span>
        <input value={editableItems[idx].customerName||''} onChange={e=>updateName(idx,e.target.value)} onBlur={()=>commitName(idx)}
          onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();commitName(idx);setStep('send');}}}
          style={{flex:1,padding:'6px 8px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      </div>)}
    </div>
    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={onClose} variant="secondary">Cancel (Esc)</Btn>
      <Btn onClick={()=>setStep('send')}>Confirm (Enter) →</Btn>
    </div>
  </Modal>;

  return <Modal title="Send Estimate" onClose={onClose} width={480}>
    <TC/>
    <div style={{background:'#F6F8FA',borderRadius:9,border:`1px solid ${C.bdr}`,padding:14,marginBottom:16,
      fontFamily:'monospace',fontSize:12,lineHeight:1.9,whiteSpace:'pre-wrap',color:C.txt,maxHeight:280,overflowY:'auto'}}>{text()}</div>
    {!phSaved&&<div style={{background:C.amberSoft,borderRadius:9,border:`1px solid ${C.amber}40`,padding:14,marginBottom:16}}>
      <div style={{fontSize:12,fontWeight:600,color:C.amberBright,marginBottom:8}}>No phone on file — add it to send via WhatsApp</div>
      <div style={{display:'flex',gap:8}}>
        <input value={ph} onChange={e=>setPh(e.target.value)} placeholder="WhatsApp number" autoComplete="off"
          style={{flex:1,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
        <Btn onClick={savePh} size="sm">Save</Btn>
      </div>
    </div>}
    <div style={{display:'flex',gap:8,marginBottom:6}}>
      <button onClick={copyImage} disabled={sharing||!shareFile} style={{flex:1,display:'flex',alignItems:'center',justifyContent:'center',gap:8,padding:'13px 14px',
          background:'#fff',color:C.txt,border:`1.5px solid ${C.bdr}`,borderRadius:9,cursor:(sharing||!shareFile)?'default':'pointer',fontWeight:700,fontSize:13,fontFamily:'inherit'}}>
        🖼️ {sharing?'Preparing…':'Copy Image'}
      </button>
      <button onClick={sendText} disabled={!phSaved||!ph} style={{flex:1,display:'flex',alignItems:'center',justifyContent:'center',gap:8,padding:'13px 14px',
          background:(phSaved&&ph)?'#25D366':C.bdr,color:'#fff',border:'none',borderRadius:9,cursor:(phSaved&&ph)?'pointer':'not-allowed',fontWeight:700,fontSize:13,fontFamily:'inherit'}}>
        📲 Send on WhatsApp (Enter)
      </button>
    </div>
    <div style={{fontSize:11,color:C.muted,textAlign:'center',marginBottom:10}}>Copy the image, open WhatsApp, paste it in the chat — the text sends separately as its own message.</div>
    {dispatchPhotos.length>0&&<div style={{background:'#F6F8FA',borderRadius:9,border:`1px solid ${C.bdr}`,padding:12,marginBottom:14}}>
      <div style={{display:'flex',gap:8,alignItems:'center',marginBottom:8}}>
        <img src={dispatchPhotos[dpIdx]} alt="" style={{width:52,height:52,objectFit:'cover',borderRadius:7,border:`1px solid ${C.bdr}`}}/>
        <div>
          <div style={{fontSize:12,fontWeight:700,color:C.txt}}>Dispatch Photo{dispatchPhotos.length>1?'s':''}</div>
          {dispatchPhotos.length>1&&<div style={{fontSize:11,color:C.sub}}>Photo {dpIdx+1} of {dispatchPhotos.length}</div>}
        </div>
      </div>
      <div style={{display:'flex',gap:8}}>
        <Btn onClick={copyDispatchPhoto} disabled={dpCopying} variant="secondary" size="sm">🖼️ {dpCopying?'Copying…':'Copy this photo'}</Btn>
        {dispatchPhotos.length>1&&<Btn onClick={()=>setDpIdx(i=>(i+1)%dispatchPhotos.length)} variant="ghost" size="sm">Next photo →</Btn>}
      </div>
      <div style={{fontSize:11,color:C.muted,marginTop:6}}>Copy, paste in the WhatsApp chat, then come back for the next one if there's more than one.</div>
    </div>}
    <div style={{textAlign:'center',marginBottom:6}}>
      <button onClick={downloadImage} disabled={!shareFile} style={{background:'none',border:'none',cursor:shareFile?'pointer':'default',fontSize:11,color:C.muted,textDecoration:'underline',fontFamily:'inherit'}}>
        …or download the image instead
      </button>
    </div>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginTop:10}}>
      <button onClick={()=>{navigator.clipboard?.writeText(text());toast('Copied');}}
        style={{padding:0,border:'none',background:'none',fontSize:11,color:C.muted,textDecoration:'underline',cursor:'pointer',fontFamily:'inherit'}}>Copy text</button>
      <Btn onClick={onClose} variant="secondary" size="sm">Not now (Esc)</Btn>
    </div>
  </Modal>;
}

// Read-only "complete bill" view for a sale already on record — shown when
// clicking a sale entry from a Party Ledger or the Sales Log. Deliberately
// NOT the WhatsApp-template InvoiceModal above (that's for actively sending
// an estimate to a customer); this is just "what's on this bill", mirroring
// PurchaseViewModal's plain table-and-total layout below. Works for both a
// real in-app sale (full item/rate detail, editable name via EditSaleModal
// elsewhere) and a synthesized pseudo-sale built from historical/pre-ERP
// ledger data (same shape, sale.id===null, no edit affordance needed there).
function SaleBillModal({sale,onClose,onEdited}){
  const[editing,setEditing]=useState(false);
  const[liveSale,setLiveSale]=useState(sale);
  // Send Invoice (new request #3) — reuses the exact same InvoiceModal built
  // for a fresh dispatch (WhatsApp estimate image + text, plus the dispatch-
  // photo copy-loop if this sale carries any sale.dispatchPhotos), just
  // pointed at an already-recorded sale instead of a brand-new one. This is
  // the shared "bill view" modal used from SalesLog/PartyLedger/ItemDetail/
  // PartySaleProfitModal, so adding it here covers all of those at once.
  const[sendingInvoice,setSendingInvoice]=useState(false);
  if(editing)return <EditSaleModal sale={liveSale} onClose={()=>setEditing(false)} onSaved={()=>{
    const fresh=state.sales.find(x=>x.id===liveSale.id);
    if(fresh)setLiveSale(fresh);
    setEditing(false);
    onEdited?.();
  }}/>;
  if(sendingInvoice){
    const party=state.parties.find(p=>p.id===liveSale.partyId)||{name:liveSale.partyName,phone:''};
    return <InvoiceModal sale={liveSale} party={party} onClose={()=>setSendingInvoice(false)}/>;
  }
  const items=liveSale.items||[];
  const isReturn=liveSale.type==='return'||(liveSale.total||0)<0;
  const due=()=>{
    if(!liveSale.creditDays)return'';
    const d=new Date(liveSale.date+'T00:00:00');d.setDate(d.getDate()+liveSale.creditDays);
    return d.toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'2-digit'});
  };
  return <Modal title={(isReturn?'Sales Return — ':'Sale — ')+(liveSale.partyName||'?')} onClose={onClose} width={600}>
    <div style={{display:'flex',gap:16,flexWrap:'wrap',marginBottom:14,fontSize:12,color:C.sub}}>
      <div><b style={{color:C.txt}}>Date:</b> {fmtD(liveSale.date)}</div>
      {liveSale.transport&&<div><b style={{color:C.txt}}>Transport:</b> {liveSale.transport}{liveSale.bilty?' | LR: '+liveSale.bilty:''}</div>}
      {liveSale.creditDays>0&&<div><b style={{color:C.txt}}>Credit:</b> {liveSale.creditDays}d{due()?' · Due '+due():''}</div>}
      {liveSale.freightMode==='paid'&&liveSale.freightAmt>0&&<div><b style={{color:C.txt}}>Freight:</b> {fmt(liveSale.freightAmt)} (paid by us)</div>}
      {liveSale.freightMode==='topay'&&<div><b style={{color:C.txt}}>Freight:</b> To Pay by party</div>}
    </div>
    <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,marginBottom:14}}>
      <thead><tr style={{background:'#F6F8FA'}}>
        {['Item','Qty','Rate ₹','Amount'].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>0?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
      </tr></thead>
      <tbody>
        {!items.length&&<tr><td colSpan={4} style={{padding:'20px',textAlign:'center',color:C.muted}}>No line items on record</td></tr>}
        {items.map((l,i)=><tr key={i} style={{borderBottom:`1px solid ${C.bdr}`}}>
          <td style={{padding:'7px 12px',fontWeight:600,color:C.txt}}>{l.customerName||l.itemName}</td>
          <td style={{padding:'7px 12px',textAlign:'right'}}>{Math.abs(l.qty||0)}</td>
          <td style={{padding:'7px 12px',textAlign:'right'}}>{fmt(l.rate)}</td>
          <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:isReturn?C.amber:C.blue}}>{fmt(Math.abs(l.amount??(l.qty*l.rate)))}</td>
        </tr>)}
      </tbody>
      {items.length>0&&<tfoot>
        <tr style={{background:'#F6F8FA'}}><td colSpan={3} style={{padding:'9px 12px',fontWeight:800,textAlign:'right',color:C.txt}}>{isReturn?'Return Total':'Grand Total'}</td>
          <td style={{padding:'9px 12px',textAlign:'right',fontSize:15,fontWeight:800,color:isReturn?C.amber:C.blue}}>{fmt(Math.abs(liveSale.total||0))}</td></tr>
      </tfoot>}
    </table>
    <div style={{display:'flex',justifyContent:'space-between'}}>
      <div style={{display:'flex',gap:8}}>
        {liveSale.id?<Btn onClick={()=>setEditing(true)} variant="secondary" icon="✎">Edit Sale</Btn>:null}
        {!isReturn&&<Btn onClick={()=>setSendingInvoice(true)} variant="secondary" icon="📲">Send Invoice</Btn>}
      </div>
      <Btn onClick={onClose} variant="secondary">Close</Btn>
    </div>
  </Modal>;
}

// ── SALE ENTRY ────────────────────────────────────────────────────────────────
function SaleEntry({onSaved,mode='sale'}){
  // The date of the last sale entered stays put for the next one (today only) — handy when entering a batch of back-dated sales.
  const[date,setDate]=useState(()=>mode==='sale'?lastUsed('saleDate',null,{sameDayOnly:true})||today():today());
  useEffect(()=>{ if(mode==='sale'&&/^\d{4}-\d{2}-\d{2}$/.test(date))rememberLast('saleDate',date); },[date,mode]);
  const live=useLiveVersion();   // refresh stock/expected figures in place when another tab saves
  const[credit,setCredit]=useState(30);
  const[partyId,setPartyId]=useState('');
  const[transport,setTransport]=useState('');
  const[bilty,setBilty]=useState('');
  const[fMode,setFMode]=useState('topay');
  const[fAmt,setFAmt]=useState('');
  const[fAddToInv,setFAddToInv]=useState(false);
  const[lines,setLines]=useState([]);
  useUnsavedGuard(lines.length>0||!!partyId);     // a half-entered sale must survive another tab's saves
  const[input,setInput]=useState('');
  const[si,setSi]=useState(0);
  const[step,setStep]=useState('item');
  const[addPartyName,setAddPartyName]=useState(null);
  const[draft,setDraft]=useState({itemId:'',iName:'',cName:'',dName:'',peti:1,qty:'',rate:'',cat:'',warranty:'no warranty',withJaali:false});
  const[pq,setPq]=useState('');
  const[pIdx,setPIdx]=useState(0);
  const[saving,setSaving]=useState(false);
  const[done,setDone]=useState(null);
  const[trFocus,setTrFocus]=useState(false);
  const[trIdx,setTrIdx]=useState(0);
  const[ledgerParty,setLedgerParty]=useState(null);
  const{toast,TC}=useToast();
  const mobile=useIsMobile();
  const stepInputId='sale-step-input';
  // "Type the whole order": free text → party, lines, transport (you check the table, then save as usual)
  const[freeOpen,setFreeOpen]=useState(false);
  const[freeText,setFreeText]=useState('');
  const[freeIssues,setFreeIssues]=useState(null);
  const pendingTr=useRef(null);

  useEffect(()=>{
    if(step!=='item'){setTimeout(()=>{const el=document.getElementById(stepInputId);if(el)el.focus();},30);}
  },[step,draft.iName]);

  useEffect(()=>{
    if(state.followups){const el=document.getElementById('isugg-'+si);if(el)el.scrollIntoView({block:'nearest'});}
  },[si]);

  const custs=useMemo(()=>state.parties.filter(isCustomerParty).sort((a,b)=>a.name.localeCompare(b.name)),[state.parties.length]);
  const sel=useMemo(()=>custs.find(p=>p.id===partyId),[custs,partyId]);
  const psugg=useMemo(()=>pq.length<1?[]:custs.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())||p.city?.toLowerCase().includes(pq.toLowerCase())).slice(0,8),[custs,pq]);
  const freightLine=useMemo(()=>fMode==='paid'&&fAddToInv&&Number(fAmt)>0?[{id:'__freight',itemName:'Freight',customerName:'Freight',peti:1,qty:1,rate:Number(fAmt)}]:[]  ,[fMode,fAddToInv,fAmt]);
  const total=useMemo(()=>[...lines,...freightLine].reduce((s,l)=>s+(l.qty*l.rate),0),[lines,freightLine]);
  const prevItems=useMemo(()=>sel?getPrevItems(sel.name):[]  ,[sel]);
  const prevItemIds=useMemo(()=>new Set(prevItems.map(p=>p.item.id)),[prevItems]);
  const expectedMap=useMemo(()=>getExpectedStockMap(),[state.purchases.length,live]);
  const itemFreq=useMemo(()=>{
    const map={};
    for(const m of getAllItemMetrics())map[m.item.id]=m.totalSoldQty;
    return map;
  },[state.sales.length,live]);
  const allTransporterNames=useMemo(()=>getAllTransporterNames(),[state.sales.length]);
  const cityTopTransporters=useMemo(()=>sel?getTopTransportersForCity(sel.city):[],[sel]);
  const trSuggestions=useMemo(()=>{
    const q=transport.trim().toLowerCase();
    const pool=q?allTransporterNames.filter(n=>n.toLowerCase().includes(q)):[...new Set([...cityTopTransporters,...allTransporterNames])];
    return pool.slice(0,6);
  },[transport,allTransporterNames,cityTopTransporters]);

  useEffect(()=>{
    if(sel){
      setCredit(sel.credit||30);
      const remembered=state.partyTransport[sel.id];
      if(pendingTr.current){setTransport(pendingTr.current);pendingTr.current=null;}
      else if(remembered)setTransport(remembered);
      else{const top=getTopTransportersForCity(sel.city)[0];if(top)setTransport(top);}
      setTimeout(()=>{const el=document.getElementById('item-search-input');if(el)el.focus();},50);
    }
  },[sel]);

  const isugg=useMemo(()=>{
    const q=input.trim().toLowerCase();if(!q||step!=='item')return[];
    const words=q.split(/[\s,]+/).filter(Boolean);
    return state.items.filter(it=>it.active!==false).map(it=>{
      const cn=(it.customer||it.internal||it.name||'').toLowerCase();
      const intn=(it.internal||it.name||'').toLowerCase();
      const hay=[cn,intn,(it.cat||'').toLowerCase(),(it.supplier||'').toLowerCase()].join(' ');
      let score=0;
      for(const w of words){if(cn.includes(w))score+=10;if(intn.includes(w))score+=8;if(hay.includes(w))score+=4;if(cn.startsWith(w))score+=10;}
      if(cn.includes(q))score+=15;
      if(prevItemIds.has(it.id))score+=20;
      score+=Math.min(15,(itemFreq[it.id]||0)/20);
      return{it,score};
    }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,10).map(x=>x.it);
  },[input,step,prevItemIds,itemFreq,live]);

  const lineOf=(it,qty,rate)=>({id:uid('L'),itemId:it.id,itemName:it.internal||it.name||'',customerName:getItemCustomerName(it.id,it.customer||it.internal||''),dispatchName:it.dispatchName||it.internal||'',peti:it.peti,qty,rate:Number(rate)||0,warranty:DAMAGE_TRACKED_CATS.has(it.cat)?'no warranty':undefined});
  const rateOf=(p,it)=>p?getBestRate(p.name,it.internal||'',it.customer||'',it.sale,it.id):it.sale;
  const fillFromText=()=>{
    if(!freeText.trim())return;
    const r=parseOrderText(freeText,{parties:custs,items:state.items.filter(it=>it.active!==false),freq:itemFreq,
      prevItemIds:p=>new Set(getPrevItems(p.name).map(x=>x.item.id)),rateFor:(p,it)=>rateOf(p||sel,it)});
    const party=r.party||sel;
    if(r.party&&r.party.id!==partyId){setPartyId(r.party.id);setPq('');}
    const ok=r.lines.filter(l=>l.qty>0);
    if(ok.length)setLines(p=>[...p,...ok.map(l=>lineOf(l.item,l.qty,l.rateGiven?l.rate:rateOf(party,l.item)))]);
    if(r.transport){if(r.party&&r.party.id!==partyId)pendingTr.current=r.transport;setTransport(r.transport);}
    if(r.bilty)setBilty(r.bilty);
    const issues={party:!party?{text:r.partyText,alts:r.partyAlts}:null,unmatched:[...r.unmatched,...r.lines.filter(l=>!(l.qty>0)).map(l=>({raw:l.raw,alts:[l.item,...l.alts],noQty:true}))]};
    setFreeIssues(issues.party||issues.unmatched.length?issues:null);
    toast(`Added ${ok.length} item${ok.length===1?'':'s'}${issues.unmatched.length?` — ${issues.unmatched.length} to check below`:''}`,issues.unmatched.length||issues.party?'error':undefined);
    if(!issues.unmatched.length&&!issues.party){setFreeText('');setFreeOpen(false);}
  };
  const pickFree=(u,it)=>{
    const qr=qtyRateFor(u.raw,it);
    if(!(qr.qty>0))return toast('No quantity in "'+u.raw+'" — add it in the table','error');
    setLines(p=>[...p,lineOf(it,qr.qty,qr.rate??rateOf(sel,it))]);
    setFreeIssues(f=>{const un=f.unmatched.filter(x=>x!==u);return f.party||un.length?{...f,unmatched:un}:null;});
  };

  const pickItem=it=>{
    const rate=sel?getBestRate(sel.name,it.internal||'',it.customer||'',it.sale,it.id):it.sale;
    const cName=getItemCustomerName(it.id,it.customer||it.internal||'');
    setDraft({itemId:it.id,iName:it.internal||it.name||'',cName,dName:it.dispatchName||it.internal||'',peti:it.peti,qty:'',rate,cat:it.cat,warranty:'no warranty',withJaali:false});
    setStep('qty');setInput('');setSi(0);
  };

  const commit=()=>{
    const qty=parseQty(draft.qty,draft.peti);
    if(isNaN(qty)||qty<=0)return toast('Invalid qty','error');
    const bundleJaali=draft.cat==='Infrared'&&draft.withJaali;
    const mainName=bundleJaali?(draft.cName||draft.iName)+' +Jaali':draft.cName;       // keeps the model (K-Star / Ivansh…) in the bill and dispatch text
    const mainDName=bundleJaali?(draft.dName||draft.iName)+' +Jaali':draft.dName;
    const newLines=[{id:uid('L'),itemId:draft.itemId,itemName:draft.iName,customerName:mainName,dispatchName:mainDName,peti:draft.peti,qty,rate:Number(draft.rate)||0,warranty:DAMAGE_TRACKED_CATS.has(draft.cat)?draft.warranty:undefined}];
    if(bundleJaali){
      const jaali=state.items.find(x=>x.active!==false&&(x.internal||'').toLowerCase()==='jaali');
      if(jaali){
        // No default rate — the user fills this in on the line-items table.
        newLines.push({id:newLines[0].id+'J',itemId:jaali.id,itemName:jaali.internal||jaali.name||'',customerName:jaali.customer||jaali.internal||'',dispatchName:jaali.dispatchName||jaali.internal||'',peti:jaali.peti,qty,rate:0,bundledJaali:true});
      }
    }
    setLines(p=>[...p,...newLines]);
    setDraft({itemId:'',iName:'',cName:'',dName:'',peti:1,qty:'',rate:'',cat:'',warranty:'no warranty',withJaali:false});setStep('item');setInput('');setSi(0);
    setTimeout(()=>document.getElementById('item-search-input')?.focus(),30);
  };

  const onKey=e=>{
    if(step==='item'){
      if(e.key==='ArrowDown'){e.preventDefault();setSi(i=>Math.min(i+1,(isugg.length||1)-1));}
      if(e.key==='ArrowUp')  {e.preventDefault();setSi(i=>Math.max(i-1,0));}
      if(e.key==='Enter'&&isugg.length){e.preventDefault();pickItem(isugg[si]||isugg[0]);}
      else if(e.key==='Enter'&&!input.trim()){e.preventDefault();document.getElementById('sale-transport-input')?.focus();}
      if(e.key==='Escape'){setInput('');setSi(0);}
    }else if(step==='qty'){
      if(e.key==='Enter'){e.preventDefault();if(!draft.qty)return;const q=parseQty(draft.qty,draft.peti);if(isNaN(q))return toast('Invalid qty','error');setDraft(d=>({...d,qty:String(q)}));setStep('rate');}
      if(e.key==='Escape'){setStep('item');setInput('');}
    }else if(step==='rate'){
      if(e.key==='Enter'){e.preventDefault();if(DAMAGE_TRACKED_CATS.has(draft.cat))setStep('warranty');else commit();}
      if(e.key==='Escape'){setStep('qty');}
    }else if(step==='warranty'){
      if(e.key==='Enter'){e.preventDefault();commit();}
      if(e.key==='Escape'){setStep('rate');}
    }
  };

  const editLine=(i,k,v)=>setLines(p=>p.map((l,j)=>j!==i?l:{...l,[k]:Number(v)||0}));
  const resetForm=()=>{
    setPartyId('');setPq('');setLines([]);setStep('item');setInput('');setTransport('');setBilty('');
    setFMode('topay');setFAmt('');setFAddToInv(false);
  };
  const doSave=async()=>{
    if(!partyId)return toast('Select a party','error');
    if(!lines.length)return toast('Add at least one item','error');
    if(!date)return toast('Enter the date','error');
    if(!confirmCreditRisk(sel))return;
    setSaving(true);
    const allItems=[...lines,...freightLine].map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,dispatchName:l.dispatchName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,warranty:l.warranty,bundledJaali:l.bundledJaali}));
    if(mode==='order'){
      // availability/linkedPoId drive the Dashboard order-status board's
      // backorder linkage (see computeOrderLineStatus) — computed once at
      // order-creation time from current stock so it doesn't silently change
      // later if stock moves for unrelated reasons.
      const orderItems=allItems.map(l=>{
        const it=state.items.find(x=>x.id===l.itemId);
        const outOfStock=l.itemId&&(it?.stock||0)<l.qty;
        return {...l,availability:outOfStock?'outOfStock':'available',linkedPoId:null};
      });
      const order={id:uid('ORD'),date,partyId,partyName:sel?.name||'',transport,bilty,freightMode:fMode,freightAmt:Number(fAmt)||0,freightAddToInv:fAddToInv,creditDays:credit,items:orderItems,total,status:'pending',createdAt:new Date().toISOString()};
      state.orders=[order,...state.orders];save.orders();
      if(transport&&sel)recordCityTransport(sel.city,transport);
      setSaving(false);
      resetForm();
      onSaved?.(order);
      return;
    }
    const id=uid('SAL');
    const sale={id,date,partyId,partyName:sel?.name||'',transport,bilty,freightMode:fMode,freightAmt:Number(fAmt)||0,freightAddToInv:fAddToInv,creditDays:credit,items:allItems,total,createdAt:new Date().toISOString()};
    state.sales=[sale,...state.sales];save.sales();
    if(transport&&sel)recordCityTransport(sel.city,transport);
    lines.forEach(l=>adjustStock(l.itemId,-l.qty));
    setSaving(false);setDone(sale);
  };

  const SC={item:C.blue,qty:C.green,rate:C.amber,warranty:C.purple};
  const SL={item:'Type anything — name, category, model…',qty:'Qty, "1 peti" or "1p" = '+draft.peti+'pc',rate:'Rate Rs/pc — Enter to add',warranty:'Select warranty — Enter to add'};

  if(done)return <InvoiceModal sale={done} party={sel} onClose={()=>{
    setDone(null);setPartyId('');setTransport('');setBilty('');setFMode('topay');setFAmt('');setFAddToInv(false);
    setPq('');setLines([]);setStep('item');setInput('');onSaved?.();
    setTimeout(()=>document.getElementById('sale-date-input')?.focus(),30);
  }}/>;

  return <div>
    <TC/>
    {addPartyName!==null&&<QuickAddPartyModal defaultName={addPartyName} onClose={()=>setAddPartyName(null)} onAdded={p=>{setPartyId(p.id);setPq('');setAddPartyName(null);}}/>}
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    {/* Type the whole order (free style) */}
    <div style={{marginBottom:10}}>
      {!freeOpen?<button onClick={()=>setFreeOpen(true)} style={{background:'none',border:`1px dashed ${C.bdr}`,borderRadius:7,padding:'7px 12px',cursor:'pointer',color:C.blue,fontSize:12,fontFamily:'inherit'}}>✍️ Type the whole order</button>:
      <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,padding:10,background:C.surf}}>
        <div style={{fontSize:11,color:C.sub,marginBottom:6}}>First line: party (name or name + city). Then one item per line or comma: <b>TNT plating 4</b>, <b>commander brass 2 peti @1025</b>, <b>sunrise 3l chiku x6</b>. Optional: <b>transport: Shree Roadlines</b>, <b>LR 5521</b>. No rate = their last rate.</div>
        <textarea aria-label="Type the order" value={freeText} onChange={e=>setFreeText(e.target.value)} rows={5} placeholder={'Mahaveer Balod\nTNT plating 4\ncommander brass 2 peti @1025'}
          onKeyDown={e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();fillFromText();}}}
          style={{width:'100%',boxSizing:'border-box',padding:'8px 10px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'inherit',outline:'none',resize:'vertical'}}/>
        <div style={{display:'flex',gap:8,marginTop:6,alignItems:'center'}}>
          <Btn onClick={fillFromText} size="sm" disabled={!freeText.trim()}>Fill the order</Btn>
          <Btn onClick={()=>{setFreeOpen(false);setFreeIssues(null);}} variant="secondary" size="sm">Close</Btn>
          <span style={{fontSize:10,color:C.muted}}>⌘/Ctrl + Enter</span>
        </div>
        {freeIssues&&<div style={{marginTop:8,fontSize:12}}>
          {freeIssues.party&&<div style={{marginBottom:6,color:C.red}}>Party not clear: "{freeIssues.party.text}" {freeIssues.party.alts.map(p=><button key={p.id} onClick={()=>{setPartyId(p.id);setFreeIssues(f=>f.unmatched.length?{...f,party:null}:null);}} style={{marginLeft:6,padding:'2px 8px',borderRadius:12,border:`1px solid ${C.bdr}`,background:'#fff',cursor:'pointer',fontSize:11,fontFamily:'inherit'}}>{p.name}{p.city?', '+p.city:''}</button>)}</div>}
          {freeIssues.unmatched.map((u,i)=><div key={i} style={{marginBottom:4}}><span style={{color:C.red}}>{u.noQty?'No quantity':'Not sure'}: "{u.raw}"</span>{u.alts.slice(0,4).map(it=><button key={it.id} onClick={()=>pickFree(u,it)} style={{marginLeft:6,padding:'2px 8px',borderRadius:12,border:`1px solid ${C.bdr}`,background:'#fff',cursor:'pointer',fontSize:11,fontFamily:'inherit'}}>{it.customer||it.internal||it.name}</button>)}</div>)}
        </div>}
      </div>}
    </div>
    {/* Date + Credit */}
    <div style={{display:'flex',gap:10,marginBottom:10,flexWrap:'wrap'}}>
      <div style={{flex:mobile?'1 1 140px':'0 0 155px'}}><Inp id="sale-date-input" label="Date" value={date} onChange={setDate} type="date" required
        onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();document.getElementById('sale-credit-input')?.focus();}}}/></div>
      <div style={{flex:mobile?'1 1 120px':'0 0 125px'}}><Inp id="sale-credit-input" label="Credit Days" value={credit} onChange={v=>setCredit(Number(v)||30)} type="number" hint={sel?'Default: '+sel.credit+'d':''}
        onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();document.getElementById(sel?'item-search-input':'party-search-input')?.focus();}}}/></div>
    </div>

    {/* Party */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'12px 16px',marginBottom:10}}>
      <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Party <span style={{color:C.red}}>*</span></label>
      {sel
        ?<div>
          <div style={{display:'flex',alignItems:'center',gap:10,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <div style={{flex:1}}>
              <span onClick={()=>setLedgerParty(sel)} style={{fontWeight:700,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}}>{sel.name}</span>
              <span style={{fontSize:11,color:C.sub,marginLeft:8}}>{sel.city} · {sel.route} · {credit}d credit</span>
            </div>
            <Btn onClick={()=>{setPartyId('');setPq('');setCredit(30);setTransport('');}} variant="ghost" size="sm">Change</Btn>
          </div>
          <PartyInfoCard party={sel}/>
          <CreditRiskBanner party={sel}/>
        </div>
        :<div style={{position:'relative'}}>
          <input id="party-search-input" autoFocus value={pq} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck="false"
            onChange={e=>{setPq(e.target.value);setPIdx(0);}}
            onKeyDown={e=>{
              if(e.key==='ArrowDown'){e.preventDefault();setPIdx(i=>Math.min(i+1,(psugg.length||1)-1));}
              if(e.key==='ArrowUp')  {e.preventDefault();setPIdx(i=>Math.max(i-1,0));}
              if(e.key==='Enter'&&psugg.length){e.preventDefault();setPartyId(psugg[pIdx]?.id||psugg[0].id);setPq('');}
              else if(e.key==='Enter'&&pq.length>=2){e.preventDefault();setAddPartyName(pq);}
              if(e.key==='Escape'){setPq('');setPIdx(0);}
            }}
            placeholder="Start typing party name or city…"
            style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
            onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
          {(psugg.length>0||pq.length>=2)&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
            {psugg.map((p,pi)=><div key={p.id} onMouseDown={()=>{setPartyId(p.id);setPq('');}} onMouseEnter={()=>setPIdx(pi)}
              style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`,background:pi===pIdx?C.blueSoft:'transparent'}}>
              <span style={{fontWeight:600,color:C.txt}}>{p.name}</span>
              <span style={{fontSize:11,color:C.sub,marginLeft:8}}>{p.city} · {p.route}</span>
              {(()=>{const _od=p.type==='both'?getPartyNetBal(p.id):getCustomerBal(p.id);return _od!==0&&<span style={{fontSize:11,color:_od>0?C.red:C.green,marginLeft:8,fontWeight:600}}>{_od>0?'OD '+fmt(_od):'Credit '+fmt(-_od)}</span>;})()}
            </div>)}
            {pq.length>=2&&psugg.length===0&&<div onMouseDown={()=>setAddPartyName(pq)}
              style={{padding:'9px 14px',cursor:'pointer',color:C.blue,fontWeight:600,fontSize:13,background:C.blueSoft}}>
              + Add "{pq}" as new party
            </div>}
          </div>}
        </div>}
    </div>

    {/* Item entry + lines */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:10}}>
      {/* Previously bought */}
      {prevItems.length>0&&step==='item'&&<div style={{padding:'10px 14px',borderBottom:`1px solid ${C.bdr}`,background:'#FAFBFC'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:7}}>Previously bought ({prevItems.length})</div>
        <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(130px,1fr))',gap:6}}>
          {prevItems.map(({item,rate},i)=>(
            <button key={i} onMouseDown={()=>pickItem(item)} style={{display:'flex',flexDirection:'column',alignItems:'center',padding:'6px 10px',borderRadius:7,cursor:'pointer',fontFamily:'inherit',border:`1.5px solid ${C.bdr}`,background:C.surf,width:'100%'}}
              onMouseEnter={e=>{e.currentTarget.style.borderColor=C.blue;e.currentTarget.style.background=C.blueSoft;}}
              onMouseLeave={e=>{e.currentTarget.style.borderColor=C.bdr;e.currentTarget.style.background=C.surf;}}>
              <span style={{fontSize:11,fontWeight:600,color:C.txt,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',width:'100%',textAlign:'center'}}>{item.customer||item.internal}</span>
              <span style={{fontSize:11,fontWeight:700,color:C.blue,textAlign:'center'}}>₹{rate}/pc</span>
            </button>
          ))}
        </div>
      </div>}

      {/* Step input */}
      <div style={{padding:'10px 14px',background:step==='item'?C.blueSoft:step==='qty'?C.greenSoft:step==='rate'?C.amberSoft:C.purpleSoft,borderBottom:`1px solid ${C.bdr}`,position:'relative'}}>
        <div style={{display:'flex',gap:8,alignItems:'center'}}>
          {step!=='item'&&<span style={{fontSize:12,fontWeight:600,color:C.txt,whiteSpace:'nowrap',maxWidth:160,overflow:'hidden',textOverflow:'ellipsis'}}>
            {step==='rate'?`${draft.cName||draft.iName} × ${draft.qty}pc`:step==='warranty'?`${draft.cName||draft.iName} × ${draft.qty}pc @ ₹${draft.rate}`:draft.cName||draft.iName}
          </span>}
          {step==='warranty'
            ?<select id={stepInputId} value={draft.warranty} onChange={e=>setDraft(d=>({...d,warranty:e.target.value}))} onKeyDown={onKey}
              style={{flex:1,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${SC.warranty}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',fontWeight:500,background:C.surf}}>
              {WARRANTY_OPTIONS.map(w=><option key={w} value={w}>{w}</option>)}
            </select>
            :<input id={step==='item'?'item-search-input':stepInputId} key={step+draft.iName}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck="false"
              value={step==='item'?input:step==='qty'?draft.qty:String(draft.rate||'')}
              onChange={e=>{const v=e.target.value;if(step==='item'){setInput(v);setSi(0);}else if(step==='qty')setDraft(d=>({...d,qty:v}));else setDraft(d=>({...d,rate:v}));}}
              onKeyDown={onKey} placeholder={SL[step]}
              style={{flex:1,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${SC[step]}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',fontWeight:500}}/>}
          {step!=='item'&&<><Btn onClick={commit} size="sm" variant="success">Add</Btn><Btn onClick={()=>{setStep('item');setInput('');}} size="sm" variant="ghost">✕</Btn></>}
        </div>
        {step==='warranty'&&draft.cat==='Infrared'&&<label style={{display:'flex',alignItems:'center',gap:7,marginTop:9,fontSize:12,color:C.txt,cursor:'pointer'}}>
          <input type="checkbox" checked={draft.withJaali} onChange={e=>setDraft(d=>({...d,withJaali:e.target.checked}))}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();commit();}}}/>
          Include Jaali (net) — same qty
        </label>}
        {/* Suggestions */}
        {step==='item'&&isugg.length>0&&<div style={{position:'absolute',top:'calc(100% - 2px)',left:14,right:14,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,display:'flex',flexDirection:'column'}}>
          <div style={{overflowY:'auto',flex:1}}>
            {isugg.map((it,i)=>{
              const r=sel?getBestRate(sel.name,it.internal||'',it.customer||'',it.sale,it.id):it.sale;
              const expected=expectedMap[it.id]||0;
              return <div key={it.id} id={'isugg-'+i} onMouseDown={()=>{setSi(i);pickItem(it);}} onMouseEnter={()=>setSi(i)}
                style={{display:'flex',alignItems:'center',padding:'8px 14px',cursor:'pointer',background:i===si?C.blueSoft:'transparent',borderBottom:i<isugg.length-1?`1px solid ${C.bdr}`:'none'}}>
                <div style={{flex:1}}>
                  <span style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.internal||it.name}</span>
                  {it.customer&&it.customer!==it.internal&&<span style={{fontSize:10,color:C.muted,marginLeft:6}}>{it.customer}</span>}
                  <span style={{fontSize:11,color:C.sub,marginLeft:6}}>{it.cat} · {it.peti}pc/peti</span>
                  <div style={{fontSize:11,marginTop:1}}>
                    <span style={{color:(it.stock||0)<=0?C.red:C.sub,fontWeight:(it.stock||0)<=0?700:400}}>stock {it.stock||0}</span>
                    {expected>0&&<span style={{color:C.amber,fontWeight:600,marginLeft:6}}>+{expected} expected</span>}
                  </div>
                </div>
                <div style={{textAlign:'right',flexShrink:0}}>
                  <span style={{fontSize:13,fontWeight:700,color:r!==it.sale?C.amber:C.blue}}>₹{r}/pc</span>
                  {r!==it.sale&&<div style={{fontSize:10,color:C.muted}}>std ₹{it.sale}</div>}
                </div>
              </div>;
            })}
          </div>
          <div style={{padding:'4px 14px',fontSize:10,color:C.muted,background:'#F6F8FA',flexShrink:0}}>↑↓ · Enter select · Esc cancel</div>
        </div>}
        {step==='qty'&&draft.qty&&!isNaN(parseQty(draft.qty,draft.peti))&&<div style={{marginTop:4,fontSize:11,color:C.green}}>→ {parseQty(draft.qty,draft.peti)} pcs</div>}
      </div>

      {/* Lines */}
      <CardTable mobile={mobile} rows={[...lines,...freightLine]} keyFn={(l,i)=>l.id||i}
        emptyLabel={sel?'Type item or click chip above':'Select a party first'}
        footer={(lines.length>0||freightLine.length>0)?
          <div style={{display:'flex',justifyContent:'space-between',padding:'9px 12px',background:'#F6F8FA'}}>
            <span style={{fontWeight:700,color:C.txt}}>TOTAL</span>
            <span style={{fontSize:16,fontWeight:800,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(total)}</span>
          </div>:null}
        columns={[
          {key:'idx',label:'#',hideOnMobile:true,render:(l,i)=><span style={{color:C.muted,fontSize:11}}>{i+1}</span>},
          {key:'item',label:'Item',render:l=>{
            // Sales Orders (mode==='order') go to the dispatch/warehouse team
            // first, who know items by dispatch name, not the customer-
            // facing name (new request #1) — a direct Sale keeps showing
            // the customer-facing name as before.
            const primary=mode==='order'?(l.dispatchName||l.itemName):(l.customerName||l.itemName);
            return <div>
            <div style={{fontWeight:600,color:l.id==='__freight'?C.amber:C.txt}}>{primary}</div>
            {primary&&primary!==l.itemName&&<div style={{fontSize:10,color:C.muted}}>{l.itemName}</div>}
            {l.warranty&&l.warranty!=='no warranty'&&<div style={{fontSize:10,color:C.purple,fontWeight:600}}>🛡 {l.warranty}</div>}
            </div>;}},
          {key:'qty',label:'Qty',align:'right',render:(l,i)=>
            l.id!=='__freight'?<input value={l.qty} onChange={e=>editLine(i,'qty',e.target.value)} type="number" style={{width:60,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>:<span style={{color:C.amber,fontSize:12}}>1</span>},
          {key:'rate',label:'Rate ₹',align:'right',render:(l,i)=>
            l.id!=='__freight'?<input value={l.rate} onChange={e=>editLine(i,'rate',e.target.value)} type="number" style={{width:75,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>:<span style={{color:C.amber,fontSize:12}}>{fmt(l.rate)}</span>},
          {key:'amount',label:'Amount',align:'right',render:l=><span style={{fontWeight:700,color:l.id==='__freight'?C.amber:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(l.qty*l.rate)}</span>},
          {key:'actions',label:'',cardLabel:'',render:(l,i)=>l.id!=='__freight'?
            <Btn onClick={()=>setLines(p=>p.filter((_,j)=>j!==i))} variant="ghost" size="sm">Remove</Btn>:null},
        ]}/>
    </div>

    {/* Transport + Freight */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'12px 16px',marginBottom:10}}>
      <Grid2>
        <div style={{position:'relative'}}>
          <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Transport</label>
          <input id="sale-transport-input" value={transport} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck="false"
            onChange={e=>{setTransport(e.target.value);setTrIdx(0);}}
            onFocus={e=>{setTrFocus(true);e.target.style.borderColor=C.blue;}}
            onBlur={e=>{
              // Persist the "remembered transporter for this party" only on
              // blur/Enter/suggestion-pick — NOT on every keystroke. Every
              // save.*() call fires a live-update tick that the top-level
              // App() uses to remount the active module (so other tabs/
              // devices' changes show up without a manual refresh — see the
              // `key={mod+'#'+liveTick}` wrapper). Saving per character
              // typed here fired that remount on every keystroke, wiping
              // the entire in-progress Sales Order form the user was
              // filling in. Saving once, when the user is actually done
              // typing, keeps the "remember transporter" feature without
              // that side effect.
              setTrFocus(false);e.target.style.borderColor=C.bdr;
              if(sel&&transport){state.partyTransport[sel.id]=transport;save.partyTransport();}
            }}
            onKeyDown={e=>{
              if(e.key==='ArrowDown'){e.preventDefault();setTrIdx(i=>Math.min(i+1,(trSuggestions.length||1)-1));}
              if(e.key==='ArrowUp'){e.preventDefault();setTrIdx(i=>Math.max(i-1,0));}
              if(e.key==='Enter'){
                e.preventDefault();
                if(trSuggestions.length){
                  const name=trSuggestions[trIdx]||trSuggestions[0];
                  setTransport(name);if(sel){state.partyTransport[sel.id]=name;save.partyTransport();}
                }
                setTrFocus(false);
                document.getElementById('sale-bilty-input')?.focus();
              }
              if(e.key==='Escape')setTrFocus(false);
            }}
            placeholder="Garage / transporter name"
            style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
          {trFocus&&trSuggestions.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
            {trSuggestions.map((name,i)=><div key={i}
              onMouseDown={()=>{setTransport(name);setTrIdx(i);if(sel){state.partyTransport[sel.id]=name;save.partyTransport();}}}
              onMouseEnter={()=>setTrIdx(i)}
              style={{padding:'8px 14px',cursor:'pointer',fontSize:13,borderBottom:i<trSuggestions.length-1?`1px solid ${C.bdr}`:'none',background:i===trIdx?C.blueSoft:'transparent'}}>
              <span style={{fontWeight:600,color:C.txt}}>{name}</span>
              {cityTopTransporters.includes(name)&&sel&&<span style={{fontSize:10,color:C.blue,marginLeft:6}}>· used for {sel.city}</span>}
            </div>)}
          </div>}
        </div>
        <Inp id="sale-bilty-input" label="Bilty / LR No." value={bilty} onChange={setBilty} placeholder="LR number" autoComplete="off"
          onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();const next=fMode==='paid'?document.getElementById('sale-freight-amt-input'):null;if(next)next.focus();else doSave();}}}/>
      </Grid2>
      <div style={{marginTop:10}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:6}}>Freight</label>
        <div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
          {[['topay','To Pay by party'],['','Not applicable'],['paid','Paid by us']].map(([val,lbl])=>(
            <button key={val} onClick={()=>{setFMode(val);if(val!=='paid')setFAddToInv(false);}} style={{padding:'5px 13px',borderRadius:20,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit',border:`1.5px solid ${fMode===val?C.blue:C.bdr}`,background:fMode===val?C.blueSoft:'transparent',color:fMode===val?C.blue:C.sub}}>{lbl}</button>
          ))}
          {fMode==='paid'&&<>
            <input id="sale-freight-amt-input" value={fAmt} onChange={e=>setFAmt(e.target.value)} type="number" placeholder="Rs amount" autoComplete="off"
              onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();doSave();}}}
              style={{width:90,padding:'5px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
            <label style={{display:'flex',alignItems:'center',gap:5,fontSize:12,color:C.txt,cursor:'pointer'}}>
              <input type="checkbox" checked={fAddToInv} onChange={e=>setFAddToInv(e.target.checked)}/>Add to invoice
            </label>
          </>}
        </div>
      </div>
    </div>

    {/* Save */}
    <div style={{display:'flex',flexDirection:mobile?'column-reverse':'row',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={resetForm} variant="secondary" size="sm">Clear</Btn>
      <Btn onClick={doSave} disabled={saving||!partyId||!lines.length} size="md" icon={mode==='order'?'📲':'💾'}>{saving?'Saving…':(mode==='order'?'Send to Dispatch · ':'Save · ')+fmt(total)}</Btn>
    </div>
  </div>;
}

// ── DISPATCH PREVIEW ──────────────────────────────────────────────────────────
function DispatchPreviewModal({order,onClose}){
  const{toast,TC}=useToast();
  const[editableItems,setEditableItems]=useState(()=>(order.items||[]).map(l=>({...l})));
  const updateName=(idx,val)=>setEditableItems(items=>items.map((l,i)=>i===idx?{...l,dispatchName:val}:l));
  const commitName=idx=>{
    const line=editableItems[idx];
    if(!line.itemId||!line.dispatchName)return;
    const it=state.items.find(x=>x.id===line.itemId);
    if(it&&it.dispatchName!==line.dispatchName){
      state.items=state.items.map(x=>x.id===line.itemId?{...x,dispatchName:line.dispatchName}:x);
      save.items();
      toast('Remembered "'+line.dispatchName+'" for dispatch ✓');
    }
    state.orders=state.orders.map(o=>o.id===order.id?{...o,items:o.items.map(l=>l.itemId===line.itemId?{...l,dispatchName:line.dispatchName}:l)}:o);
    save.orders();
  };
  const party=state.parties.find(p=>p.id===order.partyId);
  const totalQty=editableItems.reduce((s,l)=>s+(l.qty||0),0);
  const totalAmount=editableItems.reduce((s,l)=>s+(l.amount??(l.qty*l.rate)),0);
  const mergedItems=mergeBundledLines(editableItems);
  const text=()=>applyTemplate('dispatch',{
    date:fmtD(order.date),partyName:order.partyName,city:party?.city||'',
    items:mergedItems.map(l=>'• '+(l.dispatchName||l.itemName)+' x '+l.qty+' pcs @ '+fmt(l.rate)+' = '+fmt(l.amount??(l.qty*l.rate))).join('\n'),
    totalQty,totalAmount:fmt(totalAmount),
    transport:order.transport?'*Transport:* '+order.transport+(order.bilty?' | LR: '+order.bilty:''):'',
  });
  const nameableIdx=editableItems.map((l,i)=>l.itemId&&!l.bundledJaali?i:-1).filter(i=>i>=0);
  return <Modal title="Send to Dispatch" onClose={onClose} width={500}>
    <TC/>
    {nameableIdx.length>0&&<div style={{marginBottom:14}}>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:6}}>
        Dispatch names <span style={{fontWeight:400,color:C.muted,textTransform:'none',letterSpacing:0}}>— edit to correct, remembered for next time</span>
      </div>
      <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden'}}>
        {nameableIdx.map((idx,j)=><div key={idx} style={{display:'flex',alignItems:'center',gap:8,padding:'6px 10px',borderBottom:j<nameableIdx.length-1?`1px solid ${C.bdr}`:'none'}}>
          <span style={{fontSize:11,color:C.muted,flexShrink:0,maxWidth:110,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={editableItems[idx].itemName}>{editableItems[idx].itemName}</span>
          <input value={editableItems[idx].dispatchName||''} onChange={e=>updateName(idx,e.target.value)} onBlur={()=>commitName(idx)}
            style={{flex:1,padding:'4px 8px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
        </div>)}
      </div>
    </div>}
    <div style={{background:'#F6F8FA',borderRadius:9,border:`1px solid ${C.bdr}`,padding:14,marginBottom:16,
      fontFamily:'monospace',fontSize:12,lineHeight:1.9,whiteSpace:'pre-wrap',color:C.txt,maxHeight:260,overflowY:'auto'}}>{text()}</div>
    {/* wa.me with no phone number opens WhatsApp's own contact/group picker,
        so the user picks the recipient fresh each time instead of a baked-in number */}
    <a href={'https://wa.me/?text='+encodeURIComponent(text())} target="_blank" rel="noreferrer" onClick={onClose}
      style={{display:'flex',alignItems:'center',justifyContent:'center',gap:10,padding:'13px 20px',
        background:'#25D366',color:'#fff',borderRadius:9,textDecoration:'none',fontWeight:700,fontSize:14,marginBottom:16}}>📲 Send to Dispatch</a>
    <div style={{display:'flex',gap:8,justifyContent:'space-between',alignItems:'center'}}>
      <button onClick={()=>{navigator.clipboard?.writeText(text());toast('Copied');}}
        style={{padding:'6px 14px',borderRadius:7,border:`1px solid ${C.bdr}`,background:C.surf,fontSize:12,cursor:'pointer',fontFamily:'inherit',color:C.sub}}>📋 Copy</button>
      <Btn onClick={onClose} variant="secondary">Close</Btn>
    </div>
  </Modal>;
}

// ── REVIEW ORDER → INVOICE ────────────────────────────────────────────────────
// Partial dispatch: the order's own `qty` per line is kept as `orderedQty`
// (untouched reference) while the editable `qty` is "dispatching now" — it
// can be reduced below the ordered qty when only part of a line is actually
// going out. Any shortfall (orderedQty - qty) stays on the order as its new
// qty rather than being silently dropped, so the order only flips to
// status:'invoiced' once every line's remaining qty has reached zero;
// otherwise it goes back to 'pending' with just the undispatched remainder,
// ready to be reviewed again next time the rest ships.
function ReviewOrderModal({order,onClose,onSaved}){
  const[lines,setLines]=useState(()=>(order.items||[]).map(l=>({...l,orderedQty:l.qty})));
  const{toast,TC}=useToast();
  // Transport/freight charge recoverable from the buyer (new request #1) —
  // the order was created with a freight mode/amount already (set once in
  // SaleEntry), but the actual amount is often only known for sure at
  // dispatch time (that's when the transporter is actually booked), so
  // this re-exposes the same fMode/fAmt/fAddToInv controls here, editable,
  // seeded from whatever was set on the order. Mirrors SaleEntry's
  // freightLine pattern exactly: when mode is 'paid' and "add to invoice"
  // is checked, it becomes a billable "Freight" line on the invoice.
  const[fMode,setFMode]=useState(order.freightMode||'');
  const[fAmt,setFAmt]=useState(String(order.freightAmt||''));
  const[fAddToInv,setFAddToInv]=useState(!!order.freightAddToInv);
  // Dispatch photos (new request #4) — reuses the exact same Supabase
  // Storage upload helper already built for Catalogue photos (DB.uploadPhoto),
  // just keyed under the order id instead of an item id. Stored on the sale
  // once invoiced (sale.dispatchPhotos) so InvoiceModal's WhatsApp-send step
  // can offer them in its clipboard copy-loop alongside the invoice image.
  const[dispatchPhotos,setDispatchPhotos]=useState([]);
  const[uploading,setUploading]=useState(false);
  const addPhotos=async e=>{
    const files=Array.from(e.target.files||[]);
    e.target.value='';
    if(!files.length)return;
    setUploading(true);
    try{
      const urls=[];
      for(const f of files){ urls.push(await DB.uploadPhoto(f,order.id)); }
      setDispatchPhotos(p=>[...p,...urls]);
    }catch(err){
      toast('Photo upload failed: '+(err?.message||err),'error');
    }finally{
      setUploading(false);
    }
  };
  const removePhoto=url=>{ setDispatchPhotos(p=>p.filter(u=>u!==url)); DB.deletePhoto(url); };
  const editLine=(i,k,v)=>setLines(p=>p.map((l,j)=>{
    if(j!==i)return l;
    if(k==='qty'){ const q=Math.max(0,Math.min(Number(v)||0,l.orderedQty)); return {...l,qty:q}; }
    return {...l,[k]:Number(v)||0};
  }));
  const freightLine=useMemo(()=>fMode==='paid'&&fAddToInv&&Number(fAmt)>0?[{id:'__freight',itemName:'Freight',customerName:'Freight',peti:1,qty:1,rate:Number(fAmt)}]:[],[fMode,fAddToInv,fAmt]);
  const total=lines.reduce((s,l)=>s+(l.qty*l.rate),0)+freightLine.reduce((s,l)=>s+l.rate,0);
  const anyPartial=lines.some(l=>l.qty<l.orderedQty);
  const doCreateInvoice=()=>{
    const dispatchedLines=lines.filter(l=>(l.qty||0)>0);
    if(!dispatchedLines.length)return toast('Enter a qty to dispatch for at least one item','error');
    if(!confirmCreditRisk(state.parties.find(p=>p.id===order.partyId)))return;
    const id=uid('SAL');
    const allItems=[...dispatchedLines,...freightLine].map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,dispatchName:l.dispatchName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,warranty:l.warranty,bundledJaali:l.bundledJaali}));
    const invTotal=allItems.reduce((s,l)=>s+l.amount,0);
    const sale={id,date:today(),partyId:order.partyId,partyName:order.partyName,transport:order.transport,bilty:order.bilty,
      freightMode:fMode,freightAmt:Number(fAmt)||0,freightAddToInv:fAddToInv,creditDays:order.creditDays,
      items:allItems,total:invTotal,orderId:order.id,dispatchPhotos,createdAt:new Date().toISOString()};
    state.sales=[sale,...state.sales];save.sales();
    dispatchedLines.forEach(l=>adjustStock(l.itemId,-l.qty));
    const remainingItems=lines.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,dispatchName:l.dispatchName,
      qty:l.orderedQty-(l.qty||0),rate:l.rate,warranty:l.warranty,bundledJaali:l.bundledJaali,availability:l.availability,linkedPoId:l.linkedPoId}))
      .filter(l=>l.qty>0);
    const fullyDispatched=remainingItems.length===0;
    state.orders=state.orders.map(o=>o.id===order.id?{
      ...o,
      items:fullyDispatched?o.items:remainingItems,
      status:fullyDispatched?'invoiced':'pending',
      total:fullyDispatched?o.total:remainingItems.reduce((s,l)=>s+l.qty*l.rate,0),
    }:o);
    save.orders();
    onSaved?.(sale);
  };
  useEffect(()=>{
    const onKey=e=>{
      if(e.target.tagName==='INPUT')return;
      if(e.key==='Enter'){e.preventDefault();doCreateInvoice();}
      if(e.key==='Escape'){e.preventDefault();onClose();}
    };
    document.addEventListener('keydown',onKey);
    return()=>document.removeEventListener('keydown',onKey);
  },[lines]);
  return <Modal title="Review Before Invoice" onClose={onClose} width={620}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Confirm what was actually dispatched — reduce the qty for any item that's only partly going out now. Whatever's left stays on this Sales Order to dispatch later.</div>
    <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,marginBottom:14}}>
      <thead><tr style={{background:'#F6F8FA'}}>
        {['Item','Ordered','Dispatching Now','Rate ₹','Amount'].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>0?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
      </tr></thead>
      <tbody>
        {lines.map((l,i)=><tr key={l.id||i} style={{borderBottom:`1px solid ${C.bdr}`}}>
          {/* Dispatch step — the warehouse team works off the dispatch name,
              not the customer-facing one (new request #1). */}
          <td style={{padding:'7px 12px',fontWeight:600,color:C.txt}}>{l.dispatchName||l.itemName}</td>
          <td style={{padding:'7px 12px',textAlign:'right',color:C.sub}}>{l.orderedQty}</td>
          <td style={{padding:'7px 12px',textAlign:'right'}}>
            <input value={l.qty} onChange={e=>editLine(i,'qty',e.target.value)} type="number" min={0} max={l.orderedQty}
              style={{width:60,padding:'3px 7px',borderRadius:5,border:`1px solid ${l.qty<l.orderedQty?C.amber:C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>
            {l.qty<l.orderedQty&&<div style={{fontSize:10,color:C.amber,marginTop:2}}>{l.orderedQty-l.qty} left on order</div>}
          </td>
          <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.rate} onChange={e=>editLine(i,'rate',e.target.value)} type="number" style={{width:75,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
          <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue}}>{fmt(l.qty*l.rate)}</td>
        </tr>)}
        {freightLine.map(l=><tr key={l.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
          <td style={{padding:'7px 12px',fontWeight:600,color:C.sub}}>{l.itemName}</td>
          <td style={{padding:'7px 12px',textAlign:'right',color:C.muted}}>—</td>
          <td style={{padding:'7px 12px',textAlign:'right',color:C.muted}}>—</td>
          <td style={{padding:'7px 12px',textAlign:'right',color:C.sub}}>{fmt(l.rate)}</td>
          <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue}}>{fmt(l.rate)}</td>
        </tr>)}
      </tbody>
      <tfoot><tr style={{background:'#F6F8FA'}}>
        <td colSpan={4} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>TOTAL (dispatching now)</td>
        <td style={{padding:'9px 12px',textAlign:'right',fontSize:16,fontWeight:800,color:C.blue}}>{fmt(total)}</td>
      </tr></tfoot>
    </table>
    {/* Transport charge recoverable from the buyer (new request #1) — same
        fMode/fAmt/fAddToInv controls as SaleEntry, editable here at the
        actual moment of dispatch (when the real transporter/charge is
        known), seeded from whatever was set when the order was created. */}
    <div style={{marginBottom:14}}>
      <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:6}}>Transport / Freight Charge</label>
      <div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
        {[['topay','To Pay by party'],['','Not applicable'],['paid','Paid by us']].map(([val,lbl])=>(
          <button key={val} onClick={()=>{setFMode(val);if(val!=='paid')setFAddToInv(false);}} style={{padding:'5px 13px',borderRadius:20,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit',border:`1.5px solid ${fMode===val?C.blue:C.bdr}`,background:fMode===val?C.blueSoft:'transparent',color:fMode===val?C.blue:C.sub}}>{lbl}</button>
        ))}
        {fMode==='paid'&&<>
          <input value={fAmt} onChange={e=>setFAmt(e.target.value)} type="number" placeholder="Rs amount" autoComplete="off"
            style={{width:90,padding:'5px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
          <label style={{display:'flex',alignItems:'center',gap:5,fontSize:12,color:C.txt,cursor:'pointer'}}>
            <input type="checkbox" checked={fAddToInv} onChange={e=>setFAddToInv(e.target.checked)}/>Recover from buyer (add to invoice)
          </label>
        </>}
      </div>
    </div>
    {/* Dispatch photos (new request #4) — uploaded here, ride along on the
        sale record, offered in InvoiceModal's WhatsApp-send step right
        after this invoice is created (App() already auto-opens InvoiceModal
        via doneSale once onSaved fires below). */}
    <div style={{marginBottom:14}}>
      <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:6}}>Dispatch Photos <span style={{fontWeight:400,color:C.muted,textTransform:'none',letterSpacing:0}}>— optional, shared with the invoice on WhatsApp</span></label>
      <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
        {dispatchPhotos.map(url=><div key={url} style={{position:'relative'}}>
          <img src={url} alt="" style={{width:52,height:52,objectFit:'cover',borderRadius:7,border:`1px solid ${C.bdr}`}}/>
          <button onClick={()=>removePhoto(url)} title="Remove" style={{position:'absolute',top:-6,right:-6,width:18,height:18,borderRadius:9,border:'none',background:C.red,color:'#fff',fontSize:11,lineHeight:1,cursor:'pointer',fontFamily:'inherit'}}>×</button>
        </div>)}
        <label style={{width:52,height:52,display:'flex',alignItems:'center',justifyContent:'center',borderRadius:7,border:`1.5px dashed ${C.bdr}`,cursor:uploading?'default':'pointer',fontSize:18,color:C.sub}}>
          {uploading?'…':'＋'}
          <input type="file" accept="image/*" multiple onChange={addPhotos} disabled={uploading} style={{display:'none'}}/>
        </label>
      </div>
    </div>
    {anyPartial&&<div style={{padding:'8px 12px',borderRadius:7,background:C.amberSoft,color:C.amber,fontSize:12,fontWeight:600,marginBottom:10}}>This is a partial dispatch — the undispatched remainder will stay on this Sales Order as "Pending" for next time.</div>}
    <div style={{fontSize:11,color:C.muted,marginBottom:10}}>Press Enter to create the invoice, Esc to cancel.</div>
    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={onClose} variant="secondary">Cancel (Esc)</Btn>
      <Btn onClick={doCreateInvoice} icon="🧾">{anyPartial?'Create Partial Invoice (Enter)':'Create Invoice (Enter)'}</Btn>
    </div>
  </Modal>;
}

// ── NEW ORDER MODULE ──────────────────────────────────────────────────────────
function OrdersModule({navigate,dispatchOrder,setDispatchOrder,reviewOrder,setReviewOrder,doneSale,setDoneSale}){
  // dispatchOrder/reviewOrder/doneSale are now owned by App() and passed in
  // as props (see App() for why: a save.orders() call in openReview/onSaved
  // below triggers a forced remount of this whole module via the live-tick
  // key, which used to wipe whatever local state we'd just set in the same
  // handler — e.g. "Send to Dispatch" never showing the just-created
  // order's transport line, because the modal holding it got discarded
  // before it ever painted).
  const[editOrder,setEditOrder]=useState(null);
  const[linkCtx,setLinkCtx]=useState(null); // {orderId,itemIdx,itemId,itemName}
  const[_fv,_setFv]=useState(0); const forceUpdate=()=>_setFv(v=>v+1);
  const{toast,TC}=useToast();

  const pending=useMemo(()=>state.orders.filter(o=>o.status!=='invoiced').sort((a,b)=>b.createdAt.localeCompare(a.createdAt)),[state.orders.length,_fv]);

  const openReview=o=>{
    if(o.status!=='dispatched'){state.orders=state.orders.map(x=>x.id===o.id?{...x,status:'dispatched',dispatchedAt:new Date().toISOString()}:x);save.orders();forceUpdate();DB.notify('📦 Order Dispatched', describeOrder(o));}
    setReviewOrder(o);
  };

  // Backorder linkage — sets linkedPoId on one line of one order; the line's
  // displayed status then recomputes live from that PO's status (see
  // computeOrderLineStatus) with no further sync needed.
  const linkPo=(orderId,itemIdx,poId)=>{
    state.orders=state.orders.map(o=>o.id!==orderId?o:{...o,items:o.items.map((l,j)=>j!==itemIdx?l:{...l,linkedPoId:poId})});
    save.orders();
    setLinkCtx(null);
    forceUpdate();
    toast('Linked to Purchase Order ✓');
  };

  return <div>
    <TC/>
    <SectionHead title="Sales Order" sub="Punch the order, send it to dispatch, then create the invoice once it's out the door"/>
    <SaleEntry mode="order" onSaved={order=>{forceUpdate();setDispatchOrder(order);DB.notify('🆕 New Sales Order', describeOrder(order));}}/>

    {pending.length>0&&<div>
      <h3 style={{fontSize:14,fontWeight:700,color:C.txt,margin:'0 0 10px'}}>Sales Orders ({pending.length})</h3>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
        <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
          <thead><tr style={{background:'#F6F8FA'}}>
            {['Date','Party','Items','Amount',''].map((h,i)=><th key={i} style={{padding:'9px 14px',textAlign:i===3?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
          </tr></thead>
          <tbody>
            {pending.map(o=><tr key={o.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
              <td style={{padding:'9px 14px',whiteSpace:'nowrap',color:C.sub,verticalAlign:'top'}}>{fmtD(o.date)}</td>
              <td style={{padding:'9px 14px',fontWeight:600,color:C.txt,verticalAlign:'top'}}>
                {o.partyName}
                {/* "✅ Dispatched" only flips order.status to 'dispatched' and
                    opens ReviewOrderModal — the Sale itself (and thus this
                    order dropping off Sales Log/Party Ledger visibility) only
                    happens once "Create Invoice" is actually clicked inside
                    that modal. If the modal gets closed/escaped first, the
                    order silently sits here forever looking untouched. This
                    badge is the fix: make that half-finished state visible so
                    it never gets lost again (root cause of "dispatched from
                    phone, missing from Sales Log/ledger"). */}
                {o.status==='dispatched'&&<div style={{marginTop:3}}><Badge v="⏳ Invoice Pending" color="amber"/></div>}
              </td>
              <td style={{padding:'9px 14px',fontSize:12,color:C.sub}}>
                {(o.items||[]).map((x,j)=><div key={j} style={{marginBottom:4}}>
                  {/* Sales Orders list — dispatch-facing, use dispatch name (new request #1) */}
                  <span style={{display:'block'}}>{(x.dispatchName||x.itemName)} ×{x.qty}</span>
                  {x.availability==='outOfStock'&&(()=>{const st=computeOrderLineStatus(x);return <div style={{display:'flex',alignItems:'center',gap:6,marginTop:2}}>
                    <Badge v={st.label} color={st.color}/>
                    {!x.linkedPoId&&<button onClick={()=>setLinkCtx({orderId:o.id,itemIdx:j,itemId:x.itemId,itemName:x.dispatchName||x.itemName})}
                      style={{border:'none',background:'none',color:C.blue,cursor:'pointer',fontSize:11,fontWeight:700,textDecoration:'underline',padding:0}}>Link to PO</button>}
                  </div>;})()}
                </div>)}
              </td>
              <td style={{padding:'9px 14px',textAlign:'right',fontWeight:700,color:C.blue,verticalAlign:'top'}}>{fmt(o.total)}</td>
              <td style={{padding:'9px 14px',textAlign:'center',verticalAlign:'top'}}>
                <div style={{display:'flex',gap:4,alignItems:'center',justifyContent:'center',flexWrap:'wrap'}}>
                  <IconBtn onClick={()=>setEditOrder(o)} title="Edit this order">✏️</IconBtn>
                  <IconBtn onClick={()=>setDispatchOrder(o)} title="Send to Dispatch (WhatsApp)">📲</IconBtn>
                  <Btn onClick={()=>openReview(o)} size="sm" variant="success">{o.status==='dispatched'?'🧾 Finish Invoice':'✅ Dispatched'}</Btn>
                </div>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </div>}

    {/* dispatchOrder/reviewOrder/doneSale modals render at the App() level now
        — see this module's top-of-function comment — so they're not shown
        here even though their triggers (above) still live in this module. */}
    {editOrder&&<EditOrderModal order={editOrder} onClose={()=>setEditOrder(null)} onSaved={()=>{setEditOrder(null);forceUpdate();}}/>}
    {linkCtx&&<LinkPurchaseOrderModal itemId={linkCtx.itemId} itemName={linkCtx.itemName}
      onPick={poId=>linkPo(linkCtx.orderId,linkCtx.itemIdx,poId)}
      onClose={()=>setLinkCtx(null)}
      onCreateNew={()=>{setLinkCtx(null);navigate?.('purch-log');toast('Book the Purchase Order here, then come back to Sales Order to link it');}}/>}
  </div>;
}

// Picker for backorder linkage — open (not-yet-received) Purchase Orders
// that already carry this item, so an out-of-stock sales-order line can be
// pointed at the real PO restocking it. Creating a brand-new PO inline here
// would mean re-embedding the whole PurchaseEntry form a second time (it's
// already embedded once at the top of PurchLog) just to recover the new
// purchase's id — instead this hands off to the existing Purchases screen
// and the user comes back to link afterward; called out as a deliberate
// scope trim, not an oversight.
function LinkPurchaseOrderModal({itemId,itemName,onPick,onClose,onCreateNew}){
  const candidates=useMemo(()=>state.purchases.filter(p=>getPurchaseStatus(p)!=='received'&&(p.items||[]).some(l=>l.itemId===itemId))
    .sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||'')),[itemId,state.purchases.length]);
  return <Modal title={'Link "'+itemName+'" to a Purchase Order'} onClose={onClose} width={520}>
    {candidates.length===0
      ?<div style={{padding:'10px 0',color:C.sub,fontSize:13}}>No open Purchase Orders have this item yet.</div>
      :<div style={{display:'flex',flexDirection:'column',gap:8,marginBottom:14}}>
        {candidates.map(p=>{
          const line=(p.items||[]).find(l=>l.itemId===itemId);
          const st=getPurchaseStatus(p);
          return <div key={p.id} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'9px 12px',borderRadius:7,border:`1px solid ${C.bdr}`}}>
            <div>
              <div style={{fontWeight:600,color:C.txt,fontSize:13}}>{p.partyName} · {fmtD(p.date)}</div>
              <div style={{fontSize:11,color:C.sub}}>Qty {line?.qty||0} · <Badge v={st==='dispatched'?(p.dispatchedOn?'Dispatched '+fmtD(p.dispatchedOn):'Dispatched'):st==='ordered'?'Ordered':st} color={st==='dispatched'?'amber':'blue'}/>{p.expectedDate?' · exp '+fmtD(p.expectedDate):''}</div>
            </div>
            <Btn onClick={()=>onPick(p.id)} size="sm">Link</Btn>
          </div>;
        })}
      </div>}
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',borderTop:`1px solid ${C.bdr}`,paddingTop:12}}>
      <span style={{fontSize:12,color:C.sub}}>Don't see it?</span>
      <Btn onClick={onCreateNew} variant="secondary" size="sm">+ Book a new Purchase Order</Btn>
    </div>
  </Modal>;
}

function EditSaleModal({sale,onClose,onSaved}){
  const[date,setDate]=useState(sale.date||today());
  const[partyId,setPartyId]=useState(sale.partyId||'');
  const[pq,setPq]=useState('');
  const[transport,setTransport]=useState(sale.transport||'');
  const[bilty,setBilty]=useState(sale.bilty||'');
  const[fMode,setFMode]=useState(sale.freightMode||'');
  const[fAmt,setFAmt]=useState(String(sale.freightAmt||''));
  const[credit,setCredit]=useState(sale.creditDays||30);
  const[lines,setLines]=useState((sale.items||[]).map((it,i)=>({id:'EL'+i,itemId:it.itemId||'',itemName:it.itemName||'',customerName:it.customerName||it.itemName||'',dispatchName:it.dispatchName,qty:it.qty||0,rate:it.rate||0,bundledJaali:it.bundledJaali})));
  const[step,setStep]=useState('item');
  const[input,setInput]=useState('');
  const[si,setSi]=useState(0);
  const[draft,setDraft]=useState({itemId:'',iName:'',cName:'',peti:1,qty:'',rate:''});
  const[swapIdx,setSwapIdx]=useState(null);
  const[swapQ,setSwapQ]=useState('');
  const[swapSi,setSwapSi]=useState(0);
  const{toast,TC}=useToast();
  const custs=useMemo(()=>state.parties.filter(isCustomerParty),[state.parties.length]);
  const selParty=useMemo(()=>custs.find(p=>p.id===partyId),[custs,partyId]);
  const psugg=useMemo(()=>pq.length<1?[]:custs.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,6),[custs,pq]);
  const total=useMemo(()=>lines.reduce((s,l)=>s+(Number(l.qty)||0)*(Number(l.rate)||0),0),[lines]);
  useEffect(()=>{if(step!=='item'){setTimeout(()=>{const el=document.getElementById('edit-step-input');if(el)el.focus();},30);}else{setTimeout(()=>{const el=document.getElementById('edit-item-search');if(el)el.focus();},30);}  },[step,draft.iName]);
  const searchItems=q=>{q=q.trim().toLowerCase();if(!q)return[];const words=q.split(/[\s,]+/).filter(Boolean);return state.items.filter(it=>it.active!==false).map(it=>{const cn=(it.customer||it.internal||'').toLowerCase();const hay=[cn,(it.internal||'').toLowerCase(),(it.cat||'').toLowerCase()].join(' ');let sc=0;for(const w of words){if(cn.includes(w))sc+=10;if(hay.includes(w))sc+=4;if(cn.startsWith(w))sc+=10;}if(cn.includes(q))sc+=15;return{it,sc};}).filter(x=>x.sc>0).sort((a,b)=>b.sc-a.sc).slice(0,8).map(x=>x.it);};
  const isugg=useMemo(()=>step==='item'?searchItems(input):[],[input,step]);
  const swapSugg=useMemo(()=>swapIdx===null?[]:searchItems(swapQ),[swapQ,swapIdx]);
  const pickItem=it=>{const rate=selParty?getBestRate(selParty.name,it.internal||'',it.customer||'',it.sale):it.sale;setDraft({itemId:it.id,iName:it.internal||it.name||'',cName:it.customer||it.internal||'',peti:it.peti,qty:'',rate});setStep('qty');setInput('');setSi(0);};
  const commit=()=>{const qty=parseQty(draft.qty,draft.peti);if(isNaN(qty)||qty<=0)return toast('Invalid qty','error');setLines(p=>[...p,{id:uid('EL'),itemId:draft.itemId,itemName:draft.iName,customerName:draft.cName,qty,rate:Number(draft.rate)||0}]);setDraft({itemId:'',iName:'',cName:'',peti:1,qty:'',rate:''});setStep('item');setInput('');setSi(0);};
  const swapItem=it=>{const i=swapIdx;if(i==null)return;const rate=selParty?getBestRate(selParty.name,it.internal||'',it.customer||'',it.sale):it.sale;setLines(p=>p.map((l,j)=>j!==i?l:{...l,itemId:it.id,itemName:it.internal||it.name||'',customerName:it.customer||it.internal||'',rate}));setSwapIdx(null);setSwapQ('');setSwapSi(0);};
  const onKey=e=>{if(step==='item'){if(e.key==='ArrowDown'){e.preventDefault();setSi(i=>Math.min(i+1,(isugg.length||1)-1));}if(e.key==='ArrowUp'){e.preventDefault();setSi(i=>Math.max(i-1,0));}if(e.key==='Enter'&&isugg.length){e.preventDefault();pickItem(isugg[si]||isugg[0]);}if(e.key==='Escape'){setInput('');setSi(0);}}else if(step==='qty'){if(e.key==='Enter'){e.preventDefault();if(!draft.qty)return;const q=parseQty(draft.qty,draft.peti);if(isNaN(q))return toast('Invalid qty','error');setDraft(d=>({...d,qty:String(q)}));setStep('rate');}if(e.key==='Escape'){setStep('item');setInput('');}}else if(step==='rate'){if(e.key==='Enter'){e.preventDefault();commit();}if(e.key==='Escape'){setStep('qty');}}};
  const editLine=(i,k,v)=>setLines(p=>p.map((l,j)=>j!==i?l:{...l,[k]:k==='qty'||k==='rate'?Number(v)||0:v}));
  const doSave=()=>{
    if(!lines.length)return toast('Add at least one item','error');
    if(!date)return toast('Enter the date','error');
    const updated={...sale,date,partyId,partyName:selParty?.name||sale.partyName,transport,bilty,freightMode:fMode,freightAmt:Number(fAmt)||0,creditDays:credit,items:lines.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,dispatchName:l.dispatchName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,bundledJaali:l.bundledJaali})),total,updatedAt:new Date().toISOString()};
    state.sales=state.sales.map(s=>s.id===sale.id?updated:s);save.sales();
    const oldQty={},newQty={};
    (sale.items||[]).forEach(l=>{oldQty[l.itemId]=(oldQty[l.itemId]||0)+l.qty;});
    lines.forEach(l=>{newQty[l.itemId]=(newQty[l.itemId]||0)+l.qty;});
    const ids=new Set([...Object.keys(oldQty),...Object.keys(newQty)]);
    ids.forEach(id=>{const delta=(newQty[id]||0)-(oldQty[id]||0); if(delta)adjustStock(id,-delta);});
    toast('Sale updated ✓');onSaved?.();onClose();
  };
  const SC={item:C.blue,qty:C.green,rate:C.amber};const SL={item:'Type item name to add…',qty:'Qty or "1 peti"',rate:'Rate ₹/pc'};
  return <Modal title={'Edit Sale — '+(sale.partyName||'?')} onClose={onClose} width={680}>
    <TC/>
    <Grid2>
      <Inp label="Date" value={date} onChange={setDate} type="date" required/>
      <Inp label="Credit Days" value={credit} onChange={v=>setCredit(Number(v)||30)} type="number"/>
      <div style={{gridColumn:'1/-1'}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Party</label>
        {selParty
          ?<div style={{display:'flex',alignItems:'center',gap:10,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,color:C.txt}}>{selParty.name}</span>
            <Btn onClick={()=>{setPartyId('');setPq('');}} variant="ghost" size="sm">Change</Btn>
          </div>
          :<div style={{position:'relative'}}>
            <input value={pq} autoComplete="off" onChange={e=>setPq(e.target.value)} placeholder="Type party name…"
              style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {psugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
              {psugg.map(p=><div key={p.id} onMouseDown={()=>{setPartyId(p.id);setPq('');}} style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}} onMouseEnter={e=>e.currentTarget.style.background='#F9FAFB'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                <span style={{fontWeight:600,color:C.txt}}>{p.name}</span></div>)}
            </div>}
          </div>}
      </div>
      <Inp label="Transport" value={transport} onChange={setTransport} placeholder="Garage name" autoComplete="off"/>
      <Inp label="Bilty / LR" value={bilty} onChange={setBilty} placeholder="LR number" autoComplete="off"/>
    </Grid2>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',margin:'14px 0'}}>
      <div style={{padding:'10px 14px',background:SC[step]+'18',borderBottom:`1px solid ${C.bdr}`,position:'relative'}}>
        <div style={{display:'flex',gap:8,alignItems:'center'}}>
          {step!=='item'&&<span style={{fontSize:12,fontWeight:600,color:C.txt,whiteSpace:'nowrap',maxWidth:130,overflow:'hidden',textOverflow:'ellipsis'}}>{step==='rate'?`${draft.cName} × ${draft.qty}pc`:draft.cName}</span>}
          <input id={step==='item'?'edit-item-search':'edit-step-input'} key={step+draft.iName} autoComplete="off"
            value={step==='item'?input:step==='qty'?draft.qty:String(draft.rate||'')}
            onChange={e=>{const v=e.target.value;if(step==='item'){setInput(v);setSi(0);}else if(step==='qty')setDraft(d=>({...d,qty:v}));else setDraft(d=>({...d,rate:v}));}}
            onKeyDown={onKey} placeholder={SL[step]}
            style={{flex:1,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${SC[step]}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit'}}/>
          {step!=='item'&&<><Btn onClick={commit} size="sm" variant="success">Add ↵</Btn><Btn onClick={()=>{setStep('item');setInput('');}} size="sm" variant="ghost">✕</Btn></>}
        </div>
        {step==='item'&&isugg.length>0&&<div style={{position:'absolute',top:'calc(100% - 2px)',left:14,right:14,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,display:'flex',flexDirection:'column'}}>
          <div style={{overflowY:'auto',flex:1}}>
            {isugg.map((it,i)=><div key={it.id} id={'esugg-'+i} onMouseDown={()=>{setSi(i);pickItem(it);}} onMouseEnter={()=>setSi(i)}
              style={{display:'flex',alignItems:'center',padding:'8px 14px',cursor:'pointer',background:i===si?C.blueSoft:'transparent',borderBottom:i<isugg.length-1?`1px solid ${C.bdr}`:'none'}}>
              <div style={{flex:1}}><span style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.internal||it.name}</span><span style={{fontSize:11,color:C.sub,marginLeft:6}}>{it.cat}</span></div>
              <span style={{fontSize:13,fontWeight:700,color:C.blue}}>₹{selParty?getBestRate(selParty.name,it.internal||'',it.customer||'',it.sale):it.sale}/pc</span>
            </div>)}
          </div>
        </div>}
      </div>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>{['#','Item','Qty','Rate ₹','Amount',''].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>1&&i<5?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}</tr></thead>
        <tbody>
          {!lines.length&&<tr><td colSpan={6} style={{padding:'20px',textAlign:'center',color:C.muted}}>No items</td></tr>}
          {lines.map((l,i)=><tr key={l.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'7px 12px',color:C.muted,fontSize:11}}>{i+1}</td>
            <td style={{padding:'7px 12px',fontWeight:600,color:C.txt,position:'relative'}}>
              {swapIdx===i
                ?<div style={{position:'relative'}}>
                  <input autoFocus value={swapQ} autoComplete="off"
                    onChange={e=>{setSwapQ(e.target.value);setSwapSi(0);}}
                    onKeyDown={e=>{if(e.key==='ArrowDown'){e.preventDefault();setSwapSi(s=>Math.min(s+1,(swapSugg.length||1)-1));}if(e.key==='ArrowUp'){e.preventDefault();setSwapSi(s=>Math.max(s-1,0));}if(e.key==='Enter'&&swapSugg.length){e.preventDefault();swapItem(swapSugg[swapSi]||swapSugg[0]);}if(e.key==='Escape'){setSwapIdx(null);setSwapQ('');}}}
                    placeholder="Search item to switch to…"
                    style={{width:'100%',padding:'3px 6px',borderRadius:5,border:`1.5px solid ${C.blue}`,fontSize:12,fontWeight:600,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
                  {swapSugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:200,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,overflowY:'auto'}}>
                    {swapSugg.map((it,si2)=><div key={it.id} onMouseDown={()=>swapItem(it)} onMouseEnter={()=>setSwapSi(si2)}
                      style={{display:'flex',alignItems:'center',padding:'7px 12px',cursor:'pointer',fontSize:12,background:si2===swapSi?C.blueSoft:'transparent',borderBottom:si2<swapSugg.length-1?`1px solid ${C.bdr}`:'none'}}>
                      <div style={{flex:1}}><span style={{fontWeight:600,color:C.txt}}>{it.internal||it.name}</span><span style={{fontSize:10,color:C.sub,marginLeft:6}}>{it.cat}</span><span style={{fontSize:10,color:(it.stock||0)<=0?C.red:C.sub,marginLeft:6}}>· {it.stock||0} in stock</span></div>
                    </div>)}
                  </div>}
                  <button onClick={()=>{setSwapIdx(null);setSwapQ('');}} style={{position:'absolute',right:-2,top:-22,background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:11}}>cancel</button>
                </div>
                :<div style={{display:'flex',alignItems:'center',gap:6}}>
                  <span style={{flex:1}}>{l.customerName||l.itemName||''}</span>
                  <button onClick={()=>{setSwapIdx(i);setSwapQ('');setSwapSi(0);}} title="Swap this line to a different item" style={{background:'none',border:`1px solid ${C.bdr}`,borderRadius:5,cursor:'pointer',color:C.sub,fontSize:11,padding:'2px 6px',whiteSpace:'nowrap'}}>⇄ Change</button>
                </div>}
            </td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.qty} onChange={e=>editLine(i,'qty',e.target.value)} type="number" style={{width:60,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.rate} onChange={e=>editLine(i,'rate',e.target.value)} type="number" style={{width:75,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(l.qty*l.rate)}</td>
            <td style={{padding:'7px 12px',textAlign:'center'}}><button onClick={()=>setLines(p=>p.filter((_,j)=>j!==i))} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:15}}>×</button></td>
          </tr>)}
        </tbody>
        {lines.length>0&&<tfoot><tr style={{background:'#F6F8FA'}}><td colSpan={4} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>TOTAL</td><td style={{padding:'9px 12px',textAlign:'right',fontSize:16,fontWeight:800,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(total)}</td><td/></tr></tfoot>}
      </table>
    </div>
    <div style={{marginBottom:14}}>
      <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:6}}>Freight</label>
      <div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
        {[['topay','To Pay by party'],['','Not applicable'],['paid','Paid by us']].map(([val,lbl])=>(
          <button key={val} onClick={()=>setFMode(val)} style={{padding:'5px 13px',borderRadius:20,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit',border:`1.5px solid ${fMode===val?C.blue:C.bdr}`,background:fMode===val?C.blueSoft:'transparent',color:fMode===val?C.blue:C.sub}}>{lbl}</button>
        ))}
        {fMode==='paid'&&<input value={fAmt} onChange={e=>setFAmt(e.target.value)} type="number" placeholder="Rs amount" style={{width:90,padding:'5px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>}
      </div>
    </div>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <button onClick={()=>{if(!requireOwner(toast))return;if(window.confirm('Delete this sale?')){state.sales=state.sales.filter(s=>s.id!==sale.id);save.sales();(sale.items||[]).forEach(l=>adjustStock(l.itemId,l.qty));onSaved?.();onClose();toast('Deleted');}}} style={{padding:'7px 14px',borderRadius:7,border:`1px solid ${C.red}`,background:C.redSoft,color:C.red,cursor:'pointer',fontSize:12,fontWeight:600,fontFamily:'inherit'}}>🗑 Delete</button>
      <div style={{display:'flex',gap:8}}>
        <Btn onClick={onClose} variant="secondary">Cancel</Btn>
        <Btn onClick={doSave} disabled={!lines.length} icon="💾">Save Changes</Btn>
      </div>
    </div>
  </Modal>;
}

// ── EDIT SALES ORDER (pending, not yet dispatched) ──────────────────────────
// Same item-search/add/swap flow as EditSaleModal above, but on state.orders
// instead of state.sales — and deliberately WITHOUT any stock-delta
// reconciliation, because a pending order never deducted stock in the first
// place (see SaleEntry's doSave for mode='order' — stock only actually moves
// once ReviewOrderModal turns it into a real invoice). So editing here is
// just a record update. availability/linkedPoId (the backorder-linkage
// fields — see computeOrderLineStatus) are left untouched for a line whose
// item doesn't change, so an existing PO link survives a qty/rate tweak;
// only a line whose item is swapped, or a brand-new line, gets a fresh
// availability computed from current stock and starts unlinked.
function EditOrderModal({order,onClose,onSaved}){
  const[date,setDate]=useState(order.date||today());
  const[partyId,setPartyId]=useState(order.partyId||'');
  const[pq,setPq]=useState('');
  const[transport,setTransport]=useState(order.transport||'');
  const[bilty,setBilty]=useState(order.bilty||'');
  const[fMode,setFMode]=useState(order.freightMode||'');
  const[fAmt,setFAmt]=useState(String(order.freightAmt||''));
  const[credit,setCredit]=useState(order.creditDays||30);
  const[lines,setLines]=useState((order.items||[]).map((it,i)=>({id:'EO'+i,itemId:it.itemId||'',itemName:it.itemName||'',customerName:it.customerName||it.itemName||'',dispatchName:it.dispatchName,qty:it.qty||0,rate:it.rate||0,bundledJaali:it.bundledJaali,availability:it.availability,linkedPoId:it.linkedPoId,changed:false})));
  const[step,setStep]=useState('item');
  const[input,setInput]=useState('');
  const[si,setSi]=useState(0);
  const[draft,setDraft]=useState({itemId:'',iName:'',cName:'',dName:'',peti:1,qty:'',rate:''});
  const[swapIdx,setSwapIdx]=useState(null);
  const[swapQ,setSwapQ]=useState('');
  const[swapSi,setSwapSi]=useState(0);
  const{toast,TC}=useToast();
  const custs=useMemo(()=>state.parties.filter(isCustomerParty),[state.parties.length]);
  const selParty=useMemo(()=>custs.find(p=>p.id===partyId),[custs,partyId]);
  const psugg=useMemo(()=>pq.length<1?[]:custs.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,6),[custs,pq]);
  const total=useMemo(()=>lines.reduce((s,l)=>s+(Number(l.qty)||0)*(Number(l.rate)||0),0),[lines]);
  useEffect(()=>{if(step!=='item'){setTimeout(()=>{const el=document.getElementById('editord-step-input');if(el)el.focus();},30);}else{setTimeout(()=>{const el=document.getElementById('editord-item-search');if(el)el.focus();},30);}  },[step,draft.iName]);
  const searchItems=q=>{q=q.trim().toLowerCase();if(!q)return[];const words=q.split(/[\s,]+/).filter(Boolean);return state.items.filter(it=>it.active!==false).map(it=>{const cn=(it.customer||it.internal||'').toLowerCase();const hay=[cn,(it.internal||'').toLowerCase(),(it.cat||'').toLowerCase()].join(' ');let sc=0;for(const w of words){if(cn.includes(w))sc+=10;if(hay.includes(w))sc+=4;if(cn.startsWith(w))sc+=10;}if(cn.includes(q))sc+=15;return{it,sc};}).filter(x=>x.sc>0).sort((a,b)=>b.sc-a.sc).slice(0,8).map(x=>x.it);};
  const isugg=useMemo(()=>step==='item'?searchItems(input):[],[input,step]);
  const swapSugg=useMemo(()=>swapIdx===null?[]:searchItems(swapQ),[swapQ,swapIdx]);
  const pickItem=it=>{const rate=selParty?getBestRate(selParty.name,it.internal||'',it.customer||'',it.sale):it.sale;setDraft({itemId:it.id,iName:it.internal||it.name||'',cName:it.customer||it.internal||'',dName:it.dispatchName||it.internal||'',peti:it.peti,qty:'',rate});setStep('qty');setInput('');setSi(0);};
  const commit=()=>{const qty=parseQty(draft.qty,draft.peti);if(isNaN(qty)||qty<=0)return toast('Invalid qty','error');setLines(p=>[...p,{id:uid('EO'),itemId:draft.itemId,itemName:draft.iName,customerName:draft.cName,dispatchName:draft.dName,qty,rate:Number(draft.rate)||0,changed:true}]);setDraft({itemId:'',iName:'',cName:'',dName:'',peti:1,qty:'',rate:''});setStep('item');setInput('');setSi(0);};
  const swapItem=it=>{const i=swapIdx;if(i==null)return;const rate=selParty?getBestRate(selParty.name,it.internal||'',it.customer||'',it.sale):it.sale;setLines(p=>p.map((l,j)=>j!==i?l:{...l,itemId:it.id,itemName:it.internal||it.name||'',customerName:it.customer||it.internal||'',dispatchName:it.dispatchName||it.internal||'',rate,changed:true}));setSwapIdx(null);setSwapQ('');setSwapSi(0);};
  const onKey=e=>{if(step==='item'){if(e.key==='ArrowDown'){e.preventDefault();setSi(i=>Math.min(i+1,(isugg.length||1)-1));}if(e.key==='ArrowUp'){e.preventDefault();setSi(i=>Math.max(i-1,0));}if(e.key==='Enter'&&isugg.length){e.preventDefault();pickItem(isugg[si]||isugg[0]);}if(e.key==='Escape'){setInput('');setSi(0);}}else if(step==='qty'){if(e.key==='Enter'){e.preventDefault();if(!draft.qty)return;const q=parseQty(draft.qty,draft.peti);if(isNaN(q))return toast('Invalid qty','error');setDraft(d=>({...d,qty:String(q)}));setStep('rate');}if(e.key==='Escape'){setStep('item');setInput('');}}else if(step==='rate'){if(e.key==='Enter'){e.preventDefault();commit();}if(e.key==='Escape'){setStep('qty');}}};
  const editLine=(i,k,v)=>setLines(p=>p.map((l,j)=>j!==i?l:{...l,[k]:k==='qty'||k==='rate'?Number(v)||0:v}));
  const doSave=()=>{
    if(!lines.length)return toast('Add at least one item','error');
    if(!date)return toast('Enter the date','error');
    const finalItems=lines.map(l=>{
      if(!l.changed)return{itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,dispatchName:l.dispatchName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,bundledJaali:l.bundledJaali,availability:l.availability,linkedPoId:l.linkedPoId};
      const it=state.items.find(x=>x.id===l.itemId);
      const outOfStock=l.itemId&&(it?.stock||0)<l.qty;
      return{itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,dispatchName:l.dispatchName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,bundledJaali:l.bundledJaali,availability:outOfStock?'outOfStock':'available',linkedPoId:null};
    });
    const updated={...order,date,partyId,partyName:selParty?.name||order.partyName,transport,bilty,freightMode:fMode,freightAmt:Number(fAmt)||0,creditDays:credit,items:finalItems,total,updatedAt:new Date().toISOString()};
    state.orders=state.orders.map(o=>o.id===order.id?updated:o);save.orders();
    toast('Order updated ✓');onSaved?.();onClose();
  };
  const SC={item:C.blue,qty:C.green,rate:C.amber};const SL={item:'Type item name to add…',qty:'Qty or "1 peti"',rate:'Rate ₹/pc'};
  return <Modal title={'Edit Sales Order — '+(order.partyName||'?')} onClose={onClose} width={680}>
    <TC/>
    <Grid2>
      <Inp label="Date" value={date} onChange={setDate} type="date" required/>
      <Inp label="Credit Days" value={credit} onChange={v=>setCredit(Number(v)||30)} type="number"/>
      <div style={{gridColumn:'1/-1'}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Party</label>
        {selParty
          ?<div style={{display:'flex',alignItems:'center',gap:10,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,color:C.txt}}>{selParty.name}</span>
            <Btn onClick={()=>{setPartyId('');setPq('');}} variant="ghost" size="sm">Change</Btn>
          </div>
          :<div style={{position:'relative'}}>
            <input value={pq} autoComplete="off" onChange={e=>setPq(e.target.value)} placeholder="Type party name…"
              style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {psugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
              {psugg.map(p=><div key={p.id} onMouseDown={()=>{setPartyId(p.id);setPq('');}} style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}} onMouseEnter={e=>e.currentTarget.style.background='#F9FAFB'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                <span style={{fontWeight:600,color:C.txt}}>{p.name}</span></div>)}
            </div>}
          </div>}
      </div>
      <Inp label="Transport" value={transport} onChange={setTransport} placeholder="Garage name" autoComplete="off"/>
      <Inp label="Bilty / LR" value={bilty} onChange={setBilty} placeholder="LR number" autoComplete="off"/>
    </Grid2>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',margin:'14px 0'}}>
      <div style={{padding:'10px 14px',background:SC[step]+'18',borderBottom:`1px solid ${C.bdr}`,position:'relative'}}>
        <div style={{display:'flex',gap:8,alignItems:'center'}}>
          {step!=='item'&&<span style={{fontSize:12,fontWeight:600,color:C.txt,whiteSpace:'nowrap',maxWidth:130,overflow:'hidden',textOverflow:'ellipsis'}}>{step==='rate'?`${draft.cName} × ${draft.qty}pc`:draft.cName}</span>}
          <input id={step==='item'?'editord-item-search':'editord-step-input'} key={step+draft.iName} autoComplete="off"
            value={step==='item'?input:step==='qty'?draft.qty:String(draft.rate||'')}
            onChange={e=>{const v=e.target.value;if(step==='item'){setInput(v);setSi(0);}else if(step==='qty')setDraft(d=>({...d,qty:v}));else setDraft(d=>({...d,rate:v}));}}
            onKeyDown={onKey} placeholder={SL[step]}
            style={{flex:1,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${SC[step]}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit'}}/>
          {step!=='item'&&<><Btn onClick={commit} size="sm" variant="success">Add ↵</Btn><Btn onClick={()=>{setStep('item');setInput('');}} size="sm" variant="ghost">✕</Btn></>}
        </div>
        {step==='item'&&isugg.length>0&&<div style={{position:'absolute',top:'calc(100% - 2px)',left:14,right:14,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,display:'flex',flexDirection:'column'}}>
          <div style={{overflowY:'auto',flex:1}}>
            {isugg.map((it,i)=><div key={it.id} id={'eosugg-'+i} onMouseDown={()=>{setSi(i);pickItem(it);}} onMouseEnter={()=>setSi(i)}
              style={{display:'flex',alignItems:'center',padding:'8px 14px',cursor:'pointer',background:i===si?C.blueSoft:'transparent',borderBottom:i<isugg.length-1?`1px solid ${C.bdr}`:'none'}}>
              <div style={{flex:1}}><span style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.internal||it.name}</span><span style={{fontSize:11,color:C.sub,marginLeft:6}}>{it.cat}</span><span style={{fontSize:11,color:(it.stock||0)<=0?C.red:C.sub,marginLeft:6}}>· {it.stock||0} pcs in stock</span></div>
              <span style={{fontSize:13,fontWeight:700,color:C.blue}}>₹{selParty?getBestRate(selParty.name,it.internal||'',it.customer||'',it.sale):it.sale}/pc</span>
            </div>)}
          </div>
        </div>}
      </div>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>{['#','Item','Qty','Rate ₹','Amount',''].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>1&&i<5?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}</tr></thead>
        <tbody>
          {!lines.length&&<tr><td colSpan={6} style={{padding:'20px',textAlign:'center',color:C.muted}}>No items</td></tr>}
          {lines.map((l,i)=><tr key={l.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'7px 12px',color:C.muted,fontSize:11}}>{i+1}</td>
            <td style={{padding:'7px 12px',fontWeight:600,color:C.txt,position:'relative'}}>
              {swapIdx===i
                ?<div style={{position:'relative'}}>
                  <input autoFocus value={swapQ} autoComplete="off"
                    onChange={e=>{setSwapQ(e.target.value);setSwapSi(0);}}
                    onKeyDown={e=>{if(e.key==='ArrowDown'){e.preventDefault();setSwapSi(s=>Math.min(s+1,(swapSugg.length||1)-1));}if(e.key==='ArrowUp'){e.preventDefault();setSwapSi(s=>Math.max(s-1,0));}if(e.key==='Enter'&&swapSugg.length){e.preventDefault();swapItem(swapSugg[swapSi]||swapSugg[0]);}if(e.key==='Escape'){setSwapIdx(null);setSwapQ('');}}}
                    placeholder="Search item to switch to…"
                    style={{width:'100%',padding:'3px 6px',borderRadius:5,border:`1.5px solid ${C.blue}`,fontSize:12,fontWeight:600,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
                  {swapSugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:200,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,overflowY:'auto'}}>
                    {swapSugg.map((it,si2)=><div key={it.id} onMouseDown={()=>swapItem(it)} onMouseEnter={()=>setSwapSi(si2)}
                      style={{display:'flex',alignItems:'center',padding:'7px 12px',cursor:'pointer',fontSize:12,background:si2===swapSi?C.blueSoft:'transparent',borderBottom:si2<swapSugg.length-1?`1px solid ${C.bdr}`:'none'}}>
                      <div style={{flex:1}}><span style={{fontWeight:600,color:C.txt}}>{it.internal||it.name}</span><span style={{fontSize:10,color:C.sub,marginLeft:6}}>{it.cat}</span><span style={{fontSize:10,color:(it.stock||0)<=0?C.red:C.sub,marginLeft:6}}>· {it.stock||0} in stock</span></div>
                    </div>)}
                  </div>}
                  <button onClick={()=>{setSwapIdx(null);setSwapQ('');}} style={{position:'absolute',right:-2,top:-22,background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:11}}>cancel</button>
                </div>
                :<div style={{display:'flex',alignItems:'center',gap:6}}>
                  <span style={{flex:1}}>{l.dispatchName||l.itemName||''}</span>
                  <button onClick={()=>{setSwapIdx(i);setSwapQ('');setSwapSi(0);}} title="Swap this line to a different item" style={{background:'none',border:`1px solid ${C.bdr}`,borderRadius:5,cursor:'pointer',color:C.sub,fontSize:11,padding:'2px 6px',whiteSpace:'nowrap'}}>⇄ Change</button>
                </div>}
            </td>
            <td style={{padding:'7px 12px',textAlign:'right'}}>
              <input value={l.qty} onChange={e=>setLines(p=>p.map((x,j)=>j!==i?x:{...x,qty:Number(e.target.value)||0,changed:true}))} type="number" style={{width:60,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>
              {(()=>{const it=state.items.find(x=>x.id===l.itemId);if(!it)return null;const stk=it.stock||0;return <div style={{fontSize:10,marginTop:2,color:stk<l.qty?C.red:C.sub}}>{stk} in stock</div>;})()}
            </td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.rate} onChange={e=>editLine(i,'rate',e.target.value)} type="number" style={{width:75,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(l.qty*l.rate)}</td>
            <td style={{padding:'7px 12px',textAlign:'center'}}><button onClick={()=>setLines(p=>p.filter((_,j)=>j!==i))} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:15}}>×</button></td>
          </tr>)}
        </tbody>
        {lines.length>0&&<tfoot><tr style={{background:'#F6F8FA'}}><td colSpan={4} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>TOTAL</td><td style={{padding:'9px 12px',textAlign:'right',fontSize:16,fontWeight:800,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(total)}</td><td/></tr></tfoot>}
      </table>
    </div>
    <div style={{marginBottom:14}}>
      <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:6}}>Freight</label>
      <div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
        {[['topay','To Pay by party'],['','Not applicable'],['paid','Paid by us']].map(([val,lbl])=>(
          <button key={val} onClick={()=>setFMode(val)} style={{padding:'5px 13px',borderRadius:20,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit',border:`1.5px solid ${fMode===val?C.blue:C.bdr}`,background:fMode===val?C.blueSoft:'transparent',color:fMode===val?C.blue:C.sub}}>{lbl}</button>
        ))}
        {fMode==='paid'&&<input value={fAmt} onChange={e=>setFAmt(e.target.value)} type="number" placeholder="Rs amount" style={{width:90,padding:'5px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>}
      </div>
    </div>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <button onClick={()=>{if(!requireOwner(toast))return;if(window.confirm('Cancel this Sales Order?')){state.orders=state.orders.filter(o=>o.id!==order.id);save.orders();onSaved?.();onClose();toast('Order cancelled');}}} style={{padding:'7px 14px',borderRadius:7,border:`1px solid ${C.red}`,background:C.redSoft,color:C.red,cursor:'pointer',fontSize:12,fontWeight:600,fontFamily:'inherit'}}>🗑 Cancel Order</button>
      <div style={{display:'flex',gap:8}}>
        <Btn onClick={onClose} variant="secondary">Cancel</Btn>
        <Btn onClick={doSave} disabled={!lines.length} icon="💾">Save Changes</Btn>
      </div>
    </div>
  </Modal>;
}

// ── SALES RETURN MODAL ────────────────────────────────────────────────────────

function SalesReturnModal({sale,initialParty,initialDate,onClose,onSaved}){
  // A historical (pre-app) invoice line has no itemId at all — only a name —
  // so it's resolved against today's Item Master by name here; an ERP sale
  // line already carries a real itemId and is used as-is. Either way, the
  // resolved item's category picks the sensible default return destination
  // (damage-tracked categories default to 'damaged', matching the old
  // always-damaged behavior; everything else defaults to 'stock'), which the
  // per-line selector below then lets the user override.
  const normItem=(it,i)=>{
    const isArr=Array.isArray(it);
    const name=isArr?(it[0]||''):(it.customerName||it.itemName||'');
    const qty=Number(isArr?it[1]:it.qty)||0;
    const rate=Number(isArr?it[2]:it.rate)||0;
    const itemId=(isArr?'':(it.itemId||''))||findItemByName(name)?.id||'';
    const cat=state.items.find(x=>x.id===itemId)?.cat;
    return{id:'RL'+i,itemId,itemName:name,customerName:name,qty,rate,returnQty:qty,returning:false,destination:DAMAGE_TRACKED_CATS.has(cat)?'damaged':'stock',damageNote:''};
  };
  const initLines=(sale?.items||[]).map(normItem);
  const[returnLines,setReturnLines]=useState(initLines);
  // Defaults to the date of the payment/accounts-entry this return is being
  // recorded alongside (passed in as initialDate from AccountsModule), not
  // today() — a return entered for a past collection should land on that
  // collection's date unless the user deliberately changes it. Still fully
  // editable via the field below.
  const[date,setDate]=useState(initialDate||today());
  const[reason,setReason]=useState('');
  const[party,setParty]=useState(state.parties.find(p=>p.id===sale?.partyId)||initialParty||null);
  const[pq,setPq]=useState('');
  const[selInv,setSelInv]=useState(null);
  const{toast,TC}=useToast();
  const custs=useMemo(()=>state.parties.filter(isCustomerParty),[state.parties.length]);
  const psugg=useMemo(()=>pq.length<1?[]:custs.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,6),[custs,pq]);
  // Merges the static pre-ERP history with sales created in-app this session
  // (state.sales) — mirroring getPartyBills()'s merge in store.js. Without
  // this, any invoice created via the in-app "New Sale" flow (e.g. one dated
  // after the static seed data ends) is structurally invisible here even
  // though it's a perfectly valid, outstanding invoice to return against.
  const partyHistory=useMemo(()=>{
    if(!party)return[];
    const names=[party.name,...(party.mergedNames||[])];
    const histBills=names.flatMap(n=>{
      const h=PARTY_HISTORY[n]||{};
      return(h.s||[]).map((s,i)=>({idx:n+'_H'+i,date:s[0],total:s[1],items:s[2]||[]}));
    });
    const newBills=state.sales.filter(s=>s.partyId===party.id&&s.type!=='return').map((s,i)=>({
      idx:'N'+i,date:s.date,total:s.total,
      items:(s.items||[]).map(x=>[x.customerName||x.itemName,x.qty,x.rate]),
    }));
    return[...histBills,...newBills].sort((a,b)=>b.date.localeCompare(a.date));
  },[party,state.sales.length]);
  const loadInvoice=inv=>{setSelInv(inv);setReturnLines(inv.items.map((x,i)=>normItem(x,i)));};
  const selected=returnLines.filter(l=>l.returning&&Number(l.returnQty)>0);
  const returnAmt=selected.reduce((s,l)=>s+(Number(l.returnQty)||0)*(Number(l.rate)||0),0);
  const doSave=()=>{
    if(!party)return toast('Select a party','error');
    if(!selected.length)return toast('Select at least one item','error');
    if(!date)return toast('Enter the date','error');
    const ret={id:uid('RET'),type:'return',date,partyId:party.id,partyName:party.name,refSaleId:sale?.id||null,
      reason:[reason,...selected.filter(l=>l.destination==='damaged'&&l.damageNote.trim()).map(l=>(l.customerName||l.itemName)+': '+l.damageNote.trim())].filter(Boolean).join(' · '),
      items:selected.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName||l.itemName,qty:-(Number(l.returnQty)||0),rate:Number(l.rate)||0,amount:-(Number(l.returnQty)||0)*(Number(l.rate)||0),destination:l.destination,damageNote:l.destination==='damaged'?l.damageNote.trim():undefined})),
      total:-returnAmt,createdAt:new Date().toISOString()};
    state.sales=[ret,...state.sales];save.sales();
    selected.forEach(l=>applyReturnStock(l.itemId,Number(l.returnQty)||0,l.destination));
    toast('Return recorded — '+fmt(returnAmt)+' credited');
    onSaved?.();onClose();
  };
  return <Modal title="Record Sales Return" onClose={onClose} width={560}>
    <TC/>
    {sale&&<div style={{background:C.blueSoft,borderRadius:8,padding:'10px 14px',marginBottom:16,border:`1px solid ${C.blue}20`,fontSize:12}}>
      <span style={{color:C.sub}}>Returning against: </span><span style={{fontWeight:700,color:C.txt}}>{sale.partyName}</span><span style={{color:C.sub,marginLeft:8}}>{fmtD(sale.date)} · {fmt(sale.total)}</span>
    </div>}
    <Grid2>
      <Inp label="Return Date" value={date} onChange={setDate} type="date" required/>
      <div>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Party</label>
        {party
          ?<div style={{display:'flex',alignItems:'center',gap:8,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,color:C.txt,fontSize:13}}>{party.name}</span>
            <Btn onClick={()=>{setParty(null);setPq('');setReturnLines([]);}} variant="ghost" size="sm">Change</Btn>
          </div>
          :<div style={{position:'relative'}}>
            <input value={pq} autoComplete="off" onChange={e=>setPq(e.target.value)} placeholder="Type party…"
              style={{width:'100%',padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {psugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
              {psugg.map(p=><div key={p.id} onMouseDown={()=>{setParty(p);setPq('');}} style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}} onMouseEnter={e=>e.currentTarget.style.background='#F9FAFB'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}><span style={{fontWeight:600,color:C.txt}}>{p.name}</span></div>)}
            </div>}
          </div>}
      </div>
      <div style={{gridColumn:'1/-1'}}><Inp label="Reason (optional)" value={reason} onChange={setReason} placeholder="e.g. Damaged, Wrong item"/></div>
    </Grid2>
    {party&&partyHistory.length>0&&!sale&&<div style={{marginBottom:14}}>
      <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Select Invoice to Return Against</div>
      <div style={{maxHeight:160,overflowY:'auto',borderRadius:8,border:`1px solid ${C.bdr}`}}>
        {partyHistory.map((inv,i)=><div key={i} onClick={()=>loadInvoice(inv)}
          style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'9px 14px',cursor:'pointer',borderBottom:i<partyHistory.length-1?`1px solid ${C.bdr}`:'none',background:selInv?.idx===inv.idx?C.blueSoft:'transparent'}}
          onMouseEnter={e=>e.currentTarget.style.background=C.blueSoft} onMouseLeave={e=>e.currentTarget.style.background=selInv?.idx===inv.idx?C.blueSoft:'transparent'}>
          <div><span style={{fontWeight:600,color:C.txt,fontSize:13}}>{fmtD(inv.date)}</span><span style={{fontSize:11,color:C.sub,marginLeft:10}}>{inv.items.slice(0,2).map(x=>Array.isArray(x)?x[0]:x).join(', ')}{inv.items.length>2?` +${inv.items.length-2} more`:''}</span></div>
          <span style={{fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(inv.total)}</span>
        </div>)}
      </div>
      {selInv&&<div style={{fontSize:11,color:C.green,marginTop:6,fontWeight:600}}>✓ Items loaded from {fmtD(selInv.date)} — adjust quantities below</div>}
    </div>}
    <div style={{margin:'14px 0 4px',fontSize:12,fontWeight:700,color:C.txt}}>Items to Return</div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:16}}>
      {!returnLines.length&&<div style={{padding:20,textAlign:'center',color:C.muted,fontSize:13}}>{party?'Select an invoice above to load items':'Select a party first'}</div>}
      {returnLines.map((l,i)=>{
        const showDest=l.returning&&!!l.itemId;
        return <div key={l.id} style={{padding:'10px 14px',borderBottom:i<returnLines.length-1?`1px solid ${C.bdr}`:'none',opacity:l.returning?1:.6}}>
        <div style={{display:'flex',alignItems:'center',gap:10}}>
        <input type="checkbox" checked={l.returning} onChange={e=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,returning:e.target.checked}))} style={{cursor:'pointer',width:15,height:15,flexShrink:0}}/>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontWeight:600,color:C.txt,fontSize:13,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{l.customerName||l.itemName}</div>
          <div style={{fontSize:11,color:C.sub}}>Original: {l.qty} pcs @ {fmt(l.rate)}</div>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:6,flexShrink:0}}>
          <span style={{fontSize:11,color:C.sub}}>Qty:</span>
          <input value={l.returnQty} onChange={e=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,returnQty:Number(e.target.value)||0}))} type="number" disabled={!l.returning} min={0} max={l.qty}
            style={{width:55,padding:'4px 6px',borderRadius:6,border:`1.5px solid ${l.returning?C.bdr:'transparent'}`,fontSize:12,textAlign:'center',outline:'none',fontFamily:'inherit'}}/>
          <span style={{fontSize:11,color:C.sub}}>@₹</span>
          <input value={l.rate} onChange={e=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,rate:Number(e.target.value)||0}))} type="number" disabled={!l.returning} min={0}
            title="Return rate per piece — editable if it differs from the original sale rate"
            style={{width:65,padding:'4px 6px',borderRadius:6,border:`1.5px solid ${l.returning?C.bdr:'transparent'}`,fontSize:12,textAlign:'center',outline:'none',fontFamily:'inherit'}}/>
          <span style={{fontSize:13,fontWeight:700,color:C.red,minWidth:70,textAlign:'right',fontVariantNumeric:'tabular-nums'}}>{l.returning&&Number(l.returnQty)>0?fmt(Number(l.returnQty)*Number(l.rate)):''}</span>
        </div>
        </div>
        {showDest&&<div style={{marginTop:8,paddingLeft:25}}>
          <div style={{display:'flex',alignItems:'center',gap:6}}>
            <span style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.3}}>Received as:</span>
            {[['stock','Good — Stock'],['damaged','Damaged'],['repaired','Repaired']].map(([d,label])=>
              <button key={d} onClick={()=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,destination:d}))}
                style={{padding:'3px 10px',borderRadius:20,border:`1.5px solid ${l.destination===d?C.blue:C.bdr}`,background:l.destination===d?C.blueSoft:'transparent',color:l.destination===d?C.blue:C.sub,fontSize:11,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>{label}</button>)}
          </div>
          {l.destination==='damaged'&&<input value={l.damageNote} onChange={e=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,damageNote:e.target.value}))}
            placeholder="What's damaged? e.g. Glass cracked, screen not working"
            style={{width:'100%',marginTop:6,padding:'5px 9px',borderRadius:6,border:`1.5px solid ${C.red}40`,fontSize:12,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
            onFocus={e=>e.target.style.borderColor=C.red} onBlur={e=>e.target.style.borderColor=C.red+'40'}/>}
        </div>}
      </div>;})}
    </div>
    {returnAmt>0&&<div style={{background:C.redSoft,borderRadius:8,border:`1px solid ${C.red}30`,padding:'12px 16px',marginBottom:16,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <div><div style={{fontSize:12,color:C.sub}}>Return Amount</div><div style={{fontSize:22,fontWeight:800,color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(returnAmt)}</div></div>
      <div style={{fontSize:12,color:C.sub,textAlign:'right'}}><div>{selected.length} items · {selected.reduce((s,l)=>s+Number(l.returnQty),0)} pcs</div><div style={{marginTop:2}}>Will reduce OD by {fmt(returnAmt)}</div></div>
    </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doSave} disabled={!selected.length||returnAmt===0||!party} variant="danger">Record Return · −{fmt(returnAmt)}</Btn>
    </div>
  </Modal>;
}

// Edits an already-recorded return — unlike EditSaleModal (built for ordinary
// sales, which only ever touch plain stock), this needs to reverse whichever
// bucket each line originally landed in (stock/damaged/repaired) before
// re-applying the edited quantity/destination, and lets the damage remark be
// added or changed after the fact. A line with no itemId (an unresolvable
// historical row) can't be inventory-adjusted at all, so its destination
// controls are hidden, same as in SalesReturnModal.
function EditReturnModal({sale,onClose,onSaved}){
  const[date,setDate]=useState(sale.date||today());
  const[reason,setReason]=useState(sale.reason||'');
  const[lines,setLines]=useState((sale.items||[]).map((it,i)=>({
    id:'ERL'+i,
    itemId:it.itemId||'',
    itemName:it.itemName||it.customerName||'',
    customerName:it.customerName||it.itemName||'',
    qty:Math.abs(it.qty||0),
    rate:it.rate||0,
    destination:it.destination||'stock',
    damageNote:it.damageNote||'',
  })));
  const{toast,TC}=useToast();
  const total=useMemo(()=>lines.reduce((s,l)=>s+(Number(l.qty)||0)*(Number(l.rate)||0),0),[lines]);

  const doSave=()=>{
    if(!lines.length)return toast('At least one item required','error');
    // Undo the OLD inventory effect of every original line, then apply the
    // edited lines fresh — handles a qty change, a destination change, or
    // both, without needing to diff the two states line by line.
    (sale.items||[]).forEach(old=>{
      if(!old.itemId)return;
      applyReturnStock(old.itemId,-Math.abs(old.qty||0),old.destination||'stock');
    });
    lines.forEach(l=>{
      const q=Number(l.qty)||0;
      if(l.itemId&&q>0)applyReturnStock(l.itemId,q,l.destination);
    });
    const updated={...sale,date,reason,
      items:lines.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName||l.itemName,qty:-(Number(l.qty)||0),rate:Number(l.rate)||0,amount:-(Number(l.qty)||0)*(Number(l.rate)||0),destination:l.destination,damageNote:l.destination==='damaged'?l.damageNote.trim():undefined})),
      total:-total,updatedAt:new Date().toISOString()};
    state.sales=state.sales.map(s=>s.id===sale.id?updated:s);save.sales();
    toast('Return updated ✓');onSaved?.();onClose();
  };

  const doDelete=()=>{
    if(!requireOwner(toast))return;
    if(!window.confirm('Delete this return? Inventory changes it made will be reversed.'))return;
    (sale.items||[]).forEach(old=>{
      if(!old.itemId)return;
      applyReturnStock(old.itemId,-Math.abs(old.qty||0),old.destination||'stock');
    });
    state.sales=state.sales.filter(s=>s.id!==sale.id);save.sales();
    toast('Return deleted');onSaved?.();onClose();
  };

  return <Modal title={'Edit Return — '+(sale.partyName||'?')} onClose={onClose} width={560}>
    <TC/>
    <Grid2>
      <Inp label="Return Date" value={date} onChange={setDate} type="date" required/>
      <Inp label="Reason (optional)" value={reason} onChange={setReason} placeholder="e.g. Damaged, Wrong item"/>
    </Grid2>
    <div style={{margin:'14px 0 4px',fontSize:12,fontWeight:700,color:C.txt}}>Items</div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:16}}>
      {!lines.length&&<div style={{padding:20,textAlign:'center',color:C.muted,fontSize:13}}>No items</div>}
      {lines.map((l,i)=>{
        const showDest=!!l.itemId;
        return <div key={l.id} style={{padding:'10px 14px',borderBottom:i<lines.length-1?`1px solid ${C.bdr}`:'none'}}>
          <div style={{display:'flex',alignItems:'center',gap:10}}>
            <div style={{flex:1,minWidth:0}}>
              <div style={{fontWeight:600,color:C.txt,fontSize:13,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{l.customerName||l.itemName}</div>
              {!l.itemId&&<div style={{fontSize:10,color:C.muted}}>Item not linked — can't adjust inventory for this line</div>}
            </div>
            <div style={{display:'flex',alignItems:'center',gap:6,flexShrink:0}}>
              <span style={{fontSize:11,color:C.sub}}>Qty:</span>
              <input value={l.qty} onChange={e=>setLines(p=>p.map((x,j)=>j!==i?x:{...x,qty:Number(e.target.value)||0}))} type="number" min={0}
                style={{width:60,padding:'4px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,textAlign:'center',outline:'none',fontFamily:'inherit'}}/>
              <span style={{fontSize:11,color:C.sub}}>@</span>
              <input value={l.rate} onChange={e=>setLines(p=>p.map((x,j)=>j!==i?x:{...x,rate:Number(e.target.value)||0}))} type="number" min={0}
                style={{width:70,padding:'4px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,textAlign:'center',outline:'none',fontFamily:'inherit'}}/>
              <span style={{fontSize:13,fontWeight:700,color:C.red,minWidth:70,textAlign:'right',fontVariantNumeric:'tabular-nums'}}>{fmt(l.qty*l.rate)}</span>
            </div>
          </div>
          {showDest&&<div style={{marginTop:8,paddingLeft:0}}>
            <div style={{display:'flex',alignItems:'center',gap:6}}>
              <span style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.3}}>Received as:</span>
              {[['stock','Good — Stock'],['damaged','Damaged'],['repaired','Repaired']].map(([d,label])=>
                <button key={d} onClick={()=>setLines(p=>p.map((x,j)=>j!==i?x:{...x,destination:d}))}
                  style={{padding:'3px 10px',borderRadius:20,border:`1.5px solid ${l.destination===d?C.blue:C.bdr}`,background:l.destination===d?C.blueSoft:'transparent',color:l.destination===d?C.blue:C.sub,fontSize:11,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>{label}</button>)}
            </div>
            {l.destination==='damaged'&&<input value={l.damageNote} onChange={e=>setLines(p=>p.map((x,j)=>j!==i?x:{...x,damageNote:e.target.value}))}
              placeholder="What's damaged? e.g. Glass cracked, screen not working"
              style={{width:'100%',marginTop:6,padding:'5px 9px',borderRadius:6,border:`1.5px solid ${C.red}40`,fontSize:12,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.red} onBlur={e=>e.target.style.borderColor=C.red+'40'}/>}
          </div>}
        </div>;
      })}
    </div>
    <div style={{background:C.redSoft,borderRadius:8,border:`1px solid ${C.red}30`,padding:'12px 16px',marginBottom:16,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <span style={{fontSize:12,color:C.sub}}>Return Amount</span>
      <span style={{fontSize:20,fontWeight:800,color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(total)}</span>
    </div>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <button onClick={doDelete} style={{padding:'7px 14px',borderRadius:7,border:`1px solid ${C.red}`,background:C.redSoft,color:C.red,cursor:'pointer',fontSize:12,fontWeight:600,fontFamily:'inherit'}}>🗑 Delete</button>
      <div style={{display:'flex',gap:8}}>
        <Btn onClick={onClose} variant="secondary">Cancel</Btn>
        <Btn onClick={doSave} disabled={!lines.length}>Save Changes</Btn>
      </div>
    </div>
  </Modal>;
}


function PartyProfile({party,onClose}){
  const mobile=useIsMobile();
  const hist=PARTY_HISTORY[party.name]||{};
  const sales=hist.s||[];
  const pmts=hist.p||[];
  const st=gPS(party.name);
  const newSales=state.sales.filter(s=>s.partyId===party.id).reduce((s,t)=>s+t.total,0);
  const totalSold=(st?.ts||0)+newSales;
  const currentOD=getCustomerBal(party.id);
  const odRatio=totalSold>0?currentOD/totalSold:0;
  const grade=currentOD<=0?'A':odRatio<0.15?'A':odRatio<0.3?'B':odRatio<0.6?'C':'D';
  const gradeColor={A:C.green,B:C.blue,C:C.amber,D:C.red};
  const gradeLabel={A:'Excellent payer',B:'Good — minor delays',C:'Average — needs follow-up',D:'At Risk — high overdue'};
  const firstDate=sales.length?sales[sales.length-1][0]:null;
  const monthsActive=firstDate?Math.round((new Date('2026-07-11')-new Date(firstDate+'T00:00:00'))/(30*86400000)):0;
  const avgDaysBetweenPayments=pmts.length>1?pmts.slice(0,-1).reduce((s,p,i)=>s+Math.abs((new Date(p[0])-new Date(pmts[i+1][0]))/86400000),0)/Math.max(1,pmts.length-1):0;
  const[tab,setTab]=useState('overview');
  const[aiText,setAiText]=useState('');
  const[aiLoading,setAiLoading]=useState(false);
  const generateAI=async()=>{
    setAiLoading(true);setAiText('');
    const prompt=`You are a business analyst for Upkaran, a kitchenware distributorship in Raipur, CG.\n\nAnalyze this customer and write a concise business intelligence summary (4-5 sentences):\n\nCustomer: ${party.name}\nCity: ${party.city||'—'} | Route: ${party.route||'—'}\nActive since: ${firstDate||'Unknown'} (${monthsActive} months)\nTotal Business: Rs${totalSold.toLocaleString('en-IN')}\nAvg Monthly: Rs${(st?.am||0).toLocaleString('en-IN')}\nCurrent OD: Rs${currentOD.toLocaleString('en-IN')}\nGrade: ${grade} — ${gradeLabel[grade]}\nRecent sales: ${sales.slice(0,3).map(s=>s[0]+' Rs'+s[1].toLocaleString('en-IN')).join(' | ')}\nRecent payments: ${pmts.slice(0,3).map(p=>p[0]+' Rs'+p[1].toLocaleString('en-IN')+' ('+p[2]+')').join(' | ')}\n\nWrite a practical 4-5 sentence summary: business value, payment behaviour, relationship health, and one actionable recommendation. Be specific with numbers. English.`;
    try{
      const res=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'claude-sonnet-4-6',max_tokens:400,messages:[{role:'user',content:prompt}]})});
      const data=await res.json();
      setAiText(data.content?.[0]?.text||'Unable to generate summary.');
    }catch(e){setAiText('Error: '+e.message);}
    setAiLoading(false);
  };
  const TABS=[['overview','Overview'],['sales','Sales History'],['payments','Payments'],['ai','AI Summary']];
  return <Modal title="" onClose={onClose} width={640}>
    <div style={{background:'linear-gradient(135deg,#0A0E1A,#1a2035)',borderRadius:10,padding:'20px 22px',marginBottom:20}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start'}}>
        <div>
          <div style={{fontSize:18,fontWeight:800,color:'#fff',marginBottom:3}}>{party.name}</div>
          <div style={{fontSize:12,color:'rgba(255,255,255,.5)'}}>{party.city} · {party.route} · {party.credit}d credit</div>
          {party.phone&&<div style={{fontSize:12,color:'rgba(255,255,255,.5)',marginTop:2}}>📞 {party.phone}</div>}
        </div>
        <div style={{textAlign:'right'}}>
          <div style={{fontSize:28,fontWeight:900,color:gradeColor[grade],lineHeight:1}}>{grade}</div>
          <div style={{fontSize:10,color:'rgba(255,255,255,.4)',marginTop:2}}>{gradeLabel[grade]}</div>
        </div>
      </div>
      <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(4,1fr)',gap:10,marginTop:16}}>
        {[['Total',fmtL(totalSold),C.blue],['Avg/Mo',st?.am?fmtL(st.am):'—',C.purple],['OD',currentOD<0?'−'+fmtL(-currentOD):fmtL(currentOD),currentOD>0?C.red:C.green],['Active',monthsActive+'mo',C.amber]].map(([l,v,col],i)=>(
          <div key={i} style={{background:'rgba(255,255,255,.07)',borderRadius:8,padding:'9px 12px'}}>
            <div style={{fontSize:9,color:'rgba(255,255,255,.4)',textTransform:'uppercase',letterSpacing:.6,marginBottom:3}}>{l}</div>
            <div style={{fontSize:16,fontWeight:800,color:col,fontVariantNumeric:'tabular-nums'}}>{v}</div>
          </div>))}
      </div>
    </div>
    <div style={{display:'flex',borderBottom:`1px solid ${C.bdr}`,marginBottom:18,gap:mobile?0:2,overflowX:mobile?'auto':'visible'}}>
      {TABS.map(([id,label])=><button key={id} onClick={()=>setTab(id)} style={{padding:mobile?'8px 10px':'8px 16px',border:'none',background:'transparent',cursor:'pointer',fontFamily:'inherit',fontSize:mobile?12:13,whiteSpace:'nowrap',fontWeight:tab===id?700:400,color:tab===id?C.blue:C.sub,borderBottom:tab===id?`2px solid ${C.blue}`:'2px solid transparent',marginBottom:-1}}>{label}</button>)}
    </div>
    {tab==='overview'&&<div>
      <div style={{display:'grid',gridTemplateColumns:mobile?'1fr':'1fr 1fr',gap:14,marginBottom:18}}>
        <div style={{background:'#F9FAFB',borderRadius:8,padding:14,border:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:10}}>Business Relationship</div>
          {[['Customer since',firstDate?fmtD(firstDate):'—'],['Active for',monthsActive>0?monthsActive+' months':'—'],['Total invoices',sales.length+' recorded'],['Total payments',pmts.length+' recorded'],['Avg payment gap',avgDaysBetweenPayments>0?Math.round(avgDaysBetweenPayments)+'d':'—']].map(([l,v])=>(
            <div key={l} style={{display:'flex',justifyContent:'space-between',padding:'5px 0',borderBottom:`1px solid ${C.bdr}`,fontSize:12}}>
              <span style={{color:C.sub}}>{l}</span><span style={{fontWeight:600,color:C.txt}}>{v}</span>
            </div>))}
        </div>
        <div style={{background:'#F9FAFB',borderRadius:8,padding:14,border:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:10}}>Items Bought</div>
          {[...new Set(sales.flatMap(s=>(s[2]||[]).map(x=>Array.isArray(x)?x[0]:x)))].slice(0,8).map(item=>(
            <div key={item} style={{padding:'4px 0',fontSize:12,color:C.txt,borderBottom:`1px solid ${C.bdr}`}}>{item}</div>))}
        </div>
      </div>
      {(()=>{
        const bills=getPartyBills(party);
        if(!bills.length) return null;
        return <div>
          <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Outstanding Invoices
            <span style={{fontSize:11,fontWeight:400,color:C.sub,marginLeft:8}}>FIFO — oldest bills settled first</span>
          </div>
          {bills.map(b=>{
            const paid=b.paid;
            return <div key={b.key} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 12px',borderRadius:7,marginBottom:6,
              border:`1.5px solid ${paid?C.green:b.overdue>0?C.red+'40':C.bdr}`,background:paid?C.greenSoft:b.overdue>0?C.redSoft:'#F9FAFB'}}>
              <div><span style={{fontWeight:600,color:C.txt,fontSize:13}}>{fmtD(b.date)}</span>
                <span style={{fontSize:11,fontWeight:700,marginLeft:10,padding:'2px 8px',borderRadius:20,background:paid?C.green:b.overdue>0?C.red:C.green,color:'#fff'}}>
                  {paid?'Paid ✓':b.overdue>0?b.overdue+'d overdue':'In credit'}
                </span>
                {b.isNew&&<span style={{fontSize:10,fontWeight:700,marginLeft:6,color:C.blue}}>NEW</span>}
                <div style={{fontSize:11,color:C.sub,marginTop:2}}>{b.items||'—'}</div>
              </div>
              <div style={{textAlign:'right'}}>
                {!paid&&b.remaining!==b.orig&&<div style={{fontSize:10,color:C.sub,textDecoration:'line-through'}}>{fmt(b.orig)}</div>}
                <div style={{fontWeight:800,color:paid?C.green:C.red}}>{paid?'₹0':fmt(b.remaining)}</div>
                <div style={{fontSize:11,color:C.muted}}>billed {fmt(b.total)}</div>
              </div>
            </div>;
          })}
        </div>;
      })()}
    </div>}
    {tab==='sales'&&<div style={{maxHeight:380,overflowY:'auto'}}>
      <CardTable mobile={mobile} emptyLabel="No sales history"
        rows={[...state.sales.filter(s=>s.partyId===party.id).map(s=>({d:s.date,t:s.total,items:s.items?.map(x=>([x.customerName||x.itemName,x.qty,x.rate]))||[],isNew:true})),...sales.map(s=>({d:s[0],t:s[1],items:s[2]||[],isNew:false}))].sort((a,b)=>b.d.localeCompare(a.d))}
        keyFn={(s,i)=>i} rowStyle={s=>s.isNew?{background:C.blueSoft}:null}
        footer={<div style={{display:'flex',justifyContent:'space-between',padding:'9px 12px',background:'#F6F8FA',fontWeight:700,color:C.txt}}>
          <span>Total</span><span style={{fontWeight:800,color:C.blue}}>{fmt(totalSold)}</span>
        </div>}
        columns={[
          {key:'date',label:'Date',render:s=><span style={{whiteSpace:'nowrap'}}>{fmtD(s.d)}{s.isNew&&<span style={{fontSize:10,color:C.blue,fontWeight:700,marginLeft:6}}>NEW</span>}</span>},
          {key:'items',label:'Items',render:s=><span style={{fontSize:12,color:C.sub}}>{s.items.length?s.items.slice(0,3).map((x,j)=><span key={j} style={{display:'block'}}>{Array.isArray(x)?x[0]+' ×'+x[1]+' @₹'+x[2]:(x.customerName||x.itemName)}</span>):'—'}</span>},
          {key:'amt',label:'Amount',align:'right',render:s=><span style={{fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(s.t)}</span>},
        ]}/>
    </div>}
    {tab==='payments'&&<div style={{maxHeight:380,overflowY:'auto'}}>
      <CardTable mobile={mobile} emptyLabel="No payment history"
        rows={[...state.payments.filter(p=>p.partyId===party.id).map(p=>({d:p.date,a:p.amount,m:'ERP',isNew:true})),...pmts.map(p=>({d:p[0],a:p[1],m:p[2],isNew:false}))].sort((a,b)=>b.d.localeCompare(a.d))}
        keyFn={(p,i)=>i} rowStyle={p=>p.isNew?{background:C.greenSoft}:null}
        footer={<div style={{display:'flex',justifyContent:'space-between',padding:'9px 12px',background:'#F6F8FA',fontWeight:700,color:C.txt}}>
          <span>Total Received</span><span style={{fontWeight:800,color:C.green}}>{fmt(pmts.reduce((s,p)=>s+p[1],0)+state.payments.filter(p=>p.partyId===party.id).reduce((s,p)=>s+p.amount,0))}</span>
        </div>}
        columns={[
          {key:'date',label:'Date',render:p=><span style={{whiteSpace:'nowrap'}}>{fmtD(p.d)}{p.isNew&&<span style={{fontSize:10,color:C.green,fontWeight:700,marginLeft:6}}>NEW</span>}</span>},
          {key:'mode',label:'Mode',render:p=><Badge v={p.m} color={p.m==='Cash'?'amber':p.m==='Bank'?'blue':'green'}/>},
          {key:'amt',label:'Amount',align:'right',render:p=><span style={{fontWeight:700,color:C.green,fontVariantNumeric:'tabular-nums'}}>{fmt(p.a)}</span>},
        ]}/>
    </div>}
    {tab==='ai'&&<div>
      {!aiText&&!aiLoading&&<div style={{textAlign:'center',padding:'30px 20px'}}>
        <div style={{fontSize:32,marginBottom:12}}>🤖</div>
        <div style={{fontSize:14,fontWeight:600,color:C.txt,marginBottom:6}}>AI Business Intelligence</div>
        <div style={{fontSize:13,color:C.sub,marginBottom:20}}>Smart analysis of payment behavior, business relationship, and actionable recommendations.</div>
        <Btn onClick={generateAI} size="lg">Generate AI Summary</Btn>
      </div>}
      {aiLoading&&<div style={{textAlign:'center',padding:'40px'}}>
        <div style={{width:32,height:32,borderRadius:'50%',border:`3px solid ${C.bdr}`,borderTopColor:C.blue,animation:'spin 0.8s linear infinite',margin:'0 auto 12px'}}/>
        <div style={{fontSize:13,color:C.sub}}>Analysing customer data…</div>
        <style>{"@keyframes spin{to{transform:rotate(360deg)}}"}</style>
      </div>}
      {aiText&&<div>
        <div style={{background:'linear-gradient(135deg,#EFF6FF,#F5F3FF)',borderRadius:10,padding:18,border:`1px solid ${C.blue}20`,marginBottom:14,fontSize:13,lineHeight:1.8,color:C.txt}}>{aiText}</div>
        <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
          <Btn onClick={()=>{setAiText('');setAiLoading(false);}} variant="secondary" size="sm">Regenerate</Btn>
          <button onClick={()=>navigator.clipboard?.writeText(aiText)} style={{padding:'6px 12px',borderRadius:6,border:`1px solid ${C.bdr}`,background:C.surf,fontSize:12,cursor:'pointer',fontFamily:'inherit',color:C.sub}}>📋 Copy</button>
        </div>
      </div>}
    </div>}
  </Modal>;
}

// A 'both' party (buys from AND sells to us) gets ONE merged, netted ledger —
// not the Customer/Supplier toggle this used to show, which flipped between
// two completely separate balances. This component builds a single
// chronological timeline from both sides and a single running balance using
// the SAME sign convention as getPartyNetBal (store.js): positive = party
// owes us net; negative = we owe the party net.
//
// Pre-ERP historical sales/purchases/payments (PARTY_HISTORY/SUPPLIER_HISTORY,
// keyed by party name — same source the single-type PartyLedger pulls from)
// are folded into this same timeline and walk. Earlier this intentionally
// started the walk at 0 with in-app records ONLY and left party.ob out
// entirely — reasoned at the time as "safe" because getCustomerBal and
// getSupplierBal both add the same party.ob independently, cancelling it out
// of getPartyNetBal by construction. That reasoning only covers the `ob`
// SCALAR; it never accounted for pre-ERP historical TRANSACTION ROWS, which
// this view dropped completely — a real party with years of pre-ERP sales
// history showed an empty/near-empty ledger and a balance with most of its
// own transaction record missing. Fixed (per explicit user direction) by
// pulling in the actual historical rows from both sides and walking them
// into the same balance — this sidesteps the `ob`-scalar double-count
// bug entirely (customer-side and supplier-side history come from two
// separate, independently-sourced arrays, not one shared number), so the
// result is a real combined balance built from every known transaction.
//
// request #146: getPartyNetBal (store.js) has since been fixed to run this
// exact same historical+in-app walk for 'both'-type parties, so `currentNet`
// below and getPartyNetBal(party.id) now always agree — the Party Masters
// list "Net ₹" column and Dashboard Receivables/Payables tiles used to show
// a different (in-app-only) number than this ledger modal for the same
// party; they no longer do.
function MergedPartyLedger({party,onClose}){
  const mobile=useIsMobile();
  const PAGE=20;
  const[actPage,setActPage]=useState(0);
  const[viewSale,setViewSale]=useState(null);
  const[viewPurchase,setViewPurchase]=useState(null);
  const{toast,TC}=useToast();

  const custSales=useMemo(()=>state.sales.filter(s=>s.partyId===party.id).map(s=>({
    date:s.date, side:'customer', type:s.type==='return'?'return':'sale', amount:s.total,
    desc:(s.items||[]).slice(0,3).map(x=>(x.customerName||x.itemName)+' ×'+x.qty).join(', ')||(s.type==='return'?'Sales Return':'Sale'),
    createdAt:s.createdAt||'', saleId:s.id, hist:false,
  })),[party.id,state.sales.length]);
  const custPmts=useMemo(()=>state.payments.filter(p=>p.partyId===party.id).map(p=>({
    date:p.date, side:'customer', type:'payment', amount:p.amount,
    desc:p.notes||('Received — '+(ACC_MAP[p.account]?.short||p.account||'—')), createdAt:'', hist:false,
  })),[party.id,state.payments.length]);
  const suppPurch=useMemo(()=>state.purchases.filter(s=>s.partyId===party.id).map(s=>({
    date:s.date, side:'supplier', type:s.total<0?'return':'purchase', amount:s.total+(s.extraChargesTotal||0),
    desc:(s.items||[]).slice(0,3).map(x=>(x.supplierName||x.customerName||x.itemName)+' ×'+x.qty).join(', ')||(s.total<0?'Purchase Return':'Purchase'),
    createdAt:s.createdAt||'', purchaseId:s.id, hist:false,
  })),[party.id,state.purchases.length]);
  const suppPmts=useMemo(()=>state.supplierPayments.filter(p=>p.partyId===party.id).map(p=>({
    date:p.date, side:'supplier', type:'payment', amount:p.amount,
    desc:p.notes||('Paid — '+(ACC_MAP[p.account]?.short||p.account||'—')), createdAt:'', hist:false,
  })),[party.id,state.supplierPayments.length]);

  // Pre-ERP historical rows — same sources/shape as PartyLedger's
  // histSalesRaw/histPmtsRaw below, just tagged with `side` here since both
  // customer and supplier history can coexist for one 'both' party.
  const histCustRaw=PARTY_HISTORY[party.name]?.s||[];
  const histCustPmtsRaw=PARTY_HISTORY[party.name]?.p||[];
  const histSuppRaw=SUPPLIER_HISTORY[party.name]?.s||[];
  const histSuppPmtsRaw=SUPPLIER_HISTORY[party.name]?.p||[];
  const histCustSales=useMemo(()=>histCustRaw.flatMap(s=>splitPosNegItems(s[1],s[2]).map(seg=>({
    date:s[0], side:'customer', type:seg.isReturn?'return':'sale', amount:seg.total,
    desc:seg.items.slice(0,3).map(x=>Array.isArray(x)?x[0]+' ×'+x[1]:x).join(', ')||(seg.isReturn?'Sales Return':'Sale'),
    createdAt:'', hist:true,
  }))),[party.name]);
  const histCustPmts=useMemo(()=>histCustPmtsRaw.map(p=>({
    date:p[0], side:'customer', type:'payment', amount:p[1],
    desc:'Received — '+(p[2]||'Cash/Bank'), createdAt:'', hist:true,
  })),[party.name]);
  const histSuppPurch=useMemo(()=>histSuppRaw.map(s=>({
    date:s[0], side:'supplier', type:'purchase', amount:s[1],
    desc:(s[2]||[]).slice(0,3).map(x=>Array.isArray(x)?x[0]+' ×'+x[1]:x).join(', ')||'Purchase',
    createdAt:'', hist:true,
  })),[party.name]);
  const histSuppPmts=useMemo(()=>histSuppPmtsRaw.map(p=>({
    date:p[0], side:'supplier', type:'payment', amount:p[1],
    desc:'Paid — '+(p[2]||'Cash/Bank'), createdAt:'', hist:true,
  })),[party.name]);

  // Merge, sort chronologically, and walk ONE running balance. Customer-side
  // entries keep their natural sign (sale:+, return:-(already negative),
  // payment received:-); supplier-side entries are negated so they land on
  // the same net scale (a purchase/payable-up event reduces net toward us; a
  // payment we make to them increases net toward us) — see getPartyNetBal.
  const rows=useMemo(()=>{
    const tagged=[...custSales,...custPmts,...suppPurch,...suppPmts,
      ...histCustSales,...histCustPmts,...histSuppPurch,...histSuppPmts]
      .sort((a,b)=>a.date.localeCompare(b.date)||(a.createdAt||'').localeCompare(b.createdAt||''));
    let bal=0;
    const withBal=tagged.map(e=>{
      const rawDelta=e.type==='payment'?-e.amount:e.amount;
      const delta=e.side==='supplier'?-rawDelta:rawDelta;
      bal+=delta;
      return {...e,delta,balance:bal};
    });
    return withBal.slice().reverse();
  },[custSales,custPmts,suppPurch,suppPmts,histCustSales,histCustPmts,histSuppPurch,histSuppPmts]);

  const currentNet=rows.length?rows[0].balance:0; // now always agrees with getPartyNetBal(party.id) — see comment above
  const totalSold=[...custSales,...histCustSales].filter(e=>e.type==='sale').reduce((s,e)=>s+e.amount,0);
  const totalReturned=Math.abs([...custSales,...histCustSales].filter(e=>e.type==='return').reduce((s,e)=>s+e.amount,0))
    +Math.abs([...suppPurch,...histSuppPurch].filter(e=>e.type==='return').reduce((s,e)=>s+e.amount,0));
  const totalReceived=[...custPmts,...histCustPmts].reduce((s,e)=>s+e.amount,0);
  const totalPurchased=[...suppPurch,...histSuppPurch].filter(e=>e.type==='purchase').reduce((s,e)=>s+e.amount,0);
  const totalPaid=[...suppPmts,...histSuppPmts].reduce((s,e)=>s+e.amount,0);

  const typeMeta={
    sale:{label:'Sale',color:C.blue,badge:'blue'},
    purchase:{label:'Purchase',color:C.purple,badge:'purple'},
    return:{label:'Return',color:C.amber,badge:'amber'},
    payment:{label:'Payment',color:C.green,badge:'green'},
  };

  const sendPaymentReminder=()=>{
    if(currentNet<=0)return toast('No net amount owed to us','error');
    const msg=applyTemplate('payment',{amount:fmt(currentNet),partyName:party.name,invoiceDetails:''});
    const ph=party.phone;
    window.open(ph?('https://wa.me/91'+ph+'?text='+encodeURIComponent(msg)):('https://wa.me/?text='+encodeURIComponent(msg)),'_blank');
  };

  const exportLedgerExcel=()=>{
    if(!rows.length)return toast('No transactions recorded yet','error');
    const chrono=rows.slice().reverse();
    // Every number below is pushed as a plain computed value first (so the
    // sheet is never blank/broken), then selectively upgraded to a real
    // Excel formula in the pass below — aoa_to_sheet does NOT treat a
    // string like '=A1+B1' as a formula, it writes it as literal text, so
    // the only way to get a real formula cell is to set {f:...} on the
    // cell object after the sheet exists.
    const aoa=[
      ['Upkaran ERP — Combined Party Ledger'],
      [party.name],
      [],
      ['🔍 RECONCILIATION — type the seller\'s figure into "Seller\'s Figure" below; Seller\'s Balance/Difference/Match recalculate automatically. Leave a row blank to assume it matches ours.','','','','','','','','',''],
      ['Date','Type','Particulars','Amount','Net Balance','',"Seller's Figure","Seller's Balance",'Difference','Match?'],
      ['','','Opening Balance','',0,'','','','',''],
    ];
    const ledgerRows=[{row:aoa.length-1,kind:'opening'}];
    for(const e of chrono){
      aoa.push([fmtD(e.date),typeMeta[e.type].label,e.desc,e.delta,e.balance,'','','','','']);
      ledgerRows.push({row:aoa.length-1,kind:'txn'});
    }
    aoa.push([]);
    aoa.push(['','','Closing Net Balance','',currentNet,'','','','','']);
    ledgerRows.push({row:aoa.length-1,kind:'closing'});

    const ws=XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols']=[{wch:12},{wch:10},{wch:38},{wch:12},{wch:12},{wch:3},{wch:14},{wch:14},{wch:12},{wch:14}];
    ws['!merges']=[
      {s:{r:0,c:0},e:{r:0,c:9}},{s:{r:1,c:0},e:{r:1,c:9}},
      {s:{r:3,c:0},e:{r:3,c:9}},
    ];

    const colLetter=['A','B','C','D','E','F','G','H','I','J'];
    const R=n=>n+1;
    const cellRef=(c,r)=>colLetter[c]+R(r);
    const setF=(c,r,formula,value)=>{ ws[cellRef(c,r)]={t:typeof value==='number'?'n':'s',f:formula,v:value}; };

    // Running Net Balance (E): Opening Balance is the known starting fact
    // (an input, not derived from this sheet); every later row = previous
    // row's balance + this row's signed Amount; Closing Net Balance mirrors
    // the last one.
    for(let i=1;i<ledgerRows.length;i++){
      const prev=ledgerRows[i-1],cur=ledgerRows[i];
      if(cur.kind==='closing') setF(4,cur.row,cellRef(4,prev.row),ws[cellRef(4,cur.row)].v);
      else setF(4,cur.row,`${cellRef(4,prev.row)}+${cellRef(3,cur.row)}`,ws[cellRef(4,cur.row)].v);
    }

    // ── Reconciliation (parallel section, columns G:J) ────────────────────
    // Column G ("Seller's Figure") is the only cell meant to be typed into.
    // Leaving it blank on a row is read as "assume it matches ours", so a
    // half-filled sheet never shows false mismatches — only the rows where
    // the seller's own ledger actually differs need to be touched.
    let sellerBal=0;
    ledgerRows.forEach((lr,i)=>{
      const r=lr.row;
      if(lr.kind==='opening'){ setF(7,r,`IF(${cellRef(6,r)}="",${cellRef(4,r)},${cellRef(6,r)})`,sellerBal); return; }
      const prev=ledgerRows[i-1];
      if(lr.kind==='closing'){
        setF(7,r,cellRef(7,prev.row),sellerBal);
        const diff=Math.round((ws[cellRef(4,r)].v-sellerBal)*100)/100;
        setF(8,r,`${cellRef(4,r)}-${cellRef(7,r)}`,diff);
        setF(9,r,`IF(ROUND(${cellRef(8,r)},2)=0,"✓ Reconciled","✗ Discrepancy")`,diff===0?'✓ Reconciled':'✗ Discrepancy');
        return;
      }
      sellerBal+=ws[cellRef(3,r)].v;
      setF(7,r,`${cellRef(7,prev.row)}+IF(${cellRef(6,r)}="",${cellRef(3,r)},${cellRef(6,r)})`,sellerBal);
      setF(8,r,`IF(${cellRef(6,r)}="","",${cellRef(3,r)}-${cellRef(6,r)})`,'');
      setF(9,r,`IF(${cellRef(6,r)}="","",IF(ROUND(${cellRef(8,r)},2)=0,"✓ Match","✗ Mismatch"))`,'');
    });

    const wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,ws,'Ledger');
    XLSX.writeFile(wb,party.name.replace(/[^a-z0-9]+/gi,'-')+'-combined-ledger-'+today()+'.xlsx');
    toast('Ledger exported ✓');
  };

  const exportLedgerPDF=()=>{
    if(!rows.length)return toast('No transactions recorded yet','error');
    const chrono=rows.slice().reverse();
    const rs=n=>'Rs '+Number(n||0).toLocaleString('en-IN');
    const body=chrono.map(e=>[fmtD(e.date),typeMeta[e.type].label,e.desc,rs(e.delta),rs(e.balance)]);
    body.push(['','','Closing Net Balance','',rs(currentNet)]);
    const doc=new jsPDF({orientation:'landscape',unit:'pt',format:'a4'});
    doc.setFontSize(16);doc.setFont(undefined,'bold');
    doc.text('Upkaran ERP - Combined Party Ledger',40,40);
    doc.setFontSize(11);doc.setFont(undefined,'normal');
    doc.text(party.name,40,58);
    autoTable(doc,{
      startY:76,
      head:[['Date','Type','Particulars','Amount','Net Balance']],
      body,
      styles:{fontSize:8,cellPadding:4},
      headStyles:{fillColor:[124,58,237],textColor:255,fontStyle:'bold'},
      columnStyles:{3:{halign:'right'},4:{halign:'right'}},
      margin:{left:40,right:40},
    });
    doc.save(party.name.replace(/[^a-z0-9]+/gi,'-')+'-combined-ledger-'+today()+'.pdf');
    toast('Ledger exported ✓');
  };

  const pageRows=rows.slice(actPage*PAGE,(actPage+1)*PAGE);
  const totalPages=Math.ceil(rows.length/PAGE);

  return <Modal title={party.name+' — Combined Ledger'} onClose={onClose} width={680}>
    <TC/>
    {viewSale&&<SaleBillModal sale={viewSale} onClose={()=>setViewSale(null)}/>}
    {viewPurchase&&<PurchaseViewModal purchase={viewPurchase} onClose={()=>setViewPurchase(null)}/>}
    <div style={{marginBottom:12,padding:'6px 10px',borderRadius:6,background:C.purpleSoft,fontSize:11,color:C.purple,fontWeight:600}}>
      🟣 BOTH — this party buys from and sells to us; this is the single combined balance across both sides.
    </div>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:16,flexWrap:'wrap',gap:12}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>{currentNet===0?'Settled':currentNet>0?'Net Owed To Us':'Net We Owe'}</div>
        <div style={{fontSize:28,fontWeight:800,color:currentNet>0?C.red:currentNet<0?C.green:C.muted,fontVariantNumeric:'tabular-nums'}}>{currentNet<0?'−':''}{fmt(Math.abs(currentNet))}</div>
        {currentNet>0&&<button onClick={sendPaymentReminder} style={{marginTop:6,display:'flex',alignItems:'center',gap:6,padding:'5px 12px',borderRadius:7,border:'none',background:'#25D366',color:'#fff',cursor:'pointer',fontSize:11,fontWeight:700,fontFamily:'inherit'}}>📲 Send Payment Reminder</button>}
      </div>
      <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:8,textAlign:'right'}}>
        <div><div style={{fontSize:10,color:C.sub}}>Total Sold</div><div style={{fontWeight:700,color:C.txt}}>{fmt(totalSold)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total Received</div><div style={{fontWeight:700,color:C.green}}>{fmt(totalReceived)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total Purchased</div><div style={{fontWeight:700,color:C.txt}}>{fmt(totalPurchased)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total Paid</div><div style={{fontWeight:700,color:C.green}}>{fmt(totalPaid)}</div></div>
        {totalReturned>0&&<div style={{gridColumn:'1/-1'}}><div style={{fontSize:10,color:C.sub}}>Total Returned</div><div style={{fontWeight:700,color:C.amber}}>{fmt(totalReturned)}</div></div>}
      </div>
    </div>

    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginBottom:16}}>
      <Btn onClick={exportLedgerExcel} variant="secondary" size="sm" icon="⬇">Excel</Btn>
      <Btn onClick={exportLedgerPDF} variant="secondary" size="sm" icon="⬇">PDF</Btn>
    </div>

    <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Combined Activity {rows.length>0&&`(${rows.length})`}</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',marginBottom:8,background:mobile?'transparent':undefined,padding:mobile?8:0}}>
      <CardTable mobile={mobile} rows={pageRows} keyFn={(r,i)=>i} emptyLabel="No sales or purchases recorded yet"
        onRowClick={r=>{
          if(r.type!=='return'&&r.side==='customer'&&r.saleId){const found=state.sales.find(x=>x.id===r.saleId);if(found)setViewSale(found);}
          else if(r.type!=='return'&&r.side==='supplier'&&r.purchaseId){const found=state.purchases.find(x=>x.id===r.purchaseId);if(found)setViewPurchase(found);}
        }}
        columns={[
          {key:'date',label:'Date',render:r=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(r.date)}</span>},
          {key:'type',label:'Type',render:r=><Badge v={typeMeta[r.type].label+(r.type==='payment'?(r.side==='customer'?' in':' out'):'')} color={typeMeta[r.type].badge}/>},
          {key:'desc',label:'Description',render:r=>{
            const clickable=r.type!=='return'&&((r.side==='customer'&&r.saleId)||(r.side==='supplier'&&r.purchaseId));
            return <span style={{fontSize:12,color:clickable?C.blue:C.sub,textDecoration:clickable?'underline':'none',textDecorationStyle:'dotted'}}>{r.desc}</span>;
          }},
          {key:'amount',label:'Amount',align:'right',render:r=><span style={{fontWeight:700,color:r.delta>0?C.red:C.green,fontVariantNumeric:'tabular-nums'}}>{r.delta>0?'+':r.delta<0?'−':''}{fmt(Math.abs(r.delta))}</span>},
          {key:'balance',label:'Net Balance',align:'right',render:r=><span style={{fontWeight:700,color:r.balance>0?C.red:r.balance<0?C.green:C.muted,fontVariantNumeric:'tabular-nums'}}>{r.balance<0?'−':''}{fmt(Math.abs(r.balance))}</span>},
        ]}/>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginBottom:4}}>
      <Btn onClick={()=>setActPage(p=>Math.max(0,p-1))} disabled={actPage===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {actPage+1} of {totalPages}</span>
      <Btn onClick={()=>setActPage(p=>Math.min(totalPages-1,p+1))} disabled={actPage>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
  </Modal>;
}

// ═════════════════════════════════════════════════════════════════════════════
// Supplier Reconciliation — a side-by-side ledger against the seller's
// statement. Opened from a supplier's Party Ledger.
//
// One chronological ledger (bills, their lines, payments — in date order) with
// BOTH sides' running balances on every row: ours on the left, the seller's on
// the right (built from the figures typed in), and the gap between them.
//   • per bill line: compare rate & qty (pre-ERP bills included — read-only
//     history, so differences there are posted as adjustment entries)
//   • per bill: add a missed item or an extra charge right on that bill
//   • per payment: enter what the seller shows; correct/adjust/dispute
//   • a note on any bill or payment, changes or not
//   • entries that belong to no bill of ours can be added on their own date
// Everything typed autosaves as a per-supplier draft (silent save — a
// notifying save would remount this screen mid-typing). Nothing touches the
// books until the user reviews the change list and presses "Post to books".
// Sign convention: balances are what WE OWE the seller (positive = payable);
// Δ on a line = seller's figure − ours (accepting a Δ adds it to our payable).
// ═════════════════════════════════════════════════════════════════════════════
// ── Undo a posted supplier reconciliation ─────────────────────────────────────
// Works out (reconUndoPlan) and then applies (reconUndoApply) the exact reverse
// of what "Post to books" did for one reconciliation record: bill lines put
// back to their old qty/rate/amount (with stock and freight re-derived), edited
// payments and their bank/cash entries put back, and every entry the post
// created (missed items, adjustments, write-offs, extras) removed with its stock.
// The plan is computed first so the user can see — and a problem can block —
// the undo before anything changes.
function reconUndoPlan(rec){
  const r2=n=>Math.round((Number(n)||0)*100)/100;
  const same=(a,b)=>Math.abs(Number(a)-Number(b))<0.005;
  const problems=[],lineRestores=[],stock={};
  const purchaseEdits={};
  const norm=v=>String(v||'').trim().toLowerCase();
  state.purchases.forEach(p=>{
    const mine=(p.reconFixes||[]).filter(f=>f.reconId===rec.id);
    if(!mine.length)return;
    const items=(p.items||[]).map(x=>({...x})),charges=(p.extraCharges||[]).map(c=>({...c}));
    const usedI=new Set(),usedC=new Set();
    let ok=true;
    mine.forEach(f=>f.changes.forEach(c=>{
      const isCharge=c.type?c.type==='amount':(c.newQty===undefined&&c.oldQty===undefined);
      if(isCharge){
        let idx=(c.chargeIdx!=null&&charges[c.chargeIdx]&&!usedC.has(c.chargeIdx)&&same(charges[c.chargeIdx].amount,c.newAmt))?c.chargeIdx:-1;
        if(idx<0)idx=charges.findIndex((x,i)=>!usedC.has(i)&&same(x.amount,c.newAmt)&&norm(x.name||'Extra charge')===norm(c.name));
        if(idx<0)idx=charges.findIndex((x,i)=>!usedC.has(i)&&same(x.amount,c.newAmt));
        if(idx<0){ok=false;problems.push('Bill of '+p.date+': can\'t find the extra charge "'+c.name+'" at ₹'+c.newAmt+' any more (changed since?)');return;}
        usedC.add(idx);charges[idx].amount=c.oldAmt;
        lineRestores.push({date:p.date,name:c.name,was:'₹'+c.newAmt,becomes:'₹'+c.oldAmt});
      }else{
        const cat=it=>it.itemId?state.items.find(x=>x.id===it.itemId):null;
        const fits=(x,i)=>!usedI.has(i)&&same(x.qty,c.newQty)&&same(x.rate,c.newRate);
        let idx=(c.idx!=null&&items[c.idx]&&fits(items[c.idx],c.idx))?c.idx:-1;
        if(idx<0)idx=items.findIndex((x,i)=>fits(x,i)&&[x.supplierName,x.customerName,x.itemName,cat(x)?.supplier,cat(x)?.internal].some(n=>norm(n)===norm(c.name)));
        if(idx<0){const cand=items.map((x,i)=>i).filter(i=>fits(items[i],i));if(cand.length===1)idx=cand[0];}
        if(idx<0){ok=false;problems.push('Bill of '+p.date+': can\'t find "'+c.name+'" at '+c.newQty+' × ₹'+c.newRate+' any more (changed since, or more than one matching line)');return;}
        usedI.add(idx);
        const it=items[idx];
        it.qty=c.oldQty;it.rate=c.oldRate;it.amount=r2(c.oldQty*c.oldRate);
        it.freightAmount=(c.oldQty/(it.peti||1))*(Number(it.freightPerPeti)||0);
        // the post moved stock by (new − old) on a received bill — move it back
        if(p.receivedDate&&it.itemId&&!same(c.oldQty,c.newQty))stock[it.itemId]=(stock[it.itemId]||0)+(Number(c.oldQty)-Number(c.newQty));
        lineRestores.push({date:p.date,name:c.name,was:c.newQty+' × ₹'+c.newRate,becomes:c.oldQty+' × ₹'+c.oldRate});
      }
    }));
    if(!ok)return;
    const total=items.reduce((s,x)=>s+(Number(x.qty)||0)*(Number(x.rate)||0),0);
    const extraChargesTotal=charges.reduce((s,c)=>s+(Number(c.amount)||0),0);
    const freightAmount=Math.round(items.reduce((s,x)=>s+((Number(x.qty)||0)/(x.peti||1))*(Number(x.freightPerPeti)||0),0));
    const totalPetis=items.reduce((s,x)=>s+((Number(x.qty)||0)/(x.peti||1)),0);
    const left=(p.reconFixes||[]).filter(f=>f.reconId!==rec.id);
    purchaseEdits[p.id]={items,extraCharges:charges,total,extraChargesTotal,freightAmount,totalPetis,reconFixes:left.length?left:undefined,
      _freight:freightAmount!==(Number(p.freightAmount)||0)};
  });
  const payRestores=state.supplierPayments.filter(sp=>sp.reconEdited&&sp.reconEdited.reconId===rec.id)
    .map(sp=>({id:sp.id,txnId:sp.txnId,date:sp.date,was:r2(sp.amount),becomes:r2(sp.reconEdited.was)}));
  const removed=state.purchases.filter(p=>p.reconId===rec.id);
  removed.forEach(p=>{
    if(p.updatedAt)problems.push('Entry of '+p.date+' ("'+((p.items&&p.items[0]&&p.items[0].supplierName)||'entry')+'") was edited after the post — remove it by hand first');
    if(p.receivedDate)(p.items||[]).forEach(it=>{if(it.itemId)stock[it.itemId]=(stock[it.itemId]||0)-(Number(it.qty)||0);});
  });
  const stockMoves=Object.entries(stock).filter(([,d])=>d).map(([id,d])=>({id,delta:d,name:(state.items.find(x=>x.id===id)||{}).internal||id}));
  return{problems,lineRestores,payRestores,purchaseEdits,removed:removed.map(p=>({id:p.id,date:p.date,name:(p.items&&p.items[0]&&p.items[0].supplierName)||'entry',total:r2(p.total),source:p.source})),stockMoves,
    nothing:!lineRestores.length&&!payRestores.length&&!removed.length};
}
function reconUndoApply(rec,plan){
  const removeIds=new Set(plan.removed.map(x=>x.id));
  state.purchases=state.purchases.filter(p=>!removeIds.has(p.id)).map(p=>{
    const e=plan.purchaseEdits[p.id];
    if(!e)return p;
    const{_freight,...rest}=e;
    const np={...p,...rest};
    if(!rest.reconFixes)delete np.reconFixes;
    return np;
  });
  let freightChanged=false;
  Object.entries(plan.purchaseEdits).forEach(([pid,e])=>{
    if(!e._freight)return;
    state.freightCharges=state.freightCharges.map(fr=>fr.purchaseId===pid?{...fr,totalPetis:e.totalPetis,ratePerPeti:e.totalPetis>0?e.freightAmount/e.totalPetis:0,amount:e.freightAmount}:fr);
    freightChanged=true;
  });
  let txnsChanged=false;
  plan.payRestores.forEach(f=>{
    state.supplierPayments=state.supplierPayments.map(sp=>{if(sp.id!==f.id)return sp;const{reconEdited,...rest}=sp;return{...rest,amount:f.becomes};});
    if(f.txnId){state.txns=state.txns.map(t=>t.id===f.txnId?{...t,amount:(t.amount<0?-1:1)*f.becomes}:t);txnsChanged=true;}
  });
  save.purchases();
  if(freightChanged)save.freightCharges();
  if(plan.payRestores.length)save.supplierPayments();
  if(txnsChanged)save.txns();
  plan.stockMoves.forEach(m=>adjustStock(m.id,m.delta));
  // The record goes back to being an open draft — all the figures typed on both
  // sides come back so it can be redone properly — unless another draft is open.
  const otherDraft=state.supplierReconciliations.some(r=>r.partyId===rec.partyId&&r.status==='draft'&&r.id!==rec.id);
  state.supplierReconciliations=state.supplierReconciliations.map(r=>{
    if(r.id!==rec.id)return r;
    const{postedAt,summary,posted,...rest}=r;
    return otherDraft?{...rest,status:'undone',undoneAt:new Date().toISOString(),postedAt,summary,posted}:{...rest,status:'draft',undoneAt:new Date().toISOString()};
  });
  save.supplierReconciliations();
  return{otherDraft};
}

function SupplierReconcileModal({party,from,to,openingBalance,closingBalance,onClose}){
  const mobile=useIsMobile();
  const{toast,TC}=useToast();
  const r2=n=>Math.round((Number(n)||0)*100)/100;
  const num=v=>(v===''||v==null||isNaN(Number(v)))?null:Number(v);
  const sgn=n=>(n>0?'+ ':n<0?'− ':'')+fmt(Math.abs(n));
  const balTxt=n=>fmt(Math.abs(n))+(n<0?' (advance)':'');
  const inWin=d=>(!from||d>=from)&&(!to||d<=to);

  const existing=useMemo(()=>state.supplierReconciliations.find(r=>r.partyId===party.id&&r.status==='draft'),[]);
  const lastPosted=useMemo(()=>state.supplierReconciliations.filter(r=>r.partyId===party.id&&r.status==='posted').sort((a,b)=>(b.postedAt||'').localeCompare(a.postedAt||''))[0],[]);
  const[draftId]=useState(existing?.id||uid('REC'));
  // No open draft? Carry on from the last posted/finished reconciliation: the
  // seller's side (their figures, statement balances, notes, flags) comes back,
  // while my-books edits are NOT restored — those were posted into the books.
  // Added rows come back only if they weren't posted (my books amount was 0).
  const seed=useMemo(()=>(!existing&&lastPosted&&lastPosted.v===3)?lastPosted:null,[]);
  const d0=existing||(seed?{
    v:3,sellerClosing:seed.sellerClosing,sellerOpening:seed.sellerOpening,notes:seed.notes,settleBasis:seed.settleBasis,
    lines:Object.fromEntries(Object.entries(seed.lines||{}).map(([k,v])=>{const{bQty,bRate,bAmt,res,...rest}=v||{};return[k,rest];})),
    payChk:seed.payChk||{},payWas:seed.payWas||{},billOk:seed.billOk||{},noteMap:seed.noteMap||{},flags:seed.flags||{},
    missed:(seed.missed||[]).filter(m=>(m.name||m.qty||m.rate)&&(num(m.bQty)!=null?num(m.bQty):(num(m.qty)||0))===0),
    extras:(seed.extras||[]).filter(e=>(e.label||e.amount||e.bAmount)&&e.kind!=='writeoff'&&(e.kind==='opening'?(num(e.bAmount)||0):((e.sign==='minus'?-1:1)*(num(e.bAmount)!=null?num(e.bAmount):(num(e.amount)||0))))===0),
  }:{});
  const payWas=d0.payWas||{};   // payment amounts as they were before a posted correction
  // Drafts saved by the previous version stored an accept/adjust/dispute choice
  // per line. Turn those into explicit book-side figures so nothing already
  // typed is lost.
  const legacy=!!existing&&existing.v!==3;
  const[sellerClosing,setSellerClosing]=useState(d0.sellerClosing??'');
  const[sellerOpening,setSellerOpening]=useState(d0.sellerOpening??'');
  const[ls,setLs]=useState(()=>{
    const src=d0.lines||{};
    if(!legacy)return src;
    const n={};
    Object.entries(src).forEach(([k,sl])=>{
      const c={...sl};
      if(sl.res==='fix'||sl.res==='adjust'){
        if(sl.sQty!=null&&sl.sQty!=='')c.bQty=sl.sQty;
        if(sl.sRate!=null&&sl.sRate!=='')c.bRate=sl.sRate;
        if(sl.sAmt!=null&&sl.sAmt!=='')c.bAmt=sl.sAmt;
      }
      if(sl.res!=='adjust')delete c.res;
      n[k]=c;
    });
    return n;
  });
  const[billOk,setBillOk]=useState(d0.billOk||{});
  const[missed,setMissed]=useState(d0.missed||[]);
  const[extras,setExtras]=useState(d0.extras||[]);
  const[payChk,setPayChk]=useState(d0.payChk||{});
  const[payBk,setPayBk]=useState(()=>{
    if(!legacy)return d0.payBk||{};
    const n={};Object.entries(d0.payChk||{}).forEach(([k,v])=>{if(d0.payRes?.[k]==='fix'||d0.payRes?.[k]==='adjust')n[k]=v;});return n;
  });
  const[payRes,setPayRes]=useState(()=>{
    if(!legacy)return d0.payRes||{};
    const n={};Object.entries(d0.payRes||{}).forEach(([k,v])=>{if(v==='adjust')n[k]=v;});return n;
  });
  const[noteMap,setNoteMap]=useState(d0.noteMap||{});
  const[flags,setFlags]=useState(d0.flags||{});
  const[notes,setNotes]=useState(d0.notes||'');
  const[settleBasis,setSettleBasis]=useState(d0.settleBasis||'ours');
  const[filter,setFilter]=useState('all');
  const[noteOpen,setNoteOpen]=useState({});
  const[step,setStep]=useState('work');
  const[posting,setPosting]=useState(false);
  const[undoPlan,setUndoPlan]=useState(null);
  const[full,setFull]=useState(false);
  const[nameTick,setNameTick]=useState(0);      // bumps when a supplier name is saved, so line names refresh
  const[nameOpen,setNameOpen]=useState({});
  const[nameDraft,setNameDraft]=useState({});
  const[showReport,setShowReport]=useState(false);
  const postedCount=lastPosted?.posted?((lastPosted.posted.fixed||0)+(lastPosted.posted.adjusted||0)+(lastPosted.posted.paymentsFixed||0)+(lastPosted.posted.paymentsAdjusted||0)+(lastPosted.posted.missed||0)+(lastPosted.posted.extras||0)):0;

  // ── Our side of the picture ────────────────────────────────────────────────
  const bills=useMemo(()=>{
    const out=[];
    // Names as the SUPPLIER calls the items (catalogue "supplier" name), with my
    // own name kept alongside so lines are recognisable on both sides.
    const catByName=new Map();
    state.items.forEach(it=>{[it.internal,it.supplier,it.customer,it.dispatchName,it.name].filter(Boolean).forEach(n=>{const k=String(n).trim().toLowerCase();if(!catByName.has(k))catByName.set(k,it);});});
    // Pre-ERP history: visible with its real qty/rate lines. Read-only (it also
    // feeds stock/FIFO costing), so a difference on these is resolved with an
    // adjustment entry, which moves the ledger balance identically.
    (SUPPLIER_HISTORY[party.name]?.s||[]).forEach((s,bi)=>{
      if(!inWin(s[0]))return;
      const key='H'+bi,total=r2(s[1]);
      const lines=[];let sum=0;
      (s[2]||[]).forEach((x,i)=>{
        if(Array.isArray(x)&&x[1]!=null&&x[2]!=null){
          const q=Number(x[1])||0,rt=Number(x[2])||0;
          const cat=catByName.get(String(x[0]).trim().toLowerCase());
          lines.push({key:key+'#'+i,billKey:key,type:'item',idx:i,name:(cat&&cat.supplier&&cat.supplier.trim())||x[0],oname:cat?.internal||'',catId:cat?cat.id:null,hasSupp:!!(cat&&cat.supplier&&cat.supplier.trim()),qty:q,rate:rt,our:r2(q*rt),fixable:false});
          sum+=q*rt;
        }
      });
      const rem=r2(total-sum);
      if(!lines.length){
        const names=(s[2]||[]).map(x=>Array.isArray(x)?x[0]:String(x)).join(', ');
        lines.push({key:key+'#T',billKey:key,type:'amount',name:names||'Bill total',our:total,fixable:false});
      }else if(Math.abs(rem)>=0.5){
        lines.push({key:key+'#R',billKey:key,type:'amount',name:'Other / discount / rounding on this bill',our:rem,fixable:false});
      }
      out.push({key,hist:true,date:s[0],ref:'Pre-ERP bill',total,lines});
    });
    state.purchases.filter(p=>p.partyId===party.id&&inWin(p.date)).forEach(p=>{
      const lines=[];
      (p.items||[]).forEach((it,i)=>{
        const q=Number(it.qty)||0,rt=Number(it.rate)||0;
        // the supplier's name comes from the item's Naming Conventions entry; the name stored on the bill is the fallback
        const cat=(it.itemId?state.items.find(x=>x.id===it.itemId):null)||catByName.get(String(it.itemName||it.customerName||it.supplierName||'').trim().toLowerCase())||null;
        lines.push({key:p.id+'#'+i,billKey:p.id,type:'item',idx:i,name:(cat&&cat.supplier&&cat.supplier.trim())||it.supplierName||it.customerName||it.itemName||'Item',oname:cat?.internal||it.itemName||it.customerName||'',catId:cat?cat.id:null,hasSupp:!!(cat&&cat.supplier&&cat.supplier.trim()),seed:it.reconSeller||null,itemId:it.itemId,qty:q,rate:rt,our:r2(q*rt),fixable:true});
      });
      (p.extraCharges||[]).forEach((c,i)=>{
        lines.push({key:p.id+'!'+(c.id||i),billKey:p.id,type:'amount',chargeIdx:i,name:c.name||'Extra charge',our:r2(c.amount),fixable:true,isCharge:true});
      });
      out.push({key:p.id,hist:false,date:p.date,ref:p.bilty?('LR '+p.bilty):(p.source?'Reconciliation entry':p.id),purchase:p,total:r2((p.total||0)+(p.extraChargesTotal||0)),lines,received:!!p.receivedDate});
    });
    return out.sort((a,b)=>a.date.localeCompare(b.date));
  },[party.id,nameTick]);
  const allLines=useMemo(()=>bills.flatMap(b=>b.lines),[bills]);
  const billKeys=useMemo(()=>new Set(bills.map(b=>b.key)),[bills]);

  const pays=useMemo(()=>{
    const out=[];
    (SUPPLIER_HISTORY[party.name]?.p||[]).forEach((p,i)=>{if(inWin(p[0]))out.push({key:'HP'+i,hist:true,date:p[0],amount:r2(p[1]),desc:'Paid — '+(p[2]||'Cash/Bank')});});
    state.supplierPayments.filter(p=>p.partyId===party.id&&inWin(p.date)).forEach(p=>out.push({key:p.id,hist:false,txnId:p.txnId,date:p.date,amount:r2(p.amount),desc:p.notes||('Paid — '+(ACC_MAP[p.account]?.short||p.account||'—'))}));
    return out.sort((a,b)=>a.date.localeCompare(b.date));
  },[party.id]);

  // ── Per-line comparison ────────────────────────────────────────────────────
  // Two independent, both-editable sides:
  //  · MY BOOKS — starts at what I recorded. Anything typed here is only a
  //    staged correction; nothing touches the books until "Post to books".
  //  · SELLER   — what their bill/statement says. Blank = same as I recorded.
  // A mismatch is just seller − my (possibly edited) books. "Take seller's"
  // copies their figure into my side, so the mismatch disappears and only the
  // still-unresolved ones stay visible.
  const calcs=useMemo(()=>{
    const m={};
    allLines.forEach(l=>{
      const s=ls[l.key]||{};
      // l.seed = the seller's own figure for an entry created by an earlier reconciliation
      let bQty=l.qty,bRate=l.rate,bAmt=l.our,sQty=l.seed?l.seed.qty:l.qty,sRate=l.seed?l.seed.rate:l.rate,sAmt=l.our,touched=!!l.seed&&(l.seed.qty!==l.qty||l.seed.rate!==l.rate),edited=false;
      if(l.type==='item'){
        const bq=num(s.bQty),br=num(s.bRate);
        if(bq!=null)bQty=bq;
        if(br!=null)bRate=br;
        bAmt=r2(bQty*bRate);
        const q=num(s.sQty),r=num(s.sRate);
        if(q!=null){sQty=q;touched=true;}
        if(r!=null){sRate=r;touched=true;}
        sAmt=r2(sQty*sRate);
        edited=bQty!==l.qty||bRate!==l.rate;
      }else{
        const ba=num(s.bAmt);
        if(ba!=null)bAmt=r2(ba);
        const a=num(s.sAmt);
        if(a!=null){sAmt=r2(a);touched=true;}
        edited=bAmt!==l.our;
      }
      const checked=touched||edited||!!billOk[l.billKey];
      const delta=r2(sAmt-bAmt);          // seller − my (edited) books
      const change=r2(bAmt-l.our);        // my edit vs what I had recorded
      m[l.key]={bQty,bRate,bAmt,sQty,sRate,sAmt,checked,edited,delta,change,status:!checked?'unchecked':delta===0?'match':'mismatch',res:s.res==='adjust'?'adjust':'fix',note:s.note||'',
        ref:s.was!=null?Number(s.was):l.our,wasCorrected:s.was!=null,
        orig:checked?r2(sAmt-(s.was!=null?Number(s.was):l.our)):0,flag:!!flags[l.key]};   // orig = seller − what I originally recorded (kept even after I correct my books)
    });
    return m;
  },[allLines,ls,billOk,flags]);

  const mism=allLines.filter(l=>calcs[l.key].status==='mismatch');
  const editedLines=allLines.filter(l=>calcs[l.key].edited);
  const nChecked=allLines.filter(l=>calcs[l.key].checked).length;
  const remLines=r2(allLines.reduce((s,l)=>s+calcs[l.key].delta,0));
  const bookLines=r2(allLines.reduce((s,l)=>s+calcs[l.key].change,0));
  const sellLines=r2(allLines.reduce((s,l)=>s+(calcs[l.key].sAmt-l.our),0));

  // Payments. delta = my amount − seller's (a lower amount on their side leaves
  // THEIR balance higher). balDelta = effect of my edit on what I owe.
  const payCalcs=useMemo(()=>{
    const m={};
    pays.forEach(p=>{
      const sa=num(payChk[p.key]),ba=num(payBk[p.key]);
      const sAmt=sa!=null?r2(sa):p.amount,bAmt=ba!=null?r2(ba):p.amount;
      const edited=bAmt!==p.amount,checked=sa!=null||edited;
      const delta=r2(bAmt-sAmt);
      m[p.key]={sAmt,bAmt,edited,checked,delta,balDelta:r2(p.amount-bAmt),res:payRes[p.key]==='adjust'?'adjust':'fix',mismatch:checked&&delta!==0,
        ref:payWas[p.key]!=null?Number(payWas[p.key]):p.amount,wasCorrected:payWas[p.key]!=null,
        orig:sa!=null?r2((payWas[p.key]!=null?Number(payWas[p.key]):p.amount)-sAmt):0,flag:!!flags['p'+p.key]};
    });
    return m;
  },[pays,payChk,payBk,payRes,flags]);
  const payMism=pays.filter(p=>payCalcs[p.key].mismatch);
  const editedPays=pays.filter(p=>payCalcs[p.key].edited);
  const remPay=r2(pays.reduce((s,p)=>s+payCalcs[p.key].delta,0));
  const bookPay=r2(pays.reduce((s,p)=>s+payCalcs[p.key].balDelta,0));
  const sellPay=r2(pays.reduce((s,p)=>s+(p.amount-payCalcs[p.key].sAmt),0));
  // Items to talk through with the seller: anything where their figure differed
  // from what I had recorded — even once I've corrected my books to match — plus
  // anything I flagged. (Corrected ones stay listed; they just aren't "unresolved".)
  const discussLine=l=>{const c=calcs[l.key];return c.orig!==0||c.flag||c.status==='mismatch';};
  const discussPay=p=>{const c=payCalcs[p.key];return c.orig!==0||c.flag||c.mismatch;};
  const discussLines=allLines.filter(discussLine);
  const discussPays=pays.filter(discussPay);
  const correctedCount=allLines.filter(l=>calcs[l.key].orig!==0&&calcs[l.key].status!=='mismatch').length+pays.filter(p=>payCalcs[p.key].orig!==0&&!payCalcs[p.key].mismatch).length;

  // Missed items / charges / credits / payments added here. Each has the
  // SELLER's figure (typed) and MY BOOKS figure, which follows the seller's
  // unless I type something different — a different figure is a mismatch.
  const missedRows=missed.filter(m=>m.name||m.qty||m.rate);
  const missedAmt=m=>r2((num(m.qty)||0)*(num(m.rate)||0));
  const bkQty=m=>num(m.bQty)!=null?num(m.bQty):(num(m.qty)||0);
  const bkRate=m=>num(m.bRate)!=null?num(m.bRate):(num(m.rate)||0);
  const missedBk=m=>r2(bkQty(m)*bkRate(m));
  const missedGap=m=>r2(missedAmt(m)-missedBk(m));
  const sc=num(sellerClosing);
  const so=num(sellerOpening);
  const extraRows=extras.filter(e=>e.label||e.amount||e.bAmount);
  // Entry kinds added here:
  //  charge / payment — seller's figure typed; mine follows it unless overridden
  //  writeoff         — a figure on MY books only (the seller has nothing)
  //  opening          — the seller's stated balance on a date; its signed effect
  //                     (stated − their running balance there) is worked out in
  //                     the walk below and kept in openDelta / openInfo.
  const openDelta={},openInfo={};
  const extraSigned=e=>e.kind==='opening'?(openDelta[e.id]||0):r2((e.sign==='minus'?-1:1)*(num(e.amount)||0));
  const extraBk=e=>{
    const bv=num(e.bAmount);
    if(e.kind==='opening')return r2(bv!=null?bv:0);          // signed, defaults to "not adjusted"
    return r2((e.sign==='minus'?-1:1)*(bv!=null?bv:(num(e.amount)||0)));
  };
  const extraGap=e=>e.kind==='writeoff'?0:r2(extraSigned(e)-extraBk(e));

  // Running balances, row by row: mine as recorded, mine after my staged edits,
  // and the seller's.
  const walk=(()=>{
    const B={};
    let rec=openingBalance,our=openingBalance,sel=so!=null?so:openingBalance;
    const snap=k=>{B[k]={rec:r2(rec),our:r2(our),sel:r2(sel)};};
    const items=[];
    bills.forEach(b=>items.push({t:'bill',date:b.date,ord:0,b}));
    pays.forEach(p=>items.push({t:'pay',date:p.date,ord:1,p}));
    missed.filter(m=>!m.billKey||!billKeys.has(m.billKey)).forEach(m=>items.push({t:'freeM',date:m.date||'',ord:2,m}));
    extras.filter(e=>!e.billKey||!billKeys.has(e.billKey)).forEach(e=>items.push({t:'freeX',date:e.date||'',ord:e.kind==='opening'?-1:e.kind==='writeoff'?3:2,e}));
    items.forEach((it,i)=>{it.i=i;});
    items.sort((a,b)=>a.date.localeCompare(b.date)||a.ord-b.ord||a.i-b.i);
    items.forEach(it=>{
      if(it.t==='bill'){
        const b=it.b;
        b.lines.forEach(l=>{rec+=l.our;our+=calcs[l.key].bAmt;sel+=calcs[l.key].sAmt;snap(l.key);});
        missed.filter(m=>m.billKey===b.key).forEach(m=>{our+=missedBk(m);sel+=missedAmt(m);snap('m'+m.id);});
        extras.filter(e=>e.billKey===b.key).forEach(e=>{our+=extraBk(e);sel+=extraSigned(e);snap('x'+e.id);});
        snap('T'+b.key);
      }else if(it.t==='pay'){
        rec-=it.p.amount;our-=payCalcs[it.p.key].bAmt;sel-=payCalcs[it.p.key].sAmt;snap('p'+it.p.key);
      }else if(it.t==='freeM'){our+=missedBk(it.m);sel+=missedAmt(it.m);snap('m'+it.m.id);}
      else{
        const e=it.e;
        if(e.kind==='opening'){
          const X=num(e.amount);
          openInfo[e.id]={mine:r2(our),sel:r2(sel)};
          const d=X==null?0:r2(X-sel);
          openDelta[e.id]=d;sel+=d;
        }else sel+=extraSigned(e);
        our+=extraBk(e);snap('x'+e.id);
      }
    });
    return{B,items,recEnd:r2(rec),ourEnd:r2(our),selEnd:r2(sel)};
  })();
  const walkGap=r2(closingBalance-walk.recEnd);

  const missedSell=r2(missedRows.reduce((s,m)=>s+missedAmt(m),0));
  const missedBkTot=r2(missedRows.reduce((s,m)=>s+missedBk(m),0));
  const extrasSell=r2(extraRows.reduce((s,e)=>s+extraSigned(e),0));
  const extrasBkTot=r2(extraRows.reduce((s,e)=>s+extraBk(e),0));
  const woTot=r2(extraRows.filter(e=>e.kind==='writeoff').reduce((s,e)=>s+extraBk(e),0));   // write-offs on my side
  const remAdded=r2(missedSell-missedBkTot+extrasSell-(extrasBkTot-woTot));
  const addedMismCount=missedRows.filter(m=>missedGap(m)!==0).length+extraRows.filter(e=>extraGap(e)!==0).length;
  const mismTotal=mism.length+payMism.length+addedMismCount;
  const addedAll=missedRows.length+extraRows.filter(e=>e.kind!=='writeoff').length;

  // ── The reconciliation waterfall ───────────────────────────────────────────
  const openDiff=so==null?0:r2(so-openingBalance);
  // What my books become once every staged change is posted:
  const bookChange=r2(bookLines+bookPay+missedBkTot+extrasBkTot);
  const ourAdjusted=r2(closingBalance+bookChange);
  // What the seller's books add up to, given every figure typed in here:
  const sellerCalc=r2(closingBalance+openDiff+sellLines+sellPay+missedSell+extrasSell);
  // Still different after my staged changes (= the unresolved mismatches).
  const remaining=r2(sellerCalc-ourAdjusted);
  const diff=sc==null?null:r2(sc-ourAdjusted);
  // Seller's own statement balance vs what their figures here add up to — if
  // non-zero there's still a bill/payment/charge not captured above.
  const unexplained=sc==null?null:r2(sc-sellerCalc);
  const settleAmt=settleBasis==='seller'&&sc!=null?sc:ourAdjusted;

  // ── Where the difference comes from ────────────────────────────────────────
  // For each source: what the seller's figures differ from my ORIGINAL record by,
  // how much of that I've corrected on my books, and what is still different.
  // + = I owe more. Item lines split exactly into a rate part and a qty part.
  const brkRows=(()=>{
    let rateF=0,rateC=0,qtyF=0,qtyC=0,amtF=0,amtC=0;
    allLines.forEach(l=>{
      const c=calcs[l.key];
      if(l.type==='item'){
        rateF+=(c.sRate-l.rate)*c.sQty;qtyF+=(c.sQty-l.qty)*l.rate;
        rateC+=(c.bRate-l.rate)*c.bQty;qtyC+=(c.bQty-l.qty)*l.rate;
      }else{amtF+=c.sAmt-l.our;amtC+=c.bAmt-l.our;}
    });
    const openRows=extraRows.filter(e=>e.kind==='opening');
    const opS=r2(openRows.reduce((t,e)=>t+extraSigned(e),0)),opB=r2(openRows.reduce((t,e)=>t+extraBk(e),0));
    return[
      ['Rate differences on items',rateF,rateC],
      ['Quantity differences on items',qtyF,qtyC],
      ['Extra charges, discounts & bill totals',amtF,amtC],
      ['Items missing from my books',missedSell,missedBkTot],
      ['Charges / credits / payments added',extrasSell-opS,extrasBkTot-opB-woTot],
      ['Payments that differ',sellPay,bookPay],
      ['Opening balance',openDiff+opS,opB],
      ['Write-offs on my side',0,woTot],
    ].map(([label,f,c])=>({label,found:r2(f),corrected:r2(c),open:r2(r2(f)-r2(c))})).filter(x=>x.found!==0||x.corrected!==0);
  })();
  const brkTot={found:r2(brkRows.reduce((t,x)=>t+x.found,0)),corrected:r2(brkRows.reduce((t,x)=>t+x.corrected,0)),open:r2(brkRows.reduce((t,x)=>t+x.open,0))};
  const shownDiff=diff!=null?diff:remaining;   // vs their statement when entered, else vs the figures typed here

  // ── Autosave (debounced, silent) ───────────────────────────────────────────
  const payload=useMemo(()=>({id:draftId,partyId:party.id,partyName:party.name,status:'draft',from:from||'',to:to||'',v:3,sellerClosing,sellerOpening,lines:ls,billOk,missed,extras,payChk,payBk,payRes,payWas,noteMap,flags,notes,settleBasis}),[draftId,party.id,party.name,from,to,sellerClosing,sellerOpening,ls,billOk,missed,extras,payChk,payBk,payRes,noteMap,flags,notes,settleBasis]);
  const lastSaved=useRef(JSON.stringify(payload));
  const latestPayload=useRef(payload);latestPayload.current=payload;
  // finished = this reconciliation was posted/saved as final; from then on the
  // autosave (incl. the flush-on-close below) must never write the draft
  // version back over the finished record.
  const finished=useRef(false);
  const persist=pl=>{
    const json=JSON.stringify(pl);
    if(finished.current||json===lastSaved.current)return;
    lastSaved.current=json;
    const prev=state.supplierReconciliations.find(r=>r.id===draftId);
    const rec={...(prev||{createdAt:new Date().toISOString()}),...pl,updatedAt:new Date().toISOString()};
    state.supplierReconciliations=prev?state.supplierReconciliations.map(r=>r.id===draftId?rec:r):[rec,...state.supplierReconciliations];
    save.supplierReconciliationsSilent();
  };
  useEffect(()=>{const t=setTimeout(()=>persist(payload),700);return()=>clearTimeout(t);},[payload]);
  // Flush a pending edit if the screen is closed within the debounce window.
  useEffect(()=>()=>persist(latestPayload.current),[]);

  // ── Updaters ───────────────────────────────────────────────────────────────
  const setL=(key,patch)=>setLs(p=>({...p,[key]:{...(p[key]||{}),...patch}}));
  const setNote=(key,v)=>setNoteMap(p=>({...p,[key]:v}));
  // "Take seller's" = copy their figure into my side (staged only). Where it
  // equals what I had recorded the override is simply cleared.
  const takeLinePatch=l=>{
    const c=calcs[l.key];
    return l.type==='item'?{bQty:c.sQty!==l.qty?String(c.sQty):'',bRate:c.sRate!==l.rate?String(c.sRate):''}:{bAmt:c.sAmt!==l.our?String(c.sAmt):''};
  };
  const takeLine=l=>setL(l.key,takeLinePatch(l));
  const revertLine=l=>setL(l.key,l.type==='item'?{bQty:'',bRate:''}:{bAmt:''});
  const takePay=p=>setPayBk(x=>({...x,[p.key]:payCalcs[p.key].sAmt!==p.amount?String(payCalcs[p.key].sAmt):''}));
  const revertPay=p=>setPayBk(x=>({...x,[p.key]:''}));
  const acceptAll=()=>{
    setLs(prev=>{const n={...prev};mism.forEach(l=>{n[l.key]={...(n[l.key]||{}),...takeLinePatch(l)};});return n;});
    setPayBk(prev=>{const n={...prev};payMism.forEach(p=>{n[p.key]=payCalcs[p.key].sAmt!==p.amount?String(payCalcs[p.key].sAmt):'';});return n;});
    setMissed(p=>p.map(m=>({...m,bQty:'',bRate:''})));
    setExtras(p=>p.map(e=>e.kind==='writeoff'?e:e.kind==='opening'?{...e,bAmount:String(openDelta[e.id]||0)}:{...e,bAmount:''}));
  };
  const markBill=(b,ok)=>setBillOk(p=>({...p,[b.key]:ok}));
  const markAllBills=()=>{const n={};bills.forEach(b=>{n[b.key]=true;});setBillOk(n);};
  const clearAll=()=>{
    if(!window.confirm('Clear everything typed on this reconciliation and start over? (Nothing in your books changes.)'))return;
    setLs({});setBillOk({});setMissed([]);setExtras([]);setPayChk({});setPayBk({});setPayRes({});setNoteMap({});setFlags({});setSellerClosing('');setSellerOpening('');setNotes('');
  };

  // Catalogue lookup for missed-item rows (name → item, so a missed item can be
  // linked to stock when it's a real catalogue item).
  const itemIndex=useMemo(()=>{
    const m=new Map();
    state.items.filter(it=>it.active!==false).forEach(it=>{
      [it.supplier,it.internal,it.name].filter(Boolean).forEach(n=>{const k=String(n).trim().toLowerCase();if(!m.has(k))m.set(k,it);});
    });
    return m;
  },[]);
  const itemNames=useMemo(()=>[...new Set(state.items.filter(it=>it.active!==false).map(it=>it.supplier||it.internal||it.name).filter(Boolean))].slice(0,1500),[]);
  const extraNames=useMemo(()=>{
    const seen=new Map(['Freight','Packing','Loading / Unloading','Octroi','Interest','Discount','Rate difference','Cash discount','Debit note','Credit note'].map(n=>[n.toLowerCase(),n]));
    for(const p of state.purchases)for(const c of(p.extraCharges||[]))if(c.name)seen.set(c.name.toLowerCase(),c.name);
    return[...seen.values()];
  },[]);

  // billKey '' = not attached to any bill of ours (sits in the ledger on its own date).
  const addMissed=(billKey='',date)=>setMissed(p=>[...p,{id:uid('MS'),billKey,date:date||to||today(),name:'',itemId:'',qty:'',rate:'',bQty:'',bRate:'',receive:true}]);
  const editMissed=(id,patch)=>setMissed(p=>p.map(m=>m.id!==id?m:{...m,...patch}));
  const setMissedName=(id,name)=>{
    const it=itemIndex.get(name.trim().toLowerCase());
    setMissed(p=>p.map(m=>{
      if(m.id!==id)return m;
      const next={...m,name,itemId:it?it.id:''};
      if(it&&(m.rate===''||m.rate==null))next.rate=String(getBestPurchRate(party.name,it.id,it.purch)||it.purch||'');
      return next;
    }));
  };
  const addExtra=(billKey='',date,label='',sign='plus',kind='charge')=>setExtras(p=>[...p,{id:uid('EX'),billKey,date:date||to||today(),label,sign,kind,amount:'',bAmount:''}]);
  const editExtra=(id,patch)=>setExtras(p=>p.map(e=>e.id!==id?e:{...e,...patch}));
  // Write-off: a figure on MY books only (the seller has nothing). amt is the
  // signed effect on what I owe (+ = I owe more); omit for a blank row.
  const addWriteoff=amt=>setExtras(p=>[...p,{id:uid('EX'),billKey:'',date:to||today(),label:'Agreed difference',sign:amt!=null&&amt<0?'minus':'plus',kind:'writeoff',amount:'',bAmount:amt!=null?String(Math.abs(amt)):''}]);
  // Opening balance as the seller shows it on a date — mismatches ours from there on.
  const addOpening=()=>setExtras(p=>[...p,{id:uid('EX'),billKey:'',date:from||today(),label:'Opening balance',sign:'plus',kind:'opening',amount:'',bAmount:''}]);

  // Date a missed/extra entry posts on: its bill's date when attached to a bill.
  const billOf=k=>bills.find(b=>b.key===k);
  const entryDate=e=>(e.billKey&&billOf(e.billKey))?billOf(e.billKey).date:e.date;

  // ── What "Post to books" will do ───────────────────────────────────────────
  // Everything staged on the books side. Nothing here has touched the books yet.
  const plan=(()=>{
    const fix=[],adjBy={},payAdjs=[];
    editedLines.forEach(l=>{
      const c=calcs[l.key],bill=bills.find(b=>b.key===l.billKey);
      if(l.fixable&&c.res!=='adjust'){
        fix.push({key:l.key,purchaseId:l.billKey,type:l.type,idx:l.idx,chargeIdx:l.chargeIdx,name:l.name,date:bill.date,
          oldQty:l.qty,oldRate:l.rate,oldAmt:l.our,nQty:c.bQty,nRate:c.bRate,nAmt:c.bAmt,delta:c.change,
          itemId:l.itemId,received:bill.received});
      }else if(c.change!==0){
        // every adjusted line of a bill rolls into ONE ledger entry for that bill
        const g=(adjBy[l.billKey]||={billKey:l.billKey,date:bill.date,hist:bill.hist,ref:bill.ref,amount:0,lines:[]});
        g.amount=r2(g.amount+c.change);
        g.lines.push({name:l.name,amount:c.change,was:l.our,becomes:c.bAmt});
      }
    });
    const adj=Object.values(adjBy).filter(g=>g.amount!==0).map(g=>({...g,name:'Reconciliation adjustment — '+(g.hist?'pre-ERP bill':'bill')+' of '+fmtD(g.date)}));
    // A payment that differs is adjusted with a simple ledger entry — the payment
    // itself and the cash / bank books are never touched.
    editedPays.forEach(p=>{
      const c=payCalcs[p.key];
      if(c.balDelta!==0)payAdjs.push({date:p.date,name:'Reconciliation adjustment — payment of '+fmtD(p.date)+' ('+p.desc+')',amount:c.balDelta,
        lines:[{name:'Payment of '+fmtD(p.date)+': recorded '+fmt(p.amount)+' → '+fmt(c.bAmt),amount:c.balDelta}]});
    });
    const miss=missedRows.map(m=>({...m,sQty:num(m.qty),sRate:num(m.rate),date:entryDate(m),qty:bkQty(m),rate:bkRate(m),amount:missedBk(m),sellerAmt:missedAmt(m)})).filter(m=>m.qty!==0);
    const ext=extraRows.map(e=>({...e,date:entryDate(e),signed:extraBk(e),sellerSigned:extraSigned(e)})).filter(e=>e.signed!==0);
    return{fix,adj,payFixes:[],payAdjs,miss,ext,count:fix.length+adj.length+payAdjs.length+miss.length+ext.length};
  })();

  const validate=()=>{
    const bad=v=>v!==''&&v!=null&&num(v)==null;   // any number is fine — negatives are rate differences / discounts / returns
    for(const m of missedRows){
      if(!m.name.trim())return'A missed-item row has no item name';
      if(num(m.qty)==null||num(m.qty)===0)return'Missed item "'+m.name+'" needs a quantity (the seller\'s figure; negative for a return)';
      if(num(m.rate)==null)return'Missed item "'+m.name+'" needs a rate (negative for a discount / rate difference)';
      if(bad(m.bQty)||bad(m.bRate))return'Missed item "'+m.name+'": my-books qty/rate must be a number';
      if(!entryDate(m))return'Missed item "'+m.name+'" needs a date';
    }
    for(const e of extraRows){
      if(!e.label.trim())return'An extra/entry row has no description';
      if(e.kind==='writeoff'){
        if(num(e.bAmount)==null||num(e.bAmount)===0)return'Write-off "'+e.label+'" needs an amount (use the +/− choice to say whether you owe more or less)';
      }else if(e.kind==='opening'){
        if(num(e.amount)==null)return'Opening balance "'+e.label+'" needs the seller\'s balance on that date';
        if(e.bAmount!==''&&e.bAmount!=null&&num(e.bAmount)==null)return'Opening balance "'+e.label+'": my-books adjustment must be a number';
      }else{
        if(num(e.amount)==null||num(e.amount)===0)return'"'+e.label+'" needs an amount (negative for a discount / credit, or use the +/− choice)';
        if(bad(e.bAmount))return'"'+e.label+'": my-books amount must be a number';
      }
      if(!entryDate(e))return'"'+e.label+'" needs a date';
    }
    return'';
  };
  const goReview=()=>{
    const err=validate();
    if(err)return toast(err,'error');
    setStep('review');
  };

  const summaryObj=()=>({ourClosing:closingBalance,ourAdjusted,sellerClosing:sc,sellerCalc,difference:diff,stillDifferent:remaining,openingDiff:openDiff,unexplained,settleBasis,settleAmt});

  // A self-contained snapshot of this reconciliation — every bill line with the
  // recorded / seller / my-books figures and its outcome, the running balances,
  // the breakdown by cause and the entries it posts — so it can be reopened
  // later as a report (see ReconReportModal), long after it's been posted.
  const buildReport=(status)=>{
    const rows=[];
    const adjFor=k=>plan.adj.find(g=>g.billKey===k);
    const addedRow=(label,kind,date,sel,bk,gap,bal)=>({k:'added',label,kind,date,sel,bk,gap,bal});
    walk.items.forEach(it=>{
      if(it.t==='bill'){
        const b=it.b;
        rows.push({k:'bill',date:b.date,ref:b.ref,hist:!!b.hist,note:(noteMap[b.key]||'').trim()});
        b.lines.forEach(l=>{
          const c=calcs[l.key];
          let outcome,tone;
          if(c.edited&&c.change!==0){outcome=(l.fixable&&c.res!=='adjust')?'Corrected in the bill':'Adjusted by an entry';tone='amber';}
          else if(c.status==='match'){outcome=c.orig!==0?'Corrected on my books':'Matches';tone=c.orig!==0?'amber':'green';}
          else if(c.status==='mismatch'){outcome='Still different — to discuss';tone='red';}
          else{outcome='Not checked';tone='gray';}
          if(c.status==='mismatch'&&c.edited&&c.change!==0){outcome+=' · still differs';tone='red';}
          const item=l.type==='item';
          rows.push({k:'line',name:l.name,oname:l.oname||'',item,
            rec:{q:item?l.qty:null,r:item?l.rate:null,a:l.our},
            sel:{q:item?c.sQty:null,r:item?c.sRate:null,a:c.sAmt},
            bk:{q:item?c.bQty:null,r:item?c.bRate:null,a:c.bAmt},
            outcome,tone,gap:c.delta,note:(c.note||'').trim(),flag:!!c.flag,wasCorrected:!!c.wasCorrected&&c.orig!==0,ref:c.ref,bal:walk.B[l.key]});
        });
        missed.filter(m=>m.billKey===b.key&&(m.name||m.qty||m.rate)).forEach(m=>rows.push({...addedRow(m.name,'missed',b.date,{q:num(m.qty),r:num(m.rate),a:missedAmt(m)},{q:bkQty(m),r:bkRate(m),a:missedBk(m)},missedGap(m),walk.B['m'+m.id])}));
        extras.filter(e=>e.billKey===b.key&&(e.label||e.amount)).forEach(e=>rows.push(addedRow(e.label,e.kind||'charge',b.date,{a:extraSigned(e)},{a:extraBk(e)},extraGap(e),walk.B['x'+e.id])));
        rows.push({k:'billTotal',rec:r2(b.lines.reduce((t,l)=>t+l.our,0)),bk:walk.B['T'+b.key]?r2(b.lines.reduce((t,l)=>t+calcs[l.key].bAmt,0)+missed.filter(m=>m.billKey===b.key).reduce((t,m)=>t+missedBk(m),0)+extras.filter(e=>e.billKey===b.key).reduce((t,e)=>t+extraBk(e),0)):0,
          sel:r2(b.lines.reduce((t,l)=>t+calcs[l.key].sAmt,0)+missed.filter(m=>m.billKey===b.key).reduce((t,m)=>t+missedAmt(m),0)+extras.filter(e=>e.billKey===b.key).reduce((t,e)=>t+extraSigned(e),0)),bal:walk.B['T'+b.key]});
        const g=adjFor(b.key);
        if(g)rows.push({k:'adj',amount:g.amount,lines:g.lines,hist:!!b.hist});
      }else if(it.t==='pay'){
        const pp=it.p,pc=payCalcs[pp.key];
        let outcome,tone;
        if(pc.edited&&pc.balDelta!==0){outcome='Adjusted by an entry (cash/bank untouched)';tone='amber';}
        else if(pc.mismatch){outcome='Still different — to discuss';tone='red';}
        else if(pc.checked){outcome=pc.orig!==0?'Corrected on my books':'Matches';tone=pc.orig!==0?'amber':'green';}
        else{outcome='Not checked';tone='gray';}
        rows.push({k:'pay',date:pp.date,desc:pp.desc,hist:!!pp.hist,rec:pp.amount,sel:pc.sAmt,bk:pc.bAmt,gap:pc.delta,outcome,tone,note:(noteMap['p'+pp.key]||'').trim(),bal:walk.B['p'+pp.key]});
      }else if(it.t==='freeM'){
        const m=it.m;
        if(m.name||m.qty||m.rate)rows.push(addedRow(m.name,'missed',m.date,{q:num(m.qty),r:num(m.rate),a:missedAmt(m)},{q:bkQty(m),r:bkRate(m),a:missedBk(m)},missedGap(m),walk.B['m'+m.id]));
      }else{
        const e=it.e;
        if(e.label||e.amount||e.bAmount)rows.push(addedRow(e.label,e.kind||'charge',e.date,{a:extraSigned(e)},{a:extraBk(e)},extraGap(e),walk.B['x'+e.id]));
      }
    });
    const breakdown=brkRows.map(x=>({...x}));
    if(sc!=null&&unexplained!==0)breakdown.push({label:'Not captured above — their statement still differs',found:0,corrected:0,open:unexplained,statement:true});
    return{v:1,at:new Date().toISOString(),status,party:{id:party.id,name:party.name},period:{from:from||'',to:to||''},
      seller:{closing:sc,opening:so},
      balances:{openingRecorded:openingBalance,ourRecorded:closingBalance,ourAdjusted,sellerFigures:sellerCalc,statement:sc,difference:shownDiff,differenceBasis:sc!=null?'statement':'figures',unexplained,settleAmt,settleBasis},
      breakdown,breakdownTotal:{...brkTot},rows,
      entries:[...plan.adj,...plan.payAdjs].map(a=>({kind:'adjustment',date:a.date,name:a.name,amount:a.amount,lines:a.lines||[]}))
        .concat(plan.miss.map(m=>({kind:'missed item',date:m.date,name:m.name+' · '+m.qty+' × ₹'+m.rate,amount:m.amount,lines:[]})))
        .concat(plan.ext.map(e=>({kind:e.kind==='writeoff'?'write-off':e.kind==='opening'?'opening balance':'charge / credit',date:e.date,name:e.label,amount:e.signed,lines:[]}))),
      fixes:plan.fix.map(f=>({date:f.date,name:f.name,was:f.type==='item'?f.oldQty+' × ₹'+f.oldRate+' = '+fmt(f.oldAmt):fmt(f.oldAmt),becomes:f.type==='item'?f.nQty+' × ₹'+f.nRate+' = '+fmt(f.nAmt):fmt(f.nAmt),delta:f.delta})),
      notes:notes.trim(),counts:{toDiscuss:discussLines.length+discussPays.length+addedAll,corrected:correctedCount,unresolved:mismTotal,changes:plan.count}};
  };

  const finalize=(nowIso,posted)=>{
    // Remember what corrected lines/payments were before, so they stay in the
    // "to discuss" list when this reconciliation is reopened.
    const lines2={...payload.lines},payWas2={...payWas};
    plan.fix.forEach(f=>{lines2[f.key]={...(lines2[f.key]||{}),was:(lines2[f.key]&&lines2[f.key].was!=null)?lines2[f.key].was:f.oldAmt};});
    plan.payFixes.forEach(f=>{if(payWas2[f.id]==null)payWas2[f.id]=f.oldAmt;});
    const rec={...payload,lines:lines2,payWas:payWas2,status:'posted',postedAt:nowIso,summary:summaryObj(),posted,report:buildReport('posted')};
    const had=state.supplierReconciliations.some(r=>r.id===draftId);
    state.supplierReconciliations=had?state.supplierReconciliations.map(r=>r.id===draftId?{...r,...rec}:r):[rec,...state.supplierReconciliations];
  };

  const doPost=()=>{
    if(!requireOwner(toast))return;
    const err=validate();
    if(err)return toast(err,'error');
    setPosting(true);
    finished.current=true;
    const nowIso=new Date().toISOString();
    const stock={};
    let purchases=[...state.purchases];
    const created=[];
    // uid() is prefix + millisecond timestamp, so several records created in this
    // one synchronous pass would collide — add a running sequence to each.
    let seq=0;
    const newPurId=()=>uid('PUR')+'-'+(++seq);

    // ① Fix my entries — edit the existing bill lines to the figures staged on my books side.
    const byPurchase={};
    plan.fix.forEach(f=>{(byPurchase[f.purchaseId]||=[]).push(f);});
    let freightChanged=false;
    Object.entries(byPurchase).forEach(([pid,fixes])=>{
      const p=purchases.find(x=>x.id===pid);
      if(!p)return;
      const items=(p.items||[]).map(x=>({...x}));
      const charges=(p.extraCharges||[]).map(c=>({...c}));
      fixes.forEach(f=>{
        if(f.type==='item'){
          const it=items[f.idx];
          if(!it)return;
          const oldQty=Number(it.qty)||0;
          it.qty=f.nQty;it.rate=f.nRate;it.amount=r2(f.nQty*f.nRate);
          it.freightAmount=(f.nQty/(it.peti||1))*(Number(it.freightPerPeti)||0);
          // Stock only moves for a bill that has actually been received — same
          // rule EditPurchaseModal follows.
          if(p.receivedDate&&it.itemId&&f.nQty!==oldQty)stock[it.itemId]=(stock[it.itemId]||0)+(f.nQty-oldQty);
        }else{
          const c=charges[f.chargeIdx];
          if(c)c.amount=f.nAmt;
        }
      });
      const total=items.reduce((s,x)=>s+(Number(x.qty)||0)*(Number(x.rate)||0),0);
      const extraChargesTotal=charges.reduce((s,c)=>s+(Number(c.amount)||0),0);
      const freightAmount=Math.round(items.reduce((s,x)=>s+((Number(x.qty)||0)/(x.peti||1))*(Number(x.freightPerPeti)||0),0));
      const totalPetis=items.reduce((s,x)=>s+((Number(x.qty)||0)/(x.peti||1)),0);
      purchases=purchases.map(x=>x.id===pid?{...x,items,extraCharges:charges,total,extraChargesTotal,freightAmount,totalPetis,updatedAt:nowIso,
        reconFixes:[...(x.reconFixes||[]),{reconId:draftId,at:nowIso,changes:fixes.map(f=>({name:f.name,type:f.type,idx:f.idx,chargeIdx:f.chargeIdx,oldQty:f.oldQty,oldRate:f.oldRate,oldAmt:f.oldAmt,newQty:f.nQty,newRate:f.nRate,newAmt:f.nAmt}))}]}:x);
      if(freightAmount!==(Number(p.freightAmount)||0)){
        state.freightCharges=state.freightCharges.map(fr=>fr.purchaseId===pid?{...fr,totalPetis,ratePerPeti:totalPetis>0?freightAmount/totalPetis:0,amount:freightAmount}:fr);
        freightChanged=true;
      }
    });

    // Payments corrected to the figure staged on my books side — same fields the existing
    // Edit Transaction screen updates (the supplier payment AND its bank/cash
    // transaction, so account balances stay in step).
    let txnsChanged=false;
    plan.payFixes.forEach(f=>{
      state.supplierPayments=state.supplierPayments.map(sp=>sp.id===f.id?{...sp,amount:f.newAmt,reconEdited:{reconId:draftId,at:nowIso,was:f.oldAmt}}:sp);
      if(f.txnId){
        state.txns=state.txns.map(t=>t.id===f.txnId?{...t,amount:(t.amount<0?-1:1)*f.newAmt}:t);
        txnsChanged=true;
      }
    });

    // A ledger-only entry (no catalogue item, no stock) carrying one signed
    // amount, so it shows in the supplier ledger with its reason.
    // sellerAmt = what the SELLER has for this entry (0 for my own adjustments / write-offs) — remembered so it still shows as a difference next time
    const mkLedgerEntry=(date,name,amount,source,sellerAmt,detail)=>({id:newPurId(),date,bookedDate:date,receivedDate:date,status:'received',expectedDate:null,
      partyId:party.id,partyName:party.name,
      items:[{itemId:'',itemName:name,customerName:name,supplierName:name,qty:1,rate:amount,amount,peti:1,freightPerPeti:0,freightAmount:0,...(sellerAmt!=null&&sellerAmt!==amount?{reconSeller:{qty:1,rate:sellerAmt}}:{})}],
      total:amount,bilty:'',extraCharges:[],extraChargesTotal:0,totalPetis:0,freightAmount:0,source,reconId:draftId,createdAt:nowIso,...(detail?{reconDetail:detail}:{})});

    // Differences kept as separate adjustment entries instead of editing the original.
    plan.adj.forEach(a=>{if(a.amount)created.push(mkLedgerEntry(a.date,a.name,a.amount,'reconciliation-adjustment',0,a.lines));});
    plan.payAdjs.forEach(a=>{if(a.amount)created.push(mkLedgerEntry(a.date,a.name,a.amount,'reconciliation-adjustment',0,a.lines));});
    // Charges / credits / payments added (my-books figure).
    plan.ext.forEach(e=>{
      if(!e.signed)return;
      if(e.kind==='writeoff')created.push(mkLedgerEntry(e.date,'Write-off — '+e.label.trim(),e.signed,'reconciliation-writeoff',0));
      else if(e.kind==='opening')created.push(mkLedgerEntry(e.date,'Opening balance adjustment — '+e.label.trim(),e.signed,'reconciliation-opening',e.sellerSigned));
      else created.push(mkLedgerEntry(e.date,'Reconciliation — '+e.label.trim(),e.signed,'reconciliation-extra',e.sellerSigned));
    });
    // Missed items → real purchase lines (stock moves only when "received").
    const groups={};
    plan.miss.forEach(m=>{const k=m.date+'|'+(m.receive?'R':'P');(groups[k]||=[]).push(m);});
    Object.entries(groups).forEach(([k,rows])=>{
      const[date,flag]=k.split('|');
      const received=flag==='R';
      const items=rows.map(m=>{
        const cat=m.itemId?state.items.find(x=>x.id===m.itemId):null;
        const q=num(m.qty),rt=num(m.rate);
        if(received&&m.itemId)stock[m.itemId]=(stock[m.itemId]||0)+q;
        return{itemId:m.itemId||'',itemName:cat?.internal||m.name,customerName:cat?.internal||m.name,supplierName:m.name,qty:q,rate:rt,amount:r2(q*rt),peti:cat?.peti||1,freightPerPeti:0,freightAmount:0,...((m.sQty!==q||m.sRate!==rt)?{reconSeller:{qty:m.sQty,rate:m.sRate}}:{})};
      });
      created.push({id:newPurId(),date,bookedDate:date,receivedDate:received?date:null,status:received?'received':'ordered',expectedDate:null,
        partyId:party.id,partyName:party.name,items,total:r2(items.reduce((s,x)=>s+x.amount,0)),bilty:'',
        extraCharges:[],extraChargesTotal:0,totalPetis:0,freightAmount:0,source:'reconciliation-missed',reconId:draftId,createdAt:nowIso});
    });

    state.purchases=[...created,...purchases];
    finalize(nowIso,{fixed:plan.fix.length,adjusted:plan.adj.length,paymentsFixed:plan.payFixes.length,paymentsAdjusted:plan.payAdjs.length,missed:plan.miss.length,extras:plan.ext.length});
    save.purchases();
    if(freightChanged)save.freightCharges();
    if(plan.payFixes.length)save.supplierPayments();
    if(txnsChanged)save.txns();
    Object.entries(stock).forEach(([id,delta])=>adjustStock(id,delta));
    save.supplierReconciliations();
    toast('Reconciliation posted ✓ '+plan.count+' change'+(plan.count===1?'':'s')+' applied to your books');
    setPosting(false);
    onClose({reportRecId:draftId});
  };

  // Save a supplier name for an item straight into Naming Conventions (the same
  // field the Naming Conventions screen edits), so this and every other screen
  // shows the supplier's name for that item from now on.
  const setSupplierName=(catId,key,val)=>{
    const v=String(val||'').trim();
    if(!v)return toast('Type the supplier\'s name for this item','error');
    state.items=state.items.map(x=>x.id===catId?{...x,supplier:v}:x);
    save.itemsSilent();
    setNameOpen(p=>({...p,[key]:false}));
    setNameTick(t=>t+1);
    toast('Supplier name saved in Naming Conventions ✓');
  };

  // ── Undo the last post ─────────────────────────────────────────────────────
  const openUndo=()=>{if(!requireOwner(toast))return;setUndoPlan(reconUndoPlan(lastPosted));};
  const doUndo=()=>{
    if(!requireOwner(toast))return;
    if(!undoPlan||undoPlan.problems.length)return;
    finished.current=true;            // don't let this screen's autosave write anything over the restored draft
    const r=reconUndoApply(lastPosted,undoPlan);
    toast(r.otherDraft?'Post undone ✓ — your books are back as before':'Post undone ✓ — your books are back as before, and your reconciliation is a draft again');
    onClose();
  };

  const finishWithoutPosting=()=>{
    finished.current=true;
    finalize(new Date().toISOString(),{fixed:0,adjusted:0,paymentsFixed:0,paymentsAdjusted:0,missed:0,extras:0});
    save.supplierReconciliations();
    toast('Reconciliation saved ✓');
    onClose({reportRecId:draftId});
  };

  // ── Note to seller (WhatsApp) ──────────────────────────────────────────────
  const sendNote=()=>{
    const lines=[],fixedL=[];
    mism.forEach(l=>{
      const c=calcs[l.key],b=billOf(l.billKey);
      if(l.type==='item')lines.push('• '+fmtD(b.date)+' '+l.name+': your bill qty '+c.sQty+' × ₹'+c.sRate+' = '+fmt(c.sAmt)+' | our record qty '+c.bQty+' × ₹'+c.bRate+' = '+fmt(c.bAmt)+' (diff '+sgn(c.delta)+')'+(c.note?' — '+c.note:''));
      else lines.push('• '+fmtD(b.date)+' '+l.name+': your figure '+fmt(c.sAmt)+' | ours '+fmt(c.bAmt)+' (diff '+sgn(c.delta)+')'+(c.note?' — '+c.note:''));
    });
    payMism.forEach(p=>{
      lines.push('• Payment '+fmtD(p.date)+': we paid '+fmt(payCalcs[p.key].bAmt)+' | you show '+fmt(payCalcs[p.key].sAmt));
    });
    missedRows.filter(m=>missedGap(m)!==0).forEach(m=>lines.push('• '+m.name+': you show '+fmt(missedAmt(m))+' | we have '+fmt(missedBk(m))));
    extraRows.filter(e=>extraGap(e)!==0&&e.kind!=='opening').forEach(e=>lines.push('• '+e.label+': you show '+fmt(Math.abs(extraSigned(e)))+' | we have '+fmt(Math.abs(extraBk(e)))));
    extraRows.filter(e=>e.kind==='opening'&&extraGap(e)!==0).forEach(e=>lines.push('• Opening balance on '+fmtD(e.date)+': you show '+balTxt(num(e.amount))+' | our books show '+balTxt(openInfo[e.id].mine+extraBk(e))));
    extraRows.filter(e=>e.kind==='writeoff').forEach(e=>fixedL.push('• Written off on our side: '+fmt(Math.abs(extraBk(e)))+' ('+e.label+')'));
    // Where your figure differed from our record and we've corrected our books to agree
    allLines.filter(l=>calcs[l.key].orig!==0&&calcs[l.key].status!=='mismatch').forEach(l=>{
      const c=calcs[l.key],b=billOf(l.billKey);
      fixedL.push('• '+fmtD(b.date)+' '+l.name+': we had '+fmt(c.ref)+', corrected on our side to '+(l.type==='item'?c.bQty+' × ₹'+c.bRate+' = ':'')+fmt(c.bAmt)+(c.note?' — '+c.note:''));
    });
    pays.filter(p=>payCalcs[p.key].orig!==0&&!payCalcs[p.key].mismatch).forEach(p=>fixedL.push('• Payment '+fmtD(p.date)+': we had '+fmt(payCalcs[p.key].ref)+', corrected on our side to '+fmt(payCalcs[p.key].bAmt)));
    allLines.filter(l=>calcs[l.key].flag&&calcs[l.key].orig===0&&calcs[l.key].status!=='mismatch').forEach(l=>{const b=billOf(l.billKey);lines.push('• '+fmtD(b.date)+' '+l.name+': flagged for discussion'+(calcs[l.key].note?' — '+calcs[l.key].note:''));});
    const noteLines=[];
    bills.forEach(b=>{if((noteMap[b.key]||'').trim())noteLines.push('• '+fmtD(b.date)+' bill: '+noteMap[b.key].trim());});
    pays.forEach(p=>{if((noteMap['p'+p.key]||'').trim())noteLines.push('• '+fmtD(p.date)+' payment: '+noteMap['p'+p.key].trim());});
    let msg='Hi '+party.name+', we are reconciling our accounts'+(from||to?' ('+(from?fmtD(from):'start')+' to '+(to?fmtD(to):'today')+')':'')+'.\n\n';
    if(fixedL.length)msg+='Differences we have corrected in our records (please confirm):\n'+fixedL.join('\n')+'\n\n';
    if(lines.length)msg+='Still different / to discuss — please check these on your side:\n'+lines.join('\n')+'\n\n';
    if(noteLines.length)msg+='Notes:\n'+noteLines.join('\n')+'\n\n';
    msg+='Our balance after adjustments: '+balTxt(ourAdjusted)+'\n';
    if(sc!=null)msg+='Your balance: '+balTxt(sc)+'\nDifference: '+sgn(diff)+'\n';
    if(notes.trim())msg+='\n'+notes.trim()+'\n';
    msg+='\nKindly review and confirm. Thanks.';
    // Phone: digits only, drop leading 0 / 91 so "+91 98xxx", "098xxx" etc. all work.
    let ph=String(party.phone||'').replace(/\D/g,'');
    if(ph.length>10&&ph.startsWith('91'))ph=ph.slice(2);
    ph=ph.replace(/^0+/,'');
    // A long note makes the wa.me URL too big (WhatsApp then shows nothing /
    // an error). Keep the full text on the clipboard and cap what goes in the link.
    let linkMsg=msg;
    if(encodeURIComponent(linkMsg).length>1800){
      let cut=linkMsg;
      while(encodeURIComponent(cut+'\n…(full note copied — paste it here)').length>1800&&cut.length>50)cut=cut.slice(0,Math.floor(cut.length*0.85));
      linkMsg=cut+'\n…(full note copied — paste it here)';
    }
    try{navigator.clipboard&&navigator.clipboard.writeText(msg);}catch(e){}
    const url=(ph.length===10?'https://wa.me/91'+ph:'https://wa.me/')+'?text='+encodeURIComponent(linkMsg);
    // Anchor click (works in popup-blocked contexts / installed PWA better than window.open)
    const a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noreferrer noopener';
    document.body.appendChild(a);a.click();document.body.removeChild(a);
    toast(ph.length===10?'Opening WhatsApp… (note also copied)':'No valid phone on file — pick the contact in WhatsApp (note copied)');
  };

  // ── Rendering helpers (plain functions — NOT components — so inputs keep
  //    focus across re-renders) ───────────────────────────────────────────────
  // Full-screen mode: the table uses fixed, percentage-width columns that fit the
  // screen (no sideways scrolling), so inputs fill their cell instead of a set width.
  const W=n=>full?'100%':n;
  const inp={width:W(62),minWidth:0,padding:full?'3px 3px':'3px 5px',borderRadius:5,border:`1.5px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit',outline:'none',boxSizing:'border-box',background:'#fff',color:C.txt};
  const th=(al='right',extra)=>({padding:full?'5px 4px':'6px 7px',fontSize:full?9:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:full?.2:.4,textAlign:al,borderBottom:`1px solid ${C.bdr}`,whiteSpace:full?'normal':'nowrap',background:'#F6F8FA',...extra});
  const td=(al='right',extra)=>({padding:full?'3px 4px':'4px 7px',fontSize:full?11.5:12,textAlign:al,color:C.txt,fontVariantNumeric:'tabular-nums',whiteSpace:al==='left'?'normal':'nowrap',...extra});
  const SEL={borderLeft:`2px solid ${C.blue}`};      // first column of the seller block
  const ed=on=>on?{borderColor:C.amber,background:'#FFFBEB'}:{};   // an edited book figure
  const dcol=n=>n>0?C.red:n<0?C.green:C.muted;        // + = I owe more
  const selSt={padding:'2px 4px',borderRadius:5,border:`1.5px solid ${C.bdr}`,fontSize:11,fontFamily:'inherit',background:'#fff'};
  const xbtn=onClick=><button onClick={onClick} title="Remove" style={{border:'none',background:'transparent',color:C.red,cursor:'pointer',fontSize:14,padding:'0 4px'}}>✕</button>;
  const miniBtn=(label,onClick,color=C.blue)=><button onClick={onClick} style={{padding:'2px 9px',borderRadius:12,border:`1px solid ${color}`,background:'#fff',color,fontSize:11,fontWeight:600,cursor:'pointer',fontFamily:'inherit',whiteSpace:'nowrap'}}>{label}</button>;
  // "was ₹X · +₹Y" under a book figure that has been edited
  const chg=(was,change)=>change!==0?<div style={{fontSize:10,fontWeight:600,color:dcol(change),whiteSpace:'normal'}}>was {fmt(was)} · {sgn(change)}</div>:null;
  // "+₹20 vs mine" under a seller qty / rate that differs from my books figure
  const dtag=(d,pre='')=>d!==0?<div style={{fontSize:10,fontWeight:700,color:dcol(d)}}>{(d>0?'+':'−')+pre+Math.abs(d)} vs mine</div>:null;
  const balCells=(b,gapBold)=>{
    const gap=r2(b.sel-b.our),ch=r2(b.our-b.rec);
    return <>
      <td style={{...td(),fontWeight:700}}><div>{fmt(b.our)}</div>{ch!==0&&<div style={{fontSize:10,fontWeight:600,color:dcol(ch),whiteSpace:'normal'}}>{'recorded '+fmt(b.rec)+' · '+sgn(ch)}</div>}</td>
      <td style={{...td(),...SEL,fontWeight:700}}>{fmt(b.sel)}</td>
      <td style={{...td(),fontWeight:gapBold?800:600,color:gap===0?C.muted:gap>0?C.red:C.green}}>{gap===0?'—':sgn(gap)}</td>
    </>;
  };
  const COLS=12;

  const statusBadge=s=>s==='match'?<Badge v="✓ Match" color="green"/>:s==='mismatch'?<Badge v="✗ Mismatch" color="red"/>:<Badge v="Not checked" color="gray"/>;
  const billMismCount=b=>b.lines.filter(l=>calcs[l.key].status==='mismatch').length;
  const billEditCount=b=>b.lines.filter(l=>calcs[l.key].edited).length;
  const billAddedGap=b=>missed.filter(m=>m.billKey===b.key&&missedGap(m)!==0).length+extras.filter(e=>e.billKey===b.key&&extraGap(e)!==0).length;
  const billChecked=b=>b.lines.every(l=>calcs[l.key].checked);
  const showItem=it=>{
    if(filter==='all')return true;
    if(it.t==='bill'){
      if(filter==='discuss')return it.b.lines.some(discussLine)||missed.some(m=>m.billKey===it.b.key)||extras.some(e=>e.billKey===it.b.key&&e.kind!=='writeoff');
      if(filter==='attention')return billMismCount(it.b)>0||billAddedGap(it.b)>0;
      if(filter==='edited')return billEditCount(it.b)>0||missed.some(m=>m.billKey===it.b.key)||extras.some(e=>e.billKey===it.b.key);
      return !billChecked(it.b);
    }
    if(it.t==='pay'){
      if(filter==='discuss')return discussPay(it.p);
      if(filter==='attention')return payCalcs[it.p.key].mismatch;
      if(filter==='edited')return payCalcs[it.p.key].edited;
      return !payCalcs[it.p.key].checked;
    }
    if(filter==='discuss')return it.t==='freeM'||it.e.kind!=='writeoff';
    if(filter==='attention')return it.t==='freeM'?missedGap(it.m)!==0:extraGap(it.e)!==0;
    return true;                                  // entries added here are always relevant otherwise
  };
  const lineShown=l=>filter==='attention'?calcs[l.key].status==='mismatch':filter==='edited'?calcs[l.key].edited:filter==='discuss'?discussLine(l):true;
  const noteBox=(key,placeholder)=>(noteOpen[key]||(noteMap[key]||'').trim())?
    <tr><td colSpan={COLS} style={{padding:'2px 8px 6px',background:'#FFFDF5'}}>
      <input value={noteMap[key]||''} onChange={e=>setNote(key,e.target.value)} placeholder={placeholder||'📝 Note…'}
        style={{...inp,width:'100%',textAlign:'left',fontSize:11,borderColor:C.amber}}/></td></tr>:null;
  const noteToggle=key=><button onClick={()=>setNoteOpen(p=>({...p,[key]:!p[key]}))} title="Add / edit note"
    style={{border:'none',background:'transparent',cursor:'pointer',fontSize:13,padding:'0 3px',opacity:(noteMap[key]||'').trim()?1:.45}}>📝</button>;

  // One bill line: my books (editable) | seller's (typed) | what's left to resolve
  const lineRow=(l)=>{
    const c=calcs[l.key],s=ls[l.key]||{},bal=walk.B[l.key];
    const mm=c.status==='mismatch';
    return <Fragment key={l.key}>
      <tr style={{borderTop:`1px solid ${C.bdr}`,background:mm?'#FFF8F8':(c.edited||c.orig!==0||c.flag)?'#FFFDF5':'transparent'}}>
        <td style={td('left')}></td>
        <td style={td('left')}>{l.name}{l.isCharge&&<span style={{fontSize:10,color:C.muted}}> (extra charge)</span>}
          {l.oname&&l.oname.trim().toLowerCase()!==String(l.name).trim().toLowerCase()&&<div style={{fontSize:10,color:C.muted}}>my name: {l.oname}</div>}
          {l.type==='item'&&l.catId&&!l.hasSupp&&(!l.oname||String(l.name).trim().toLowerCase()===String(l.oname).trim().toLowerCase())&&(nameOpen[l.key]
            ?<div style={{display:'flex',gap:4,marginTop:2}}>
              <input autoFocus value={nameDraft[l.key]??''} onChange={e=>setNameDraft(p=>({...p,[l.key]:e.target.value}))} onKeyDown={e=>{if(e.key==='Enter')setSupplierName(l.catId,l.key,nameDraft[l.key]);}} placeholder="Supplier's name for this item" style={{...inp,width:W(170),textAlign:'left',fontSize:11}}/>
              {miniBtn('Save',()=>setSupplierName(l.catId,l.key,nameDraft[l.key]))}</div>
            :<div style={{fontSize:10,color:C.amber}}>no supplier name set — {miniBtn('✎ set it',()=>setNameOpen(p=>({...p,[l.key]:true})),C.amber)}</div>)}</td>
        {l.type==='item'?<>
          <td style={td()}><input value={s.bQty??''} onChange={e=>setL(l.key,{bQty:e.target.value})} inputMode="text" placeholder={String(l.qty)} style={{...inp,...ed(c.bQty!==l.qty)}}/></td>
          <td style={td()}><input value={s.bRate??''} onChange={e=>setL(l.key,{bRate:e.target.value})} inputMode="text" placeholder={String(l.rate)} style={{...inp,...ed(c.bRate!==l.rate)}}/></td>
          <td style={{...td(),fontWeight:600}}>{fmt(c.bAmt)}{chg(l.our,c.change)}</td>
        </>:<>
          <td style={td()}>—</td><td style={td()}>—</td>
          <td style={td()}><input value={s.bAmt??''} onChange={e=>setL(l.key,{bAmt:e.target.value})} inputMode="text" placeholder={String(l.our)} style={{...inp,width:W(80),...ed(c.edited)}}/>{chg(l.our,c.change)}</td>
        </>}
        {l.type==='item'?<>
          <td style={{...td(),...SEL}}><input value={s.sQty??''} onChange={e=>setL(l.key,{sQty:e.target.value})} inputMode="text" placeholder={String(l.qty)} style={inp}/>{dtag(r2(c.sQty-c.bQty))}</td>
          <td style={td()}><input value={s.sRate??''} onChange={e=>setL(l.key,{sRate:e.target.value})} inputMode="text" placeholder={String(l.rate)} style={inp}/>{dtag(r2(c.sRate-c.bRate),'₹')}</td>
          <td style={{...td(),color:c.checked?C.txt:C.muted}}>{fmt(c.sAmt)}</td>
        </>:<>
          <td style={{...td(),...SEL}}>—</td><td style={td()}>—</td>
          <td style={td()}><input value={s.sAmt??''} onChange={e=>setL(l.key,{sAmt:e.target.value})} inputMode="text" placeholder={String(l.our)} style={{...inp,width:W(80)}}/></td>
        </>}
        <td style={td('left')}>
          <div style={{display:'flex',flexDirection:'column',gap:3,alignItems:'flex-start'}}>
            {mm?<div style={{display:'flex',alignItems:'center',gap:5}}><b style={{color:dcol(c.delta)}}>{sgn(c.delta)}</b>{miniBtn("← Take seller's",()=>takeLine(l))}</div>:statusBadge(c.status)}
            {!mm&&c.orig!==0&&<div style={{fontSize:10,fontWeight:700,color:C.amber}}>✓ corrected on my books · seller {fmt(c.sAmt)} vs {fmt(c.ref)} {c.wasCorrected?'before correction':'recorded'} ({sgn(c.orig)})</div>}
            {(c.edited||c.orig!==0||c.flag)&&!mm&&miniBtn(c.flag?'💬 Flagged to discuss':'💬 Flag to discuss',()=>setFlags(p=>({...p,[l.key]:!p[l.key]})),c.flag?C.amber:C.sub)}
            {c.edited&&<div style={{display:'flex',alignItems:'center',gap:5,flexWrap:'wrap'}}>
              {miniBtn('↺ Undo my edit',()=>revertLine(l),C.sub)}
              {c.change!==0&&(l.fixable
                ?<select value={c.res==='adjust'?'adjust':''} onChange={e=>setL(l.key,{res:e.target.value})} style={selSt} title="How this change is posted">
                  <option value="">Edit this entry</option><option value="adjust">Separate adjustment</option></select>
                :<span style={{fontSize:10,color:C.muted}}>pre-ERP → posts as adjustment</span>)}
            </div>}
          </div>
        </td>
        {balCells(bal)}
      </tr>
      {(mm||c.edited||c.orig!==0||c.flag)&&<tr style={{background:mm?'#FFF8F8':'#FFFDF5'}}><td colSpan={COLS} style={{padding:'0 8px 5px 34px'}}>
        <input value={s.note??''} onChange={e=>setL(l.key,{note:e.target.value})} placeholder="Note on this line (optional) — included in the message to the seller"
          style={{...inp,width:'100%',textAlign:'left',fontSize:11}}/></td></tr>}
    </Fragment>;
  };

  // A row added here (a missed item or a charge/credit/payment): the seller's
  // figures on the right, MY BOOKS figures on the left — they start equal and
  // can differ, which shows up as a mismatch.
  const missedRow=(m,standalone)=>{
    const b=walk.B['m'+m.id]||{rec:0,our:0,sel:0};
    const gap=missedGap(m);
    return <tr key={'m'+m.id} style={{background:'#F3F9FF',borderTop:`1px solid ${C.bdr}`}}>
      <td style={td('left')}>{standalone?<input type="date" value={m.date} onChange={e=>editMissed(m.id,{date:e.target.value})} style={{...inp,width:W(118),textAlign:'left'}}/>:''}</td>
      <td style={td('left')}>
        <div style={{display:'flex',alignItems:'center',gap:6}}><Badge v="➕ missed item" color="blue"/>
          <input list="recon-item-names" value={m.name} onChange={e=>setMissedName(m.id,e.target.value)} placeholder="Item name…" style={{...inp,width:W(mobile?150:210),textAlign:'left'}}/></div>
        <div style={{fontSize:10,marginLeft:2,color:m.itemId?C.green:(m.name?C.amber:C.muted)}}>{m.itemId?('✓ my item: '+((state.items.find(x=>x.id===m.itemId)||{}).internal||'catalogue')):(m.name?'not in catalogue — no stock change':' ')}</div></td>
      <td style={td()}><input value={m.bQty??''} onChange={e=>editMissed(m.id,{bQty:e.target.value})} inputMode="text" placeholder={m.qty||'qty'} style={{...inp,...ed(m.bQty!==''&&m.bQty!=null)}}/></td>
      <td style={td()}><input value={m.bRate??''} onChange={e=>editMissed(m.id,{bRate:e.target.value})} inputMode="text" placeholder={m.rate||'rate'} style={{...inp,...ed(m.bRate!==''&&m.bRate!=null)}}/></td>
      <td style={{...td(),fontWeight:700}}>{fmt(missedBk(m))}</td>
      <td style={{...td(),...SEL}}><input value={m.qty} onChange={e=>editMissed(m.id,{qty:e.target.value})} inputMode="text" placeholder="qty" style={inp}/>{dtag(r2((num(m.qty)||0)-bkQty(m)))}</td>
      <td style={td()}><input value={m.rate} onChange={e=>editMissed(m.id,{rate:e.target.value})} inputMode="text" placeholder="rate" style={inp}/>{dtag(r2((num(m.rate)||0)-bkRate(m)),'₹')}</td>
      <td style={{...td(),fontWeight:700}}>{fmt(missedAmt(m))}</td>
      <td style={td('left')}>
        <div style={{display:'flex',flexDirection:'column',gap:3,alignItems:'flex-start'}}>
          {gap!==0?<div style={{display:'flex',alignItems:'center',gap:5}}><b style={{color:dcol(gap)}}>{sgn(gap)}</b>{miniBtn("← Take seller's",()=>editMissed(m.id,{bQty:'',bRate:''}))}</div>:<Badge v="✓ Same both sides" color="green"/>}
          <div style={{display:'flex',alignItems:'center',gap:4}}>
            <label style={{display:'inline-flex',alignItems:'center',gap:3,fontSize:11,color:C.sub,cursor:'pointer'}}><input type="checkbox" checked={m.receive!==false} onChange={e=>editMissed(m.id,{receive:e.target.checked})}/>received</label>{xbtn(()=>setMissed(p=>p.filter(x=>x.id!==m.id)))}</div>
        </div>
      </td>
      {balCells(b)}
    </tr>;
  };
  // A write-off: a figure on MY books only (nothing on the seller's side).
  const writeoffRow=e=>{
    const b=walk.B['x'+e.id]||{rec:0,our:0,sel:0};
    const col=e.sign==='minus'?C.green:C.red;
    return <tr key={'x'+e.id} style={{background:'#FBF5FF',borderTop:`1px solid ${C.bdr}`}}>
      <td style={td('left')}><input type="date" value={e.date} onChange={ev=>editExtra(e.id,{date:ev.target.value})} style={{...inp,width:W(118),textAlign:'left'}}/></td>
      <td style={td('left')}>
        <div style={{display:'flex',alignItems:'center',gap:6}}><Badge v="✂ write-off · my books only" color="gray"/>
          <input value={e.label} onChange={ev=>editExtra(e.id,{label:ev.target.value})} placeholder="Reason" style={{...inp,width:W(mobile?150:210),textAlign:'left'}}/></div></td>
      <td style={td()}>—</td><td style={td()}>—</td>
      <td style={td()}><input value={e.bAmount??''} onChange={ev=>editExtra(e.id,{bAmount:ev.target.value})} inputMode="text" placeholder="amount" style={{...inp,width:W(80),fontWeight:700,color:col,...ed(true)}}/></td>
      <td style={{...td(),...SEL}}>—</td><td style={td()}>—</td>
      <td style={{...td(),fontSize:10,color:C.muted}}>not on seller's side</td>
      <td style={td('left')}>
        <div style={{display:'flex',alignItems:'center',gap:4}}>
          <select value={e.sign} onChange={ev=>editExtra(e.id,{sign:ev.target.value})} style={selSt}>
            <option value="plus">+ I owe more</option><option value="minus">− I owe less</option></select>{xbtn(()=>setExtras(p=>p.filter(x=>x.id!==e.id)))}</div>
      </td>
      {balCells(b)}
    </tr>;
  };
  // The seller's stated balance on a date. It resets THEIR running balance to
  // that figure; mine only moves if I enter an adjustment (or take theirs).
  const openingRow=e=>{
    const b=walk.B['x'+e.id]||{rec:0,our:0,sel:0};
    const info=openInfo[e.id]||{mine:0,sel:0};
    const d=openDelta[e.id]||0,gap=extraGap(e);
    return <tr key={'x'+e.id} style={{background:'#F5F3FF',borderTop:`2px solid ${C.bdr}`}}>
      <td style={td('left')}><input type="date" value={e.date} onChange={ev=>editExtra(e.id,{date:ev.target.value})} style={{...inp,width:W(118),textAlign:'left'}}/></td>
      <td style={td('left')}>
        <div style={{display:'flex',alignItems:'center',gap:6}}><Badge v="📅 opening balance on this date" color="blue"/>
          <input value={e.label} onChange={ev=>editExtra(e.id,{label:ev.target.value})} placeholder="Label" style={{...inp,width:W(mobile?130:170),textAlign:'left'}}/></div>
        <div style={{fontSize:10,color:C.muted}}>my balance just before this: {balTxt(info.mine)}</div></td>
      <td style={td()}>—</td><td style={td()}>—</td>
      <td style={td()}><input value={e.bAmount??''} onChange={ev=>editExtra(e.id,{bAmount:ev.target.value})} inputMode="text" placeholder="0" title="Adjustment to post on MY books (+ = I owe more). Blank = leave my books as they are." style={{...inp,width:W(80),fontWeight:700,...ed(e.bAmount!==''&&e.bAmount!=null)}}/>
        <div style={{fontSize:10,color:C.muted}}>adjust my books by</div></td>
      <td style={{...td(),...SEL}}>—</td><td style={td()}>—</td>
      <td style={td()}><input value={e.amount} onChange={ev=>editExtra(e.id,{amount:ev.target.value})} inputMode="text" placeholder="their balance" style={{...inp,width:W(90),fontWeight:700}}/>
        {num(e.amount)!=null&&<div style={{fontSize:10,fontWeight:700,color:dcol(d)}}>{d===0?'same as their running':sgn(d)+' vs their running '+balTxt(info.sel)}</div>}</td>
      <td style={td('left')}>
        <div style={{display:'flex',flexDirection:'column',gap:3,alignItems:'flex-start'}}>
          {num(e.amount)==null?<span style={{fontSize:10,color:C.muted}}>enter the seller's balance</span>
            :gap!==0?<div style={{display:'flex',alignItems:'center',gap:5}}><b style={{color:dcol(gap)}}>{sgn(gap)}</b>{miniBtn("← Take seller's",()=>editExtra(e.id,{bAmount:String(d)}))}</div>:<Badge v="✓ Same both sides" color="green"/>}
          {xbtn(()=>setExtras(p=>p.filter(x=>x.id!==e.id)))}
        </div>
      </td>
      {balCells(b)}
    </tr>;
  };
  const extraRow=(e,standalone)=>{
    if(e.kind==='writeoff')return writeoffRow(e);
    if(e.kind==='opening')return openingRow(e);
    const b=walk.B['x'+e.id]||{rec:0,our:0,sel:0};
    const isPay=e.kind==='payment';
    const gap=extraGap(e);
    const col=e.sign==='minus'?C.green:C.red;
    return <tr key={'x'+e.id} style={{background:isPay?'#F6FFF6':'#FFF9F0',borderTop:`1px solid ${C.bdr}`}}>
      <td style={td('left')}>{standalone?<input type="date" value={e.date} onChange={ev=>editExtra(e.id,{date:ev.target.value})} style={{...inp,width:W(118),textAlign:'left'}}/>:''}</td>
      <td style={td('left')}>
        <div style={{display:'flex',alignItems:'center',gap:6}}><Badge v={isPay?'➕ payment':'➕ charge / credit'} color={isPay?'green':'amber'}/>
          <input list="recon-extra-names" value={e.label} onChange={ev=>editExtra(e.id,{label:ev.target.value})} placeholder="e.g. Freight, Interest, Discount" style={{...inp,width:W(mobile?150:210),textAlign:'left'}}/></div></td>
      <td style={td()}>—</td><td style={td()}>—</td>
      <td style={td()}><input value={e.bAmount??''} onChange={ev=>editExtra(e.id,{bAmount:ev.target.value})} inputMode="text" placeholder={e.amount||'amount'} style={{...inp,width:W(80),fontWeight:700,color:col,...ed(e.bAmount!==''&&e.bAmount!=null)}}/></td>
      <td style={{...td(),...SEL}}>—</td><td style={td()}>—</td>
      <td style={td()}><input value={e.amount} onChange={ev=>editExtra(e.id,{amount:ev.target.value})} inputMode="text" placeholder="amount" style={{...inp,width:W(80),fontWeight:700,color:col}}/></td>
      <td style={td('left')}>
        <div style={{display:'flex',flexDirection:'column',gap:3,alignItems:'flex-start'}}>
          {gap!==0?<div style={{display:'flex',alignItems:'center',gap:5}}><b style={{color:dcol(gap)}}>{sgn(gap)}</b>{miniBtn("← Take seller's",()=>editExtra(e.id,{bAmount:''}))}</div>:<Badge v="✓ Same both sides" color="green"/>}
          <div style={{display:'flex',alignItems:'center',gap:4}}>
            <select value={e.sign} onChange={ev=>editExtra(e.id,{sign:ev.target.value})} style={selSt}>
              <option value="plus">+ I owe more</option><option value="minus">− I owe less</option></select>{xbtn(()=>setExtras(p=>p.filter(x=>x.id!==e.id)))}</div>
        </div>
      </td>
      {balCells(b)}
    </tr>;
  };

  // ═════════════════════════════ REVIEW STEP ═════════════════════════════════
  if(step==='review'){
    const effect=bookChange;
    const secT=t=><div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:6}}>{t}</div>;
    const rowL=(l,r,c)=><div style={{display:'flex',justifyContent:'space-between',gap:10,padding:'5px 0',borderBottom:`1px solid ${C.bdr}`,fontSize:12,flexWrap:'wrap'}}><span style={{color:C.txt}}>{l}</span><span style={{fontWeight:700,color:c}}>{r}</span></div>;
    return <Modal title={'Review & post — '+party.name} onClose={onClose} width={820}>
      <TC/>
      <div style={{padding:'8px 12px',borderRadius:8,background:C.amberSoft,color:C.amber,fontSize:12,fontWeight:600,marginBottom:12}}>
        Nothing has been changed yet. Posting edits your books as listed below — check it once, then post.
      </div>
      {plan.count===0&&<div style={{padding:16,textAlign:'center',color:C.sub,fontSize:13}}>Nothing to post — you haven't edited any of your figures or added any entries.</div>}
      {plan.fix.length>0&&<div style={{marginBottom:14}}>
        {secT('Correct my existing bill lines ('+plan.fix.length+')')}
        <div style={{overflowX:'auto'}}><table style={{width:'100%',borderCollapse:'collapse'}}>
          <thead><tr><th style={th('left')}>Bill</th><th style={th('left')}>Item</th><th style={th()}>Was</th><th style={th()}>Becomes</th><th style={th()}>Balance Δ</th><th style={th()}>Stock</th></tr></thead>
          <tbody>{plan.fix.map((f,i)=>{
            const stk=f.type==='item'&&f.received&&f.itemId&&f.nQty!==f.oldQty?f.nQty-f.oldQty:0;
            return <tr key={i} style={{borderBottom:`1px solid ${C.bdr}`}}>
              <td style={td('left')}>{fmtD(f.date)}</td><td style={td('left')}>{f.name}</td>
              <td style={td()}>{f.type==='item'?f.oldQty+' × ₹'+f.oldRate+' = '+fmt(f.oldAmt):fmt(f.oldAmt)}</td>
              <td style={{...td(),fontWeight:700}}>{f.type==='item'?f.nQty+' × ₹'+f.nRate+' = '+fmt(f.nAmt):fmt(f.nAmt)}</td>
              <td style={{...td(),color:dcol(f.delta),fontWeight:700}}>{sgn(f.delta)}</td>
              <td style={{...td(),color:stk?C.blue:C.muted}}>{stk?(stk>0?'+':'')+stk:'—'}</td>
            </tr>;})}</tbody>
        </table></div>
      </div>}
      {plan.payFixes.length>0&&<div style={{marginBottom:14}}>
        {secT('Correct my payment records ('+plan.payFixes.length+') — also updates the bank/cash entry')}
        {plan.payFixes.map((f,i)=><div key={i}>{rowL(fmtD(f.date)+' · '+f.desc+' · '+fmt(f.oldAmt)+' → '+fmt(f.newAmt),sgn(f.delta),dcol(f.delta))}</div>)}
      </div>}
      {(plan.adj.length+plan.payAdjs.length)>0&&<div style={{marginBottom:14}}>
        {secT('Adjustment entries ('+(plan.adj.length+plan.payAdjs.length)+') — one per bill; payments get a simple entry, cash & bank books untouched; originals stay as they are')}
        {[...plan.adj,...plan.payAdjs].map((a,i)=><div key={i}>{rowL(a.name,sgn(a.amount),dcol(a.amount))}
          {a.lines&&a.lines.length>0&&<div style={{fontSize:11,color:C.sub,padding:'2px 0 4px 14px'}}>{a.lines.map((x,j)=><div key={j}>{x.name}: <b style={{color:dcol(x.amount)}}>{sgn(x.amount)}</b></div>)}</div>}</div>)}
      </div>}
      {plan.miss.length>0&&<div style={{marginBottom:14}}>
        {secT('Missed items added to my books as new purchases ('+plan.miss.length+')')}
        {plan.miss.map((m,i)=><div key={i}>{rowL(<>{fmtD(m.date)} · {m.name} · {m.qty} × ₹{m.rate}<span style={{color:m.receive&&m.itemId?C.blue:C.muted,marginLeft:8}}>{m.receive?(m.itemId?'stock '+(m.qty>0?'+':'')+m.qty:'received · not a catalogue item, no stock change'):'not received yet (shows as a pending purchase)'}</span>{m.amount!==m.sellerAmt&&<span style={{color:C.amber,marginLeft:8}}>seller has {fmt(m.sellerAmt)}</span>}</>,sgn(m.amount),C.red)}</div>)}
      </div>}
      {plan.ext.length>0&&<div style={{marginBottom:14}}>
        {secT('Entries added to my books ('+plan.ext.length+') — charges, credits, payments, write-offs, opening-balance adjustments · ledger entries only, no bank/cash movement')}
        {plan.ext.map((e,i)=><div key={i}>{rowL(<>{fmtD(e.date)} · {e.kind==='writeoff'?'✂ write-off — ':e.kind==='opening'?'📅 opening balance — ':''}{e.label}{e.kind!=='writeoff'&&e.signed!==e.sellerSigned&&<span style={{color:C.amber,marginLeft:8}}>seller has {fmt(Math.abs(e.sellerSigned))}</span>}</>,sgn(e.signed),dcol(e.signed))}</div>)}
      </div>}
      <div style={{display:'flex',justifyContent:'space-between',padding:'10px 12px',borderRadius:8,background:'#F6F8FA',fontSize:13,fontWeight:700,marginBottom:8}}>
        <span>Net change to what you owe {party.name}</span><span style={{color:dcol(effect)}}>{effect===0?'₹0':sgn(effect)}</span></div>
      <div style={{display:'flex',justifyContent:'space-between',fontSize:12,color:C.sub,marginBottom:14,flexWrap:'wrap',gap:6}}>
        <span>Balance {fmt(closingBalance)} → <b style={{color:C.txt}}>{balTxt(ourAdjusted)}</b></span>
        {sc!=null&&<span>Seller says {balTxt(sc)} · remaining difference <b style={{color:diff===0?C.green:C.red}}>{diff===0?'none ✓':sgn(diff)}</b></span>}</div>
      <div style={{display:'flex',gap:8,justifyContent:'flex-end'}}>
        <Btn onClick={()=>setStep('work')} variant="secondary">← Back</Btn>
        {plan.count>0
          ?<Btn onClick={doPost} variant="success" disabled={posting}>✓ Post to books</Btn>
          :<Btn onClick={finishWithoutPosting} variant="success">Save & finish</Btn>}
      </div>
    </Modal>;
  }

  // ═════════════════════════════ WORKING STEP ════════════════════════════════
  const diffColor=shownDiff===0?C.green:C.red;
  const shown=walk.items.filter(showItem);
  const openGap=r2((so!=null?so:openingBalance)-openingBalance);
  const undoModal=undoPlan?<Modal title={'Undo the reconciliation posted '+fmtD((lastPosted.postedAt||'').slice(0,10))} onClose={()=>setUndoPlan(null)} width={720}>
    <div style={{fontSize:12,color:C.sub,marginBottom:10}}>This puts your books back exactly as they were before that post — nothing else is touched. Your reconciliation returns as a draft with all the figures you typed, so you can redo it.</div>
    {undoPlan.problems.length>0&&<div style={{padding:'8px 12px',borderRadius:8,background:C.redSoft,color:C.red,fontSize:12,marginBottom:10}}>
      <b>Can't undo automatically — nothing has been changed.</b>
      {undoPlan.problems.map((x,i)=><div key={i}>• {x}</div>)}</div>}
    {undoPlan.nothing&&<div style={{padding:12,color:C.sub,fontSize:13}}>That post didn't change anything in your books.</div>}
    {undoPlan.lineRestores.length>0&&<div style={{marginBottom:10}}>
      <div style={{fontSize:12,fontWeight:700,marginBottom:4}}>Bill lines put back ({undoPlan.lineRestores.length})</div>
      {undoPlan.lineRestores.map((x,i)=><div key={i} style={{fontSize:12,padding:'3px 0',borderBottom:`1px solid ${C.bdr}`}}>{fmtD(x.date)} · {x.name}: {x.was} → <b>{x.becomes}</b></div>)}</div>}
    {undoPlan.payRestores.length>0&&<div style={{marginBottom:10}}>
      <div style={{fontSize:12,fontWeight:700,marginBottom:4}}>Payments put back ({undoPlan.payRestores.length}) — with their bank/cash entries</div>
      {undoPlan.payRestores.map((x,i)=><div key={i} style={{fontSize:12,padding:'3px 0',borderBottom:`1px solid ${C.bdr}`}}>{fmtD(x.date)}: {fmt(x.was)} → <b>{fmt(x.becomes)}</b></div>)}</div>}
    {undoPlan.removed.length>0&&<div style={{marginBottom:10}}>
      <div style={{fontSize:12,fontWeight:700,marginBottom:4}}>Entries removed ({undoPlan.removed.length}) — everything the post added</div>
      {undoPlan.removed.map((x,i)=><div key={i} style={{fontSize:12,padding:'3px 0',borderBottom:`1px solid ${C.bdr}`,display:'flex',justifyContent:'space-between'}}><span>{fmtD(x.date)} · {x.name}</span><b>{sgn(x.total)}</b></div>)}</div>}
    {undoPlan.stockMoves.length>0&&<div style={{marginBottom:10,fontSize:12}}>
      <b>Stock put back:</b> {undoPlan.stockMoves.map(m=>m.name+' '+(m.delta>0?'+':'')+m.delta).join(' · ')}</div>}
    <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:12}}>
      <Btn onClick={()=>setUndoPlan(null)} variant="secondary">Cancel</Btn>
      <Btn onClick={doUndo} variant="danger" disabled={undoPlan.problems.length>0||undoPlan.nothing}>↶ Undo that post</Btn>
    </div>
  </Modal>:null;
  return <><Modal title={'Reconcile with '+party.name} onClose={onClose} width={1240} full={full}>
    <TC/>
    <div style={{padding:'7px 12px',borderRadius:8,background:C.greenSoft||'#EAF7EE',color:C.green,fontSize:12,fontWeight:600,marginBottom:8}}>
      🔒 Nothing in your books changes while you work here. Everything is a draft until you press <b>Review & post</b>.
    </div>
    {postedCount>0&&<div style={{padding:'7px 12px',borderRadius:8,background:C.amberSoft,color:C.amber,fontSize:12,fontWeight:600,marginBottom:8,display:'flex',alignItems:'center',gap:10,flexWrap:'wrap'}}>
      <span>↶ A reconciliation was posted on {fmtD((lastPosted.postedAt||'').slice(0,10))} ({postedCount} change{postedCount===1?'':'s'} went into your books). Made a mess?</span>
      {miniBtn('Undo that post…',openUndo,C.red)}
    </div>}
    <div style={{fontSize:12,color:C.sub,marginBottom:10}}>
      Period: <b style={{color:C.txt}}>{from?fmtD(from):'Beginning'} → {to?fmtD(to):'Today'}</b>
      {' · '}<b>Left: your books</b> (edit any qty / rate / amount) · <b>right: the seller's</b> (type only where it differs — blank means "same as I recorded"). <b>← Take seller's</b> copies their figure into your books so that mismatch is resolved; only unresolved ones stay red.
      {existing&&<span style={{marginLeft:8,color:C.blue,fontWeight:600}}>↺ Resumed your saved draft</span>}
      {seed&&<span style={{marginLeft:8,color:C.blue,fontWeight:600}}>↺ Continued from your last reconciliation ({fmtD((seed.postedAt||'').slice(0,10))}) — the seller's figures are back; corrections you posted are already in your books</span>}
      {lastPosted&&<span style={{marginLeft:8,color:C.muted}}>Last reconciled {fmtD((lastPosted.postedAt||'').slice(0,10))}{lastPosted.summary?.difference!=null?' · difference then '+fmt(Math.abs(lastPosted.summary.difference)):''}</span>}
    </div>

    <div style={{display:'grid',gridTemplateColumns:mobile?'1fr 1fr':'repeat(4,1fr)',gap:10,marginBottom:12}}>
      <div style={{padding:'8px 12px',borderRadius:8,border:`1px solid ${C.bdr}`,background:C.surf}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>My total outstanding</div>
        <div style={{fontSize:18,fontWeight:800,color:C.txt}}>{balTxt(ourAdjusted)}</div>
        <div style={{fontSize:10,fontWeight:600,color:bookChange===0?C.muted:dcol(bookChange)}}>{bookChange===0?'no changes yet · recorded '+balTxt(closingBalance):'recorded '+balTxt(closingBalance)+' · '+sgn(bookChange)+' from my edits'}</div></div>
      <div style={{padding:'8px 12px',borderRadius:8,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
        <div style={{fontSize:10,fontWeight:700,color:C.blue,textTransform:'uppercase'}}>Seller's closing balance ★</div>
        <input value={sellerClosing} onChange={e=>setSellerClosing(e.target.value)} inputMode="text" placeholder="From their statement"
          style={{...inp,width:'100%',textAlign:'left',fontSize:15,fontWeight:700,marginTop:2}}/></div>
      <div style={{padding:'8px 12px',borderRadius:8,border:`1px solid ${C.bdr}`,background:C.surf}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>Seller's figures add up to</div>
        <div style={{fontSize:18,fontWeight:800,color:C.txt}}>{balTxt(sellerCalc)}</div>
        <div style={{fontSize:10,color:unexplained?C.red:C.muted}}>{unexplained==null?'enter their closing balance to compare':unexplained===0?'✓ matches their statement':'statement differs by '+sgn(unexplained)+' — something is still missing'}</div></div>
      <div style={{padding:'8px 12px',borderRadius:8,border:`1.5px solid ${diffColor}`,background:'#fff'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>{sc!=null?'Difference (their statement − mine)':'Difference (seller\'s figures − mine)'}</div>
        <div style={{fontSize:18,fontWeight:800,color:diffColor}}>{shownDiff===0?'✓ Reconciled':sgn(shownDiff)}</div>
        <div style={{fontSize:10,color:C.muted}}>{mismTotal} unresolved mismatch{mismTotal===1?'':'es'}{sc==null?' · enter their closing balance to compare with their statement':''}</div></div>
    </div>

    <div style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center',marginBottom:8}}>
      {[['all','All'],['attention','Unresolved mismatches'],['discuss','To discuss ('+(discussLines.length+discussPays.length+addedAll)+')'],['edited','My edits'],['todo','Not fully checked']].map(([k,l])=>
        <button key={k} onClick={()=>setFilter(k)} style={{padding:'3px 10px',borderRadius:14,border:`1px solid ${filter===k?C.blue:C.bdr}`,background:filter===k?C.blueSoft:'#fff',color:filter===k?C.blue:C.sub,fontSize:11,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>{l}</button>)}
      {miniBtn(full?'🗗 Exit full screen':'⛶ Full screen',()=>setFull(f=>!f),C.sub)}
      <Btn onClick={markAllBills} size="sm" variant="secondary">✓ All bills match</Btn>
      {mismTotal>0&&<Btn onClick={acceptAll} size="sm" variant="secondary">Take all seller figures</Btn>}
      <span style={{flex:1}}/>
      <span style={{fontSize:11,color:C.sub}}>Not on any of my bills:</span>
      {miniBtn('+ Missed item',()=>addMissed(''))}
      {miniBtn('+ Charge / credit',()=>addExtra('',undefined,'', 'plus','charge'),C.amber)}
      {miniBtn('+ Payment',()=>addExtra('',undefined,'Payment','minus','payment'),C.green)}
      <span style={{width:1,height:16,background:C.bdr}}/>
      {miniBtn('📅 Opening balance on a date',addOpening,C.blue)}
      {miniBtn('✂ Write-off',()=>addWriteoff(),C.sub)}
    </div>

    <div style={{border:`1px solid ${C.bdr}`,borderRadius:10,overflow:'hidden',marginBottom:14,background:C.surf}}>
      <div style={{overflowX:'auto',maxHeight:mobile?undefined:(full?'calc(100vh - 420px)':'58vh'),overflowY:'auto'}}>
      <table style={{width:'100%',borderCollapse:'collapse',minWidth:full?0:1180,tableLayout:full?'fixed':'auto'}}>
        {full&&<colgroup>{[8.5,15,5,6,8,5,6,7.5,16,8.5,8.5,6].map((w,i)=><col key={i} style={{width:w+'%'}}/>)}</colgroup>}
        <thead style={{position:'sticky',top:0,zIndex:2}}>
          <tr>
            <th colSpan={5} style={{...th('left'),background:'#EEF2F6',textAlign:'center'}}>MY BOOKS (editable — staged until you post)</th>
            <th colSpan={4} style={{...th('left',SEL),background:C.blueSoft,color:C.blue,textAlign:'center'}}>SELLER'S BILL / STATEMENT (type here)</th>
            <th colSpan={3} style={{...th('left'),background:'#EEF2F6',textAlign:'center'}}>RUNNING BALANCE</th>
          </tr>
          <tr>
            <th style={th('left')}>Date</th><th style={th('left')}>Particulars (supplier's names)</th><th style={th()}>Qty</th><th style={th()}>Rate</th><th style={th()}>Amount</th>
            <th style={th('right',SEL)}>Qty</th><th style={th()}>Rate</th><th style={th()}>Amount</th><th style={th('left')}>Δ / action</th>
            <th style={th()}>Mine</th><th style={th('right',SEL)}>Seller's</th><th style={th()}>Gap</th>
          </tr>
        </thead>
        <tbody>
          {/* Opening balance — the seller's opening is typed right here */}
          <tr style={{background:'#F9FAFB',borderBottom:`1px solid ${C.bdr}`}}>
            <td style={td('left')}></td><td style={{...td('left'),fontWeight:700}}>Opening balance</td>
            <td colSpan={3}></td><td style={SEL} colSpan={3}></td>
            <td style={td('left')}>{so!=null&&openGap!==0&&<span style={{fontSize:10,color:C.amber,fontWeight:600}}>differs {sgn(openGap)}</span>}</td>
            <td style={{...td(),fontWeight:700}}>{fmt(openingBalance)}</td>
            <td style={{...td(),...SEL}}><input value={sellerOpening} onChange={e=>setSellerOpening(e.target.value)} inputMode="text" placeholder={String(openingBalance)} style={{...inp,width:W(84),fontWeight:700}}/></td>
            <td style={td()}>{openGap===0?'—':sgn(openGap)}</td>
          </tr>
          {shown.length===0&&<tr><td colSpan={COLS} style={{padding:14,textAlign:'center',color:C.sub,fontSize:12}}>{walk.items.length===0?'No bills or payments for this supplier in the selected period.':filter==='attention'?'🎉 No unresolved mismatches.':'Nothing in this view.'}</td></tr>}
          {shown.map(it=>{
            // ── a bill: header, lines, inline adds, note, total ──────────────
            if(it.t==='bill'){
              const b=it.b,mc=billMismCount(b),ec=billEditCount(b),ok=!!billOk[b.key];
              const inM=missed.filter(m=>m.billKey===b.key),inX=extras.filter(e=>e.billKey===b.key);
              const recBillAmt=r2(b.lines.reduce((s,l)=>s+l.our,0));
              const bookBillAmt=r2(b.lines.reduce((s,l)=>s+calcs[l.key].bAmt,0)+inM.reduce((s,m)=>s+missedBk(m),0)+inX.reduce((s,e)=>s+extraBk(e),0));
              const sellerBillAmt=r2(b.lines.reduce((s,l)=>s+calcs[l.key].sAmt,0)+inM.reduce((s,m)=>s+missedAmt(m),0)+inX.reduce((s,e)=>s+extraSigned(e),0));
              const billGap=r2(sellerBillAmt-bookBillAmt),billChg=r2(bookBillAmt-recBillAmt);
              return <Fragment key={'b'+b.key}>
                <tr style={{background:(mc||billAddedGap(b))?C.redSoft:'#EEF6FF',borderTop:`2px solid ${C.bdr}`}}>
                  <td colSpan={COLS} style={{padding:'5px 8px'}}>
                    <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
                      <span style={{fontSize:12,fontWeight:800,color:C.txt}}>🧾 {fmtD(b.date)}</span>
                      <span style={{fontSize:11,color:C.sub}}>{b.ref}</span>
                      {b.hist&&<Badge v="pre-ERP · edits post as adjustment" color="gray"/>}
                      {!b.hist&&!b.received&&<Badge v="not received" color="amber"/>}
                      {ec>0&&<Badge v={'✎ '+ec+' edited'} color="amber"/>}
                      {mc>0&&<Badge v={mc+' mismatch'+(mc>1?'es':'')} color="red"/>}
                      <span style={{flex:1}}/>
                      <label style={{display:'flex',alignItems:'center',gap:4,fontSize:11,color:C.sub,cursor:'pointer'}}><input type="checkbox" checked={ok} onChange={e=>markBill(b,e.target.checked)}/> Bill matches</label>
                      {miniBtn('+ Missed item',()=>addMissed(b.key,b.date))}
                      {miniBtn('+ Charge',()=>addExtra(b.key,b.date,'','plus','charge'),C.amber)}
                      {miniBtn((noteMap[b.key]||'').trim()?'📝 Note ✓':'📝 Note',()=>setNoteOpen(p=>({...p,[b.key]:!p[b.key]})),C.sub)}
                    </div>
                  </td>
                </tr>
                {b.lines.filter(lineShown).map(lineRow)}
                {inM.filter(m=>filter!=='attention'||missedGap(m)!==0).map(m=>missedRow(m,false))}
                {inX.filter(e=>filter!=='attention'||extraGap(e)!==0).map(e=>extraRow(e,false))}
                <tr style={{background:'#F6F8FA',borderTop:`1px solid ${C.bdr}`}}>
                  <td style={td('left')}></td><td style={{...td('left'),fontWeight:700,color:C.sub}}>Bill total</td>
                  <td colSpan={2}></td><td style={{...td(),fontWeight:800}}>{fmt(bookBillAmt)}{chg(recBillAmt,billChg)}</td>
                  <td style={SEL} colSpan={2}></td><td style={{...td(),fontWeight:800}}>{fmt(sellerBillAmt)}</td>
                  <td style={td('left')}>{billGap!==0&&<b style={{fontSize:11,color:dcol(billGap)}}>{sgn(billGap)}</b>}</td>
                  {balCells(walk.B['T'+b.key],true)}
                </tr>
                {noteBox(b.key,'📝 Note on this bill (kept even if nothing changes)…')}
              </Fragment>;
            }
            // ── a payment ────────────────────────────────────────────────────
            if(it.t==='pay'){
              const p=it.p,pc=payCalcs[p.key],bal=walk.B['p'+p.key];
              return <Fragment key={'p'+p.key}>
                <tr style={{borderTop:`2px solid ${C.bdr}`,background:pc.mismatch?'#FFF8F8':pc.edited?'#FFFDF5':'#F6FFF6'}}>
                  <td style={{...td('left'),fontWeight:700}}>💸 {fmtD(p.date)}</td>
                  <td style={td('left')}>{p.desc}{p.hist&&<span style={{marginLeft:6}}><Badge v="pre-ERP" color="gray"/></span>} {noteToggle('p'+p.key)}</td>
                  <td style={td()}>—</td><td style={td()}>—</td>
                  <td style={td()}><div style={{display:'inline-flex',alignItems:'center',gap:3}}><span style={{color:C.green,fontWeight:700}}>−</span><input value={payBk[p.key]??''} onChange={e=>setPayBk(x=>({...x,[p.key]:e.target.value}))} inputMode="text" placeholder={String(p.amount)} style={{...inp,width:W(80),color:C.green,fontWeight:700,...ed(pc.edited)}}/></div>
                    {pc.edited&&<div style={{fontSize:10,fontWeight:600,color:dcol(pc.balDelta)}}>was {fmt(p.amount)} · {sgn(pc.balDelta)}</div>}</td>
                  <td style={{...td(),...SEL}}>—</td><td style={td()}>—</td>
                  <td style={td()}><input value={payChk[p.key]??''} onChange={e=>setPayChk(x=>({...x,[p.key]:e.target.value}))} inputMode="text" placeholder={String(p.amount)} style={{...inp,width:W(80)}}/></td>
                  <td style={td('left')}>
                    <div style={{display:'flex',flexDirection:'column',gap:3,alignItems:'flex-start'}}>
                      {pc.mismatch?<div style={{display:'flex',alignItems:'center',gap:5}}><b style={{color:dcol(pc.delta)}}>{sgn(pc.delta)}</b>{miniBtn("← Take seller's",()=>takePay(p))}</div>:(pc.checked?<Badge v="✓ Match" color="green"/>:<Badge v="Not checked" color="gray"/>)}
                      {!pc.mismatch&&pc.orig!==0&&<div style={{fontSize:10,fontWeight:700,color:C.amber}}>✓ corrected on my books · seller {fmt(pc.sAmt)} vs {fmt(pc.ref)} {pc.wasCorrected?'before correction':'recorded'}</div>}
                      {(pc.edited||pc.orig!==0||pc.flag)&&!pc.mismatch&&miniBtn(pc.flag?'💬 Flagged to discuss':'💬 Flag to discuss',()=>setFlags(x=>({...x,['p'+p.key]:!x['p'+p.key]})),pc.flag?C.amber:C.sub)}
                      {pc.edited&&<div style={{display:'flex',alignItems:'center',gap:5,flexWrap:'wrap'}}>
                        {miniBtn('↺ Undo my edit',()=>revertPay(p),C.sub)}
                        <span style={{fontSize:10,color:C.muted}}>posts as a simple adjustment entry — cash/bank untouched</span>
                      </div>}
                    </div>
                  </td>
                  {balCells(bal)}
                </tr>
                {noteBox('p'+p.key,'📝 Note on this payment…')}
              </Fragment>;
            }
            // ── an entry added here, on its own date ─────────────────────────
            return it.t==='freeM'?missedRow(it.m,true):extraRow(it.e,true);
          })}
          {/* Closing */}
          <tr style={{background:'#EEF2F6',borderTop:`2px solid ${C.txt}`}}>
            <td style={td('left')}></td><td style={{...td('left'),fontWeight:800}}>Closing balance</td>
            <td colSpan={3}></td><td colSpan={3} style={SEL}></td><td style={td('left')}></td>
            {balCells({rec:walk.recEnd,our:walk.ourEnd,sel:walk.selEnd},true)}
          </tr>
        </tbody>
      </table></div>
      <div style={{padding:'6px 12px',fontSize:11,color:C.muted,borderTop:`1px solid ${C.bdr}`}}>
        {nChecked} of {allLines.length} lines checked · {discussLines.length+discussPays.length+addedAll} to discuss with the seller ({correctedCount} already corrected on my books) · {mismTotal} still unresolved · {plan.count} change{plan.count===1?'':'s'} staged for posting
        {walkGap!==0&&<span style={{color:C.amber,marginLeft:8}}>⚠ The bills and payments above add up to {fmt(walk.recEnd)}, but your ledger closing balance is {fmt(closingBalance)} (difference {sgn(walkGap)} — usually an opening-balance carry-over or an entry outside this period).</span>}
      </div>
    </div>
    <datalist id="recon-item-names">{itemNames.map(n=><option key={n} value={n}/>)}</datalist>
    <datalist id="recon-extra-names">{extraNames.map(n=><option key={n} value={n}/>)}</datalist>

    {/* Difference & settlement */}
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:10,background:C.surf,padding:'12px 14px',marginBottom:14}}>
      <div style={{fontSize:13,fontWeight:700,color:C.txt,marginBottom:8}}>Difference & final settlement</div>
      <div style={{display:'grid',gridTemplateColumns:mobile?'1fr':'1fr 1fr',gap:16}}>
        <div>
          <table style={{width:'100%',borderCollapse:'collapse'}}><tbody>
            {[
              ['My recorded closing balance',balTxt(closingBalance),C.txt,false],
              ['± Edits to my qty / rate / amounts',bookLines===0?'₹0':sgn(bookLines),dcol(bookLines),false],
              ['± Edits to my payments',bookPay===0?'₹0':sgn(bookPay),dcol(bookPay),false],
              ['+ Missed items added (my figure)',missedBkTot===0?'₹0':sgn(missedBkTot),C.txt,false],
              ['± Charges / credits / payments added (my figure)',extrasBkTot===0?'₹0':sgn(extrasBkTot),C.txt,false],
              ['= My total outstanding after changes',balTxt(ourAdjusted),C.blue,true],
              ["Seller's closing balance (statement)",sc==null?'— enter above —':balTxt(sc),C.txt,true],
              ['Difference ('+(sc!=null?'their statement':'seller\'s figures')+' − mine)',shownDiff===0?'₹0  ✓ reconciled':sgn(shownDiff),diffColor,true],
            ].map(([l,v,c,b],i)=><tr key={i} style={{borderTop:b?`1px solid ${C.bdr}`:'none'}}>
              <td style={{padding:'3px 0',fontSize:12,color:C.sub,fontWeight:b?700:400}}>{l}</td>
              <td style={{padding:'3px 0',fontSize:13,textAlign:'right',color:c,fontWeight:b?800:600,fontVariantNumeric:'tabular-nums'}}>{v}</td></tr>)}
          </tbody></table>
          {brkRows.length>0&&<div style={{margin:'12px 0 0',padding:'8px 10px',borderRadius:8,background:'#F9FAFB',border:`1px solid ${C.bdr}`,overflowX:'auto'}}>
            <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',marginBottom:4}}>Where the difference comes from (+ = I owe more)</div>
            <table style={{width:'100%',borderCollapse:'collapse',minWidth:420}}>
              <thead><tr>{['Source',"Seller vs my original record",'I corrected on my books','Still different'].map((hd,i)=><th key={i} style={{...th(i?'right':'left'),fontSize:9,background:'transparent'}}>{hd}</th>)}</tr></thead>
              <tbody>
                {brkRows.map((x,i)=><tr key={i} style={{borderTop:`1px solid ${C.bdr}`}}>
                  <td style={td('left')}>{x.label}</td>
                  <td style={{...td(),color:dcol(x.found)}}>{x.found===0?'—':sgn(x.found)}</td>
                  <td style={{...td(),color:dcol(x.corrected)}}>{x.corrected===0?'—':sgn(x.corrected)}</td>
                  <td style={{...td(),fontWeight:700,color:x.open===0?C.muted:dcol(x.open)}}>{x.open===0?'—':sgn(x.open)}</td></tr>)}
                {sc!=null&&unexplained!==0&&<tr style={{borderTop:`1px solid ${C.bdr}`}}>
                  <td style={{...td('left'),color:C.red}}>Not captured above — their statement still differs</td><td style={td()}>—</td><td style={td()}>—</td>
                  <td style={{...td(),fontWeight:700,color:C.red}}>{sgn(unexplained)}</td></tr>}
                <tr style={{borderTop:`2px solid ${C.txt}`}}>
                  <td style={{...td('left'),fontWeight:800}}>Total</td>
                  <td style={{...td(),fontWeight:800,color:dcol(brkTot.found)}}>{brkTot.found===0?'₹0':sgn(brkTot.found)}</td>
                  <td style={{...td(),fontWeight:800,color:dcol(brkTot.corrected)}}>{brkTot.corrected===0?'₹0':sgn(brkTot.corrected)}</td>
                  <td style={{...td(),fontWeight:800,color:shownDiff===0?C.green:C.red}}>{shownDiff===0?'₹0':sgn(shownDiff)}</td></tr>
              </tbody></table>
          </div>}
          {shownDiff!==0&&<div style={{marginTop:8}}>{miniBtn('✂ Write off the '+fmt(Math.abs(shownDiff))+' difference on my side',()=>addWriteoff(shownDiff),C.sub)}
            <div style={{fontSize:10,color:C.muted,marginTop:3}}>Adds a books-only entry that moves my balance to the seller's. Staged like everything else — nothing posts until Review & post.</div></div>}
        </div>
        <div>
          <div style={{padding:'12px 14px',borderRadius:10,background:C.blueSoft,border:`1px solid ${C.blue}`}}>
            <div style={{fontSize:11,fontWeight:700,color:C.blue,textTransform:'uppercase',marginBottom:6}}>Final settlement</div>
            <div style={{display:'flex',gap:14,flexWrap:'wrap',fontSize:12,marginBottom:6}}>
              <label style={{display:'flex',alignItems:'center',gap:5,cursor:'pointer'}}><input type="radio" checked={settleBasis==='ours'} onChange={()=>setSettleBasis('ours')}/> On my adjusted balance</label>
              <label style={{display:'flex',alignItems:'center',gap:5,cursor:sc==null?'not-allowed':'pointer',opacity:sc==null?.5:1}}><input type="radio" disabled={sc==null} checked={settleBasis==='seller'} onChange={()=>setSettleBasis('seller')}/> On the seller's balance (I accept it)</label>
            </div>
            <div style={{fontSize:22,fontWeight:800,color:settleAmt>0?C.red:C.green}}>
              {settleAmt>0?'Pay '+party.name+' '+fmt(settleAmt):settleAmt<0?party.name+' owes you '+fmt(Math.abs(settleAmt)):'Nothing to pay — fully settled'}
            </div>
            {settleBasis==='ours'&&diff!=null&&diff!==0&&<div style={{fontSize:11,color:C.sub,marginTop:4}}>The {fmt(Math.abs(diff))} difference stays open with the seller until they confirm.</div>}
          </div>
          <div style={{marginTop:10}}>
            <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>General notes (kept with this reconciliation, added to the message to the seller)</label>
            <textarea value={notes} onChange={e=>setNotes(e.target.value)} rows={2} style={{width:'100%',marginTop:3,padding:'6px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit',boxSizing:'border-box',resize:'vertical'}}/>
          </div>
        </div>
      </div>
    </div>

    <div style={{display:'flex',gap:8,justifyContent:'space-between',flexWrap:'wrap',position:'sticky',bottom:0,background:'#fff',padding:'10px 0 2px',borderTop:`1px solid ${C.bdr}`}}>
      <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
        <Btn onClick={sendNote} variant="secondary" icon="📲">Note to seller</Btn>
        <Btn onClick={()=>setShowReport(true)} variant="secondary" icon="📄">Report</Btn>
        <Btn onClick={clearAll} variant="ghost">Start over</Btn>
      </div>
      <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
        <span style={{fontSize:11,color:C.muted}}>{plan.count>0?plan.count+' change'+(plan.count===1?'':'s')+' staged — not posted yet':'Draft autosaved'}</span>
        <Btn onClick={onClose} variant="secondary">Save draft & close</Btn>
        <Btn onClick={goReview} variant="success">Review & post →</Btn>
      </div>
    </div>
  </Modal>{undoModal}{showReport&&<ReconReportModal report={buildReport('draft')} onClose={()=>setShowReport(false)}/>}</>;
}

// ── Reconciliation report ─────────────────────────────────────────────────────
// A saved reconciliation (posted, undone or draft-in-progress) shown as a report.
// Newer records carry a full snapshot (rec.report); older ones fall back to what
// the books themselves record about the post.
function reconFallbackReport(rec){
  const r2=n=>Math.round((Number(n)||0)*100)/100;
  const sm=rec.summary||{};
  const entries=state.purchases.filter(p=>p.reconId===rec.id).map(p=>({kind:(p.source||'').replace('reconciliation-','')||'entry',date:p.date,
    name:(p.items&&p.items[0]&&p.items[0].supplierName)||'entry',amount:r2(p.total),lines:p.reconDetail||[]}));
  const fixes=[];
  state.purchases.forEach(p=>(p.reconFixes||[]).filter(f=>f.reconId===rec.id).forEach(f=>f.changes.forEach(c=>fixes.push({date:p.date,name:c.name,
    was:c.oldQty!=null?(c.oldQty+' × ₹'+c.oldRate+' = '+fmt(c.oldAmt)):fmt(c.oldAmt),becomes:c.newQty!=null?(c.newQty+' × ₹'+c.newRate+' = '+fmt(c.newAmt)):fmt(c.newAmt),delta:r2((c.newAmt||0)-(c.oldAmt||0))}))));
  return{v:0,at:rec.postedAt||rec.updatedAt,status:rec.status,party:{id:rec.partyId,name:rec.partyName},period:{from:rec.from||'',to:rec.to||''},
    balances:{ourRecorded:sm.ourClosing,ourAdjusted:sm.ourAdjusted,sellerFigures:sm.sellerCalc,statement:sm.sellerClosing,difference:sm.difference!=null?sm.difference:sm.stillDifferent,differenceBasis:sm.sellerClosing!=null?'statement':'figures',settleAmt:sm.settleAmt},
    breakdown:[],rows:[],entries,fixes,notes:rec.notes||'',counts:{},legacy:true};
}

function ReconReportModal({report,onClose}){
  const mobile=useIsMobile();
  const[full,setFull]=useState(false);
  const ref=useRef(null);
  const sgn=n=>(n>0?'+ ':n<0?'− ':'')+fmt(Math.abs(n));
  const dcol=n=>n>0?C.red:n<0?C.green:C.muted;
  const bl=report.balances||{};
  const balTxt=n=>n==null?'—':fmt(Math.abs(n))+(n<0?' (advance)':'');
  const th=(al='right')=>({padding:full?'4px 3px':'5px 6px',fontSize:full?9:10,fontWeight:700,color:C.sub,textTransform:'uppercase',textAlign:al,borderBottom:`1px solid ${C.bdr}`,background:'#F6F8FA',whiteSpace:full?'normal':'nowrap'});
  const td=(al='right',x)=>({padding:full?'3px 3px':'3px 6px',fontSize:full?10.5:11,textAlign:al,fontVariantNumeric:'tabular-nums',borderBottom:'1px solid #E5E7EB',whiteSpace:al==='left'?'normal':'nowrap',...x});
  const tone=t=>t==='red'?C.red:t==='green'?C.green:t==='amber'?C.amber:C.muted;
  const f=v=>v==null?'—':fmt(v);
  const rq=v=>v==null?'—':String(v);
  const statusTxt=report.status==='posted'?'Posted to books':report.status==='undone'?'Post undone':report.status==='draft'?'Draft (not posted)':report.status;
  const print=()=>{
    const w=window.open('','_blank');
    if(!w)return;
    w.document.write('<html><head><title>Reconciliation — '+String(report.party.name).replace(/</g,'&lt;')+'</title><style>body{font-family:Arial,sans-serif;font-size:11px;padding:14px;color:#111}table{border-collapse:collapse;width:100%;margin-bottom:10px}h2,h3{margin:8px 0 4px}@page{size:landscape;margin:10mm}</style></head><body>'+ref.current.innerHTML+'</body></html>');
    w.document.close();w.focus();setTimeout(()=>w.print(),300);
  };
  const card=(label,val,sub,color)=><div style={{padding:'8px 12px',borderRadius:8,border:`1px solid ${C.bdr}`,background:C.surf}}>
    <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>{label}</div>
    <div style={{fontSize:17,fontWeight:800,color:color||C.txt}}>{val}</div>
    {sub&&<div style={{fontSize:10,color:C.muted}}>{sub}</div>}</div>;
  const balC=b=>b?<><td style={td('right',{fontWeight:700})}>{f(b.our)}</td><td style={td('right',{fontWeight:700,borderLeft:`2px solid ${C.blue}`})}>{f(b.sel)}</td><td style={td('right',{color:dcol(b.sel-b.our)})}>{b.sel-b.our===0?'—':sgn(Math.round((b.sel-b.our)*100)/100)}</td></>:<><td style={td()}></td><td style={td()}></td><td style={td()}></td></>;
  return <Modal title={'Reconciliation report — '+report.party.name} onClose={onClose} width={1240} full={full}>
    <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginBottom:10,flexWrap:'wrap'}}>
      <Btn onClick={()=>setFull(x=>!x)} variant="secondary" size="sm">{full?'🗗 Exit full screen':'⛶ Full screen'}</Btn>
      <Btn onClick={print} variant="secondary" size="sm" icon="🖨">Print / PDF</Btn>
    </div>
    <div ref={ref}>
      <h2 style={{margin:'0 0 2px',fontSize:16}}>Supplier reconciliation — {report.party.name}</h2>
      <div style={{fontSize:12,color:C.sub,marginBottom:10}}>
        Period {report.period.from?fmtD(report.period.from):'beginning'} → {report.period.to?fmtD(report.period.to):'today'} · <b>{statusTxt}</b>{report.at?' · '+fmtD(String(report.at).slice(0,10)):''}
        {report.legacy&&<div style={{color:C.amber,marginTop:2}}>This reconciliation was saved before full reports were kept, so only what it recorded in your books is shown.</div>}
      </div>
      <div style={{display:'grid',gridTemplateColumns:mobile?'1fr 1fr':'repeat(5,1fr)',gap:8,marginBottom:12}}>
        {card('My recorded closing',balTxt(bl.ourRecorded))}
        {card('My balance after changes',balTxt(bl.ourAdjusted),bl.ourRecorded!=null&&bl.ourAdjusted!=null?(bl.ourAdjusted-bl.ourRecorded===0?'no change':sgn(Math.round((bl.ourAdjusted-bl.ourRecorded)*100)/100)+' vs recorded'):'',C.blue)}
        {card("Seller's figures add up to",balTxt(bl.sellerFigures))}
        {card("Seller's statement",bl.statement==null?'not entered':balTxt(bl.statement))}
        {card(bl.differenceBasis==='statement'?'Difference (statement − mine)':'Difference (seller figures − mine)',bl.difference==null?'—':bl.difference===0?'✓ Reconciled':sgn(bl.difference),report.counts&&report.counts.unresolved!=null?report.counts.unresolved+' unresolved mismatch(es)':'',bl.difference===0?C.green:C.red)}
      </div>

      {(report.breakdown||[]).length>0&&<div style={{marginBottom:14}}>
        <h3 style={{fontSize:13}}>Where the difference came from (+ = I owe more)</h3>
        <table style={{width:'100%',borderCollapse:'collapse',maxWidth:760}}>
          <thead><tr><th style={th('left')}>Source</th><th style={th()}>Seller vs my original record</th><th style={th()}>Corrected on my books</th><th style={th()}>Still different</th></tr></thead>
          <tbody>
            {report.breakdown.map((x,i)=><tr key={i}><td style={td('left')}>{x.label}</td>
              <td style={td('right',{color:dcol(x.found)})}>{x.found===0?'—':sgn(x.found)}</td>
              <td style={td('right',{color:dcol(x.corrected)})}>{x.corrected===0?'—':sgn(x.corrected)}</td>
              <td style={td('right',{fontWeight:700,color:x.open===0?C.muted:dcol(x.open)})}>{x.open===0?'—':sgn(x.open)}</td></tr>)}
            {report.breakdownTotal&&<tr><td style={td('left',{fontWeight:800})}>Total</td>
              <td style={td('right',{fontWeight:800})}>{sgn(report.breakdownTotal.found)}</td><td style={td('right',{fontWeight:800})}>{sgn(report.breakdownTotal.corrected)}</td><td style={td('right',{fontWeight:800})}>{sgn(report.breakdownTotal.open)}</td></tr>}
          </tbody></table></div>}

      {((report.entries||[]).length>0||(report.fixes||[]).length>0)&&<div style={{marginBottom:14}}>
        <h3 style={{fontSize:13}}>What was changed in the books</h3>
        {(report.fixes||[]).length>0&&<table style={{width:'100%',borderCollapse:'collapse',marginBottom:8}}>
          <thead><tr><th style={th('left')}>Bill</th><th style={th('left')}>Line corrected</th><th style={th()}>Was</th><th style={th()}>Became</th><th style={th()}>Balance Δ</th></tr></thead>
          <tbody>{report.fixes.map((x,i)=><tr key={i}><td style={td('left')}>{fmtD(x.date)}</td><td style={td('left')}>{x.name}</td><td style={td()}>{x.was}</td><td style={td('right',{fontWeight:700})}>{x.becomes}</td><td style={td('right',{color:dcol(x.delta)})}>{sgn(x.delta)}</td></tr>)}</tbody></table>}
        {(report.entries||[]).length>0&&<table style={{width:'100%',borderCollapse:'collapse'}}>
          <thead><tr><th style={th('left')}>Date</th><th style={th('left')}>Entry added to the ledger</th><th style={th('left')}>Type</th><th style={th()}>Amount</th></tr></thead>
          <tbody>{report.entries.map((x,i)=><Fragment key={i}><tr><td style={td('left')}>{fmtD(x.date)}</td><td style={td('left',{fontWeight:600})}>{x.name}</td><td style={td('left',{color:C.sub})}>{x.kind}</td><td style={td('right',{fontWeight:700,color:dcol(x.amount)})}>{sgn(x.amount)}</td></tr>
            {(x.lines||[]).map((l,j)=><tr key={j}><td style={td()}></td><td colSpan={2} style={td('left',{color:C.sub,paddingLeft:18,fontSize:10})}>{l.name}</td><td style={td('right',{color:dcol(l.amount),fontSize:10})}>{sgn(l.amount)}</td></tr>)}</Fragment>)}</tbody></table>}
      </div>}

      {(report.rows||[]).length>0&&<div style={{marginBottom:14,overflowX:'auto'}}>
        <h3 style={{fontSize:13}}>Ledger — my books vs the seller's</h3>
        <table style={{width:'100%',borderCollapse:'collapse',minWidth:full?0:1180,tableLayout:full?'fixed':'auto'}}>
          {full&&<colgroup>{[7,15,4.5,5.5,7,4.5,5.5,7,14,8,8,8,6].map((w,i)=><col key={i} style={{width:w+'%'}}/>)}</colgroup>}
          <thead>
            <tr><th style={th('left')} colSpan={2}></th><th style={{...th(),textAlign:'center'}} colSpan={3}>As I had recorded</th><th style={{...th(),textAlign:'center',borderLeft:`2px solid ${C.blue}`}} colSpan={3}>Seller's</th><th style={{...th(),textAlign:'center'}} colSpan={2}>My books after</th><th style={{...th(),textAlign:'center'}} colSpan={3}>Running balance</th></tr>
            <tr><th style={th('left')}>Date</th><th style={th('left')}>Particulars (supplier's names)</th><th style={th()}>Qty</th><th style={th()}>Rate</th><th style={th()}>Amount</th>
              <th style={{...th(),borderLeft:`2px solid ${C.blue}`}}>Qty</th><th style={th()}>Rate</th><th style={th()}>Amount</th><th style={th('left')}>Outcome</th><th style={th()}>Amount</th><th style={th()}>Mine</th><th style={{...th(),borderLeft:`2px solid ${C.blue}`}}>Seller's</th><th style={th()}>Gap</th></tr>
          </thead>
          <tbody>
            {report.rows.map((r,i)=>{
              if(r.k==='bill')return <tr key={i} style={{background:'#EEF6FF'}}><td colSpan={13} style={td('left',{fontWeight:800})}>🧾 {fmtD(r.date)} · {r.ref}{r.hist?' · pre-ERP':''}{r.note&&<span style={{fontWeight:500,color:C.amber}}> — 📝 {r.note}</span>}</td></tr>;
              if(r.k==='line')return <Fragment key={i}><tr style={{background:r.tone==='red'?'#FFF8F8':r.tone==='amber'?'#FFFDF5':'transparent'}}>
                <td style={td()}></td><td style={td('left')}>{r.name}{r.oname&&r.oname.trim().toLowerCase()!==String(r.name).trim().toLowerCase()&&<div style={{fontSize:9,color:C.muted}}>my name: {r.oname}</div>}</td>
                <td style={td()}>{rq(r.rec.q)}</td><td style={td()}>{r.rec.r==null?'—':'₹'+r.rec.r}</td><td style={td()}>{f(r.rec.a)}</td>
                <td style={td('right',{borderLeft:`2px solid ${C.blue}`})}>{rq(r.sel.q)}</td><td style={td()}>{r.sel.r==null?'—':'₹'+r.sel.r}</td><td style={td()}>{f(r.sel.a)}</td>
                <td style={td('left',{color:tone(r.tone),fontWeight:600})}>{r.outcome}{r.wasCorrected&&<div style={{fontSize:9,fontWeight:400}}>was {fmt(r.ref)} before correction</div>}{r.flag&&<div style={{fontSize:9}}>💬 flagged</div>}</td>
                <td style={td('right',{fontWeight:600})}>{f(r.bk.a)}{r.item&&(r.bk.q!==r.rec.q||r.bk.r!==r.rec.r)&&<div style={{fontSize:9,color:C.muted}}>{r.bk.q} × ₹{r.bk.r}</div>}</td>
                {balC(r.bal)}</tr>
                {r.note&&<tr><td></td><td colSpan={12} style={td('left',{color:C.amber,fontSize:10})}>📝 {r.note}</td></tr>}</Fragment>;
              if(r.k==='added')return <tr key={i} style={{background:'#F3F9FF'}}><td style={td('left')}>{r.date?fmtD(r.date):''}</td>
                <td style={td('left')}><b>➕ {r.kind==='missed'?'Missed item':r.kind==='writeoff'?'Write-off':r.kind==='opening'?'Opening balance':r.kind==='payment'?'Payment':'Charge / credit'}:</b> {r.label}</td>
                <td style={td()}>—</td><td style={td()}>—</td><td style={td()}>—</td>
                <td style={td('right',{borderLeft:`2px solid ${C.blue}`})}>{rq(r.sel.q)}</td><td style={td()}>{r.sel.r==null?'—':'₹'+r.sel.r}</td><td style={td()}>{r.kind==='writeoff'?'—':f(r.sel.a)}</td>
                <td style={td('left',{color:r.kind==='writeoff'?C.sub:r.gap!==0?C.red:C.green})}>{r.kind==='writeoff'?'Written off (my books only)':r.gap!==0?'Differs by '+sgn(r.gap):'Added — both sides agree'}</td>
                <td style={td('right',{fontWeight:600})}>{f(r.bk.a)}</td>{balC(r.bal)}</tr>;
              if(r.k==='billTotal')return <tr key={i} style={{background:'#F6F8FA'}}><td style={td()}></td><td style={td('left',{fontWeight:700,color:C.sub})}>Bill total</td>
                <td style={td()}></td><td style={td()}></td><td style={td('right',{fontWeight:800})}>{f(r.rec)}</td>
                <td colSpan={2} style={td('right',{borderLeft:`2px solid ${C.blue}`})}></td><td style={td('right',{fontWeight:800})}>{f(r.sel)}</td><td style={td()}></td><td style={td('right',{fontWeight:800})}>{f(r.bk)}</td>{balC(r.bal)}</tr>;
              if(r.k==='adj')return <tr key={i} style={{background:'#FFFDF5'}}><td style={td()}></td><td colSpan={12} style={td('left',{color:C.amber,fontWeight:600})}>↳ One adjustment entry for this bill: {sgn(r.amount)}{(r.lines||[]).length>0&&<span style={{fontWeight:400,color:C.sub}}> ({r.lines.map(l=>l.name+' '+sgn(l.amount)).join(', ')})</span>}</td></tr>;
              if(r.k==='pay')return <Fragment key={i}><tr style={{background:r.tone==='red'?'#FFF8F8':'#F6FFF6',borderTop:`1px solid ${C.bdr}`}}><td style={td('left',{fontWeight:700})}>💸 {fmtD(r.date)}</td><td style={td('left')}>{r.desc}{r.hist&&' · pre-ERP'}</td>
                <td style={td()}>—</td><td style={td()}>—</td><td style={td()}>− {f(r.rec)}</td>
                <td style={td('right',{borderLeft:`2px solid ${C.blue}`})}>—</td><td style={td()}>—</td><td style={td()}>− {f(r.sel)}</td>
                <td style={td('left',{color:tone(r.tone),fontWeight:600})}>{r.outcome}</td><td style={td('right',{fontWeight:600})}>− {f(r.bk)}</td>{balC(r.bal)}</tr>
                {r.note&&<tr><td></td><td colSpan={12} style={td('left',{color:C.amber,fontSize:10})}>📝 {r.note}</td></tr>}</Fragment>;
              return null;
            })}
          </tbody></table></div>}

      {report.notes&&<div style={{marginBottom:10}}><h3 style={{fontSize:13}}>Notes</h3><div style={{fontSize:12,whiteSpace:'pre-wrap'}}>{report.notes}</div></div>}
      <div style={{fontSize:11,color:C.sub}}>
        {bl.settleAmt!=null&&<>Settlement ({bl.settleBasis==='seller'?"on the seller's balance":'on my adjusted balance'}): <b>{bl.settleAmt>0?'pay '+report.party.name+' '+fmt(bl.settleAmt):bl.settleAmt<0?report.party.name+' owes you '+fmt(Math.abs(bl.settleAmt)):'fully settled'}</b></>}
      </div>
    </div>
  </Modal>;
}

// All reconciliations for one supplier — drafts, posted and undone — each
// reopenable as a report (or resumable, for a draft).
function ReconHistoryModal({party,onClose,onResume,onView}){
  const recs=state.supplierReconciliations.filter(r=>r.partyId===party.id).slice().sort((a,b)=>String(b.postedAt||b.updatedAt||b.createdAt||'').localeCompare(String(a.postedAt||a.updatedAt||a.createdAt||'')));
  const sgn=n=>(n>0?'+ ':n<0?'− ':'')+fmt(Math.abs(n));
  return <Modal title={'Reconciliations — '+party.name} onClose={onClose} width={760}>
    {recs.length===0&&<div style={{padding:20,textAlign:'center',color:C.sub,fontSize:13}}>No reconciliations for this supplier yet. Press ⚖ Reconcile to start one.</div>}
    {recs.map(r=>{
      const sm=r.summary||{},rp=r.report;
      const diffV=rp?rp.balances.difference:(sm.difference!=null?sm.difference:sm.stillDifferent);
      const when=(r.postedAt||r.updatedAt||r.createdAt||'').slice(0,10);
      return <div key={r.id} style={{display:'flex',alignItems:'center',gap:10,padding:'10px 4px',borderBottom:`1px solid ${C.bdr}`,flexWrap:'wrap'}}>
        <Badge v={r.status==='posted'?'Posted':r.status==='undone'?'Undone':'Draft'} color={r.status==='posted'?'green':r.status==='undone'?'gray':'amber'}/>
        <div style={{flex:1,minWidth:200}}>
          <div style={{fontSize:13,fontWeight:700,color:C.txt}}>{r.from?fmtD(r.from):'Beginning'} → {r.to?fmtD(r.to):'Today'}</div>
          <div style={{fontSize:11,color:C.sub}}>{when?fmtD(when):''}{r.posted?' · '+((r.posted.fixed||0)+(r.posted.adjusted||0)+(r.posted.paymentsFixed||0)+(r.posted.paymentsAdjusted||0)+(r.posted.missed||0)+(r.posted.extras||0))+' change(s) posted':''}{diffV!=null?' · difference '+(diffV===0?'none ✓':sgn(diffV)):''}</div>
        </div>
        {r.status==='draft'
          ?<Btn onClick={onResume} size="sm" variant="primary">Continue</Btn>
          :<Btn onClick={()=>onView(r)} size="sm" variant="secondary" icon="📄">View report</Btn>}
      </div>;})}
  </Modal>;
}

export function PartyLedger({party,onClose}){
  const mobile=useIsMobile();
  // 'both'-type parties (buy from AND sell to us) get the single merged,
  // netted ledger above instead of this component's Customer/Supplier
  // toggle — branching here keeps every existing isSupplier-gated
  // calculation below completely unchanged for plain customer/supplier/
  // transporter parties (zero regression risk to the far more common case).
  if(party.type==='both') return <MergedPartyLedger party={party} onClose={onClose}/>;
  const isSupplier=party.type==='supplier';
  const isTransporterParty=party.type==='transporter';
  const PAGE=20;
  const[actPage,setActPage]=useState(0);
  const[histPage,setHistPage]=useState(0);
  const[viewSale,setViewSale]=useState(null);
  const[viewPurchase,setViewPurchase]=useState(null);
  const[showRepairModal,setShowRepairModal]=useState(false);
  // Profit/Margin tile drill-down (request #23) — opens a separate page
  // instead of cramming per-sale profit/interest figures onto this ledger.
  const[showProfit,setShowProfit]=useState(false);
  const[reconWin,setReconWin]=useState(null);
  const[reconHist,setReconHist]=useState(false);
  const[reconReport,setReconReport]=useState(null);
  const openReconcile=()=>{const w=buildExportWindow();setReconWin({openingBalance:w.openingBalance,closingBalance:w.closingBalance,from:exFrom,to:exTo});};
  const[exFrom,setExFrom]=useState('');
  const[exTo,setExTo]=useState(today());
  const{toast,TC}=useToast();
  const repairExps=useMemo(()=>state.repairExpenses.filter(r=>r.partyId===party.id),[party.id,state.repairExpenses.length]);
  const repairExpTotal=repairExps.reduce((s,r)=>s+(r.expenseAmount||0),0);

  const pmtDesc = p => p.notes || ((isSupplier||isTransporterParty?'Paid — ':'Received — ')+(ACC_MAP[p.account]?.short||p.account||'—'));

  const newSales=isSupplier
    // s.extraChargesTotal (loading/packing/octroi etc. billed by this same
    // supplier) is owed to them just like the goods — same treatment as
    // getSupplierBal/getAllVendorMetrics — so it's folded into the ledger
    // amount here too, otherwise this ledger's running balance understates
    // what getSupplierBal reports as actually owed.
    ?state.purchases.filter(s=>s.partyId===party.id).map(s=>({
        date:s.date, type:s.total<0?'return':'purchase', amount:s.total+(s.extraChargesTotal||0),
        desc:(s.items||[]).slice(0,3).map(x=>(x.supplierName||x.customerName||x.itemName)+' ×'+x.qty).join(', ')||(s.total<0?'Purchase Return':'Purchase'),
        createdAt:s.createdAt||'', purchaseId:s.id,
      }))
    :isTransporterParty
    ?state.freightCharges.filter(f=>f.transporterId===party.id).map(f=>({
        date:f.date, type:'freight', amount:f.amount,
        desc:f.notes||(f.totalPetis.toFixed(2)+' petis × ₹'+f.ratePerPeti+'/peti'),
        createdAt:f.createdAt||'',
      }))
    :state.sales.filter(s=>s.partyId===party.id).map(s=>({
        date:s.date, type:s.type==='return'?'return':'sale', amount:s.total,
        desc:(s.items||[]).slice(0,3).map(x=>(x.customerName||x.itemName)+' ×'+x.qty).join(', ')||(s.type==='return'?'Sales Return':'Sale'),
        createdAt:s.createdAt||'', saleId:s.id,
      }));
  const newPmts=((isSupplier||isTransporterParty)?state.supplierPayments:state.payments).filter(p=>p.partyId===party.id).map(p=>({
    date:p.date, type:'payment', amount:p.amount, desc:pmtDesc(p), createdAt:'',
  }));

  // Historical (pre-ERP) source: customers/suppliers only — no historical freight data exists.
  const histSalesRaw = isSupplier ? (SUPPLIER_HISTORY[party.name]?.s||[])
    : isTransporterParty ? []
    : (PARTY_HISTORY[party.name]?.s||[]);
  const histPmtsRaw = isSupplier ? (SUPPLIER_HISTORY[party.name]?.p||[])
    : isTransporterParty ? []
    : (PARTY_HISTORY[party.name]?.p||[]);
  const histSales=isSupplier
    ?histSalesRaw.map(s=>({date:s[0],type:'purchase',amount:s[1],
        desc:(s[2]||[]).slice(0,3).map(x=>Array.isArray(x)?x[0]+' ×'+x[1]:x).join(', ')||'Purchase'}))
    :histSalesRaw.flatMap(s=>splitPosNegItems(s[1],s[2]).map(seg=>({
        date:s[0],type:seg.isReturn?'return':'sale',amount:seg.total,
        desc:seg.items.slice(0,3).map(x=>Array.isArray(x)?x[0]+' ×'+x[1]:x).join(', ')||(seg.isReturn?'Sales Return':'Sale'),
        items:seg.items,
      })));
  const histPmts=histPmtsRaw.map(p=>({date:p[0],type:'payment',amount:p[1],
    desc:(isSupplier?'Paid — ':'Received — ')+(p[2]||'Cash/Bank')}));

  // Single continuous running balance across BOTH historical and in-app
  // entries, sorted purely by date, rather than two independently-scaled
  // walks (history from 0, in-app from party.ob). Walking history alone from
  // 0 always lands exactly on party.ob (verified: that's the definition of
  // an opening balance), so merging everything into one walk from 0 (or from
  // party.ob when a party has no history at all) reproduces the correct
  // balance at every point in time — including for a party like one whose
  // "historical" data keeps getting appended with recent transactions well
  // past when in-app entries also started. With two separate phases, an
  // in-app entry backdated into a date range where history is still being
  // added landed on a totally different numeric scale than its chronological
  // neighbours in the History table, so it looked like it had no effect on
  // anything around it even though the final total was already correct.
  const hasHist=histSales.length>0||histPmts.length>0;
  const histTagged=[...histSales,...histPmts].map(e=>({...e,_src:'hist'}));
  const appTagged=[...newSales,...newPmts].map(e=>({...e,_src:'app'}));
  const allTagged=[...histTagged,...appTagged].sort((a,b)=>a.date.localeCompare(b.date)||(a.createdAt||'').localeCompare(b.createdAt||''));
  // History doesn't always net to exactly party.ob — a missing/mis-keyed
  // pre-ERP entry can leave a gap (e.g. Mohan Electricals' raw history nets
  // ₹6,000 higher than its party.ob). Reconcile that gap into the STARTING
  // balance rather than assuming a perfect 0 -> party.ob walk, mirroring the
  // obExtra pattern already used in getPartyBills() for the same reason.
  // Without this, the closing balance still happens to land on party.ob
  // (app entries are anchored to it independently elsewhere), but every
  // *historical* row's own running balance was off by the gap — the History
  // table showed ₹63,800 while the party list correctly showed ₹57,800.
  const histNet=histTagged.reduce((s,e)=>s+(e.type==='payment'?-e.amount:e.amount),0);
  const obGap=hasHist?(party.ob||0)-histNet:0;
  let bal=hasHist?obGap:(party.ob||0);
  const allWithBal=allTagged.map(e=>{
    const delta=e.type==='payment'?-e.amount:e.amount;
    bal+=delta;
    return {...e,delta,balance:bal};
  });
  const currentOD=bal;
  const rows=allWithBal.filter(e=>e._src==='app').slice().reverse();
  const histRows=allWithBal.filter(e=>e._src==='hist').slice().reverse();

  const totalSold=histSales.reduce((s,e)=>s+e.amount,0)+newSales.filter(e=>e.type==='sale'||e.type==='purchase'||e.type==='freight').reduce((s,e)=>s+e.amount,0);
  const totalReturned=Math.abs(newSales.filter(e=>e.type==='return').reduce((s,e)=>s+e.amount,0))+Math.abs(histSales.filter(e=>e.type==='return').reduce((s,e)=>s+e.amount,0));
  const totalReceived=histPmts.reduce((s,e)=>s+e.amount,0)+newPmts.reduce((s,e)=>s+e.amount,0);

  const metrics=useMemo(()=>{
    if(isSupplier) return getAllVendorMetrics().find(m=>m.party.id===party.id);
    if(isTransporterParty) return null;
    return getAllCustomerMetrics().find(m=>m.party.id===party.id);
  },[party.id,isSupplier,isTransporterParty,state.sales.length,state.payments.length,state.purchases.length,state.supplierPayments.length]);

  // Payment reminder (new request #5) — reuses the existing DEFAULT_TEMPLATES.payment
  // template (already defined in store.js, previously unused anywhere) via the
  // same applyTemplate() substitution every other WhatsApp message in this app
  // goes through. invoiceDetails lists each still-open bill from getPartyBills
  // (the same FIFO bill queue the Accounts payment picker uses), so the party
  // sees exactly which bills are outstanding, not just a lump total.
  const sendPaymentReminder=()=>{
    const openBills=getPartyBills(party).filter(b=>b.remaining>0.5);
    const invoiceDetails=openBills.map(b=>'• '+fmtD(b.date)+' — '+fmt(b.remaining)+' ('+b.daysSince+'d from invoice)').join('\n');
    const msg=applyTemplate('payment',{amount:fmt(currentOD),partyName:party.name,invoiceDetails});
    const ph=party.phone;
    window.open(ph?('https://wa.me/91'+ph+'?text='+encodeURIComponent(msg)):('https://wa.me/?text='+encodeURIComponent(msg)),'_blank');
  };
  const typeMeta={sale:{label:'Sale',color:C.blue,badge:'blue'},purchase:{label:'Purchase',color:C.blue,badge:'blue'},freight:{label:'Freight',color:C.blue,badge:'blue'},return:{label:'Return',color:C.amber,badge:'amber'},payment:{label:'Payment',color:C.green,badge:'green'}};
  const typeLabel={sale:'Sale',purchase:'Purchase',return:'Return',freight:'Freight'};
  const gradeColor={A:C.green,B:C.blue,C:C.amber,D:C.red};

  // Export source — same in-app + historical transactions as newSales/histSales
  // above, but keeping full per-line item detail (qty/rate/amount) instead of
  // the 3-item truncated `desc` string built for the on-screen tables, since a
  // downloaded ledger needs every line item, not a preview.
  const exportEntries=useMemo(()=>{
    const lineOf=x=>Array.isArray(x)?{name:x[0],qty:x[1],rate:x[2],amount:(x[1]!=null&&x[2]!=null)?x[1]*x[2]:null}:{name:String(x),qty:null,rate:null,amount:null};
    const inAppTx=isSupplier
      ?state.purchases.filter(s=>s.partyId===party.id).map(s=>({date:s.date,type:s.total<0?'return':'purchase',amount:s.total+(s.extraChargesTotal||0),
          items:[...(s.items||[]).map(x=>({name:x.supplierName||x.customerName||x.itemName||'Item',qty:x.qty,rate:x.rate,amount:x.amount??(x.qty*x.rate)})),
            ...(s.extraChargesTotal?[{name:(s.extraCharges||[]).map(c=>c.name).join(', ')||'Extra charges',qty:null,rate:null,amount:s.extraChargesTotal}]:[])]}))
      :isTransporterParty
      ?state.freightCharges.filter(f=>f.transporterId===party.id).map(f=>({date:f.date,type:'freight',amount:f.amount,
          items:[{name:f.notes||'Freight',qty:f.totalPetis,rate:f.ratePerPeti,amount:f.amount}]}))
      :state.sales.filter(s=>s.partyId===party.id).map(s=>({date:s.date,type:s.type==='return'?'return':'sale',amount:s.total,
          items:(s.items||[]).map(x=>({name:x.customerName||x.itemName||'Item',qty:x.qty,rate:x.rate,amount:x.amount??(x.qty*x.rate)}))}));
    const inAppPmts=((isSupplier||isTransporterParty)?state.supplierPayments:state.payments).filter(p=>p.partyId===party.id)
      .map(p=>({date:p.date,type:'payment',amount:p.amount,desc:pmtDesc(p)}));

    const histTxRaw=isSupplier?(SUPPLIER_HISTORY[party.name]?.s||[]):isTransporterParty?[]:(PARTY_HISTORY[party.name]?.s||[]);
    const histTx=isSupplier
      ?histTxRaw.map(s=>({date:s[0],type:s[1]<0?'return':'purchase',amount:s[1],items:(s[2]||[]).map(lineOf)}))
      :histTxRaw.flatMap(s=>splitPosNegItems(s[1],s[2]).map(seg=>({date:s[0],type:seg.isReturn?'return':'sale',amount:seg.total,items:seg.items.map(lineOf)})));
    const histPmtsRaw2=isSupplier?(SUPPLIER_HISTORY[party.name]?.p||[]):isTransporterParty?[]:(PARTY_HISTORY[party.name]?.p||[]);
    const histPmts2=histPmtsRaw2.map(p=>({date:p[0],type:'payment',amount:p[1],desc:(isSupplier?'Paid — ':'Received — ')+(p[2]||'Cash/Bank')}));

    // ONE continuous running-balance walk across history + in-app together,
    // sorted purely by date — mirrors the same fix applied to the on-screen
    // Recent Activity/History tables above. Walking history alone from 0
    // always lands exactly on party.ob (that's the definition of an opening
    // balance — verified for every party), so merging everything into a
    // single walk from 0 (or from party.ob when there's no history at all)
    // reproduces the correct balance at every point without double-counting.
    // An earlier version of this kept two separately-scaled walks (history
    // from 0, in-app from party.ob) then merely sorted the two lists together
    // for display — correct for the closing total, but any in-app entry
    // backdated into a date range where history was still being appended
    // (e.g. a supplier whose historical file keeps getting new entries well
    // past when in-app entries also started) landed on a different numeric
    // scale than its chronological neighbours, so it appeared to have no
    // effect on the running balance even though the final total was right.
    const hasHist=histTx.length>0||histPmts2.length>0;
    const combined=[...histTx,...histPmts2,...inAppTx,...inAppPmts].sort((a,b)=>a.date.localeCompare(b.date));
    // Same reconciliation as the on-screen walk above — history doesn't
    // always net to exactly party.ob, so the gap is folded into the starting
    // balance instead of assumed away. See getPartyBills()'s obExtra for the
    // same pattern.
    const histNet=[...histTx,...histPmts2].reduce((s,e)=>s+(e.type==='payment'?-e.amount:e.amount),0);
    const obGap=hasHist?(party.ob||0)-histNet:0;
    let bal=hasHist?obGap:(party.ob||0);
    const all=combined.map(e=>{
      const delta=e.type==='payment'?-e.amount:e.amount;
      bal+=delta;
      return {...e,delta,balance:bal};
    });

    return {all,hasHist,obGap};
  },[party.id,party.name,isSupplier,isTransporterParty,state.sales.length,state.purchases.length,state.payments.length,state.supplierPayments.length,state.freightCharges.length]);

  // Slices the pre-walked [all] list (see exportEntries above) to the picked
  // [exFrom,exTo] window. "Opening balance" for the window is whatever the
  // last entry strictly before exFrom landed on — or, if the window starts
  // before any recorded activity, 0 when there's history to walk from (the
  // historical walk's own starting point) or party.ob when there's no
  // history at all (an explicit starting balance entered for the party).
  const buildExportWindow=()=>{
    const {all,hasHist,obGap}=exportEntries;
    const trueOpening=hasHist?obGap:(party.ob||0);
    const before=exFrom?all.filter(e=>e.date<exFrom):[];
    const openingBalance=before.length?before[before.length-1].balance:trueOpening;
    const filtered=all.filter(e=>(!exFrom||e.date>=exFrom)&&(!exTo||e.date<=exTo));
    return {filtered,openingBalance,closingBalance:filtered.length?filtered[filtered.length-1].balance:openingBalance};
  };

  const exportLedgerExcel=()=>{
    const {filtered,openingBalance,closingBalance}=buildExportWindow();
    if(!filtered.length)return toast('No transactions in this date range','error');
    // Every number below is pushed as a plain computed value first (so the
    // sheet is never blank/broken), then selectively upgraded to a real
    // Excel formula in the pass below — aoa_to_sheet does NOT treat a
    // string like '=A1+B1' as a formula, it writes it as literal text, so
    // the only way to get a real formula cell is to set {f:...} on the
    // cell object after the sheet exists.
    //
    // Reconciliation columns mirror the "Our" block one-for-one (Seller
    // Qty/Rate/Amount/Balance), so rate and qty can be compared per item
    // line — not just per invoice total — plus a Rate/Amount difference
    // and a Match flag, and a free Note column to jot "fix in my books" vs
    // "ask seller to correct" once a mismatch is found.
    const aoa=[
      ['Upkaran ERP — Party Ledger'],
      [party.name],
      ['Period: '+(exFrom?fmtD(exFrom):'Beginning')+' to '+(exTo?fmtD(exTo):'Today')],
      [],
      ['🔍 RECONCILIATION — fill in Seller Qty/Rate (or Seller Amount for payments) below for any line that differs; Amount/Balance/Match recalculate automatically. Leave a line blank to assume it matches ours.','','','','','','','','','','','','','','',''],
      ['Date','Type','Particulars','Qty','Rate','Amount','Balance','',"Seller Qty","Seller Rate","Seller Amount","Seller Balance",'Rate Diff','Amount Diff','Match?','Note / Action'],
    ];
    const ledgerRows=[];
    aoa.push(['','','Opening Balance','','','',openingBalance,'','','','','','','','','']);
    ledgerRows.push({row:aoa.length-1,kind:'opening'});

    for(const e of filtered){
      if(e.type==='payment'){
        aoa.push([fmtD(e.date),'Payment',e.desc||'Payment','','',e.delta,e.balance,'','','','','','','','','']);
        ledgerRows.push({row:aoa.length-1,kind:'txn',hasQtyRate:false});
        continue;
      }
      const label=typeLabel[e.type]||'Sale';
      const items=e.items||[];
      if(items.length<=1){
        const it=items[0];
        aoa.push([fmtD(e.date),label,it?it.name:label,it?.qty??'',it?.rate??'',e.amount,e.balance,'','','','','','','','','']);
        ledgerRows.push({row:aoa.length-1,kind:'txn',hasQtyRate:it&&it.qty!=null&&it.rate!=null});
      }else{
        const subRows=[];
        items.forEach((it,i)=>{
          aoa.push([i===0?fmtD(e.date):'',i===0?label:'',it.name,it.qty??'',it.rate??'',it.amount??'','','','','','','','','','','']);
          subRows.push(aoa.length-1);
        });
        aoa.push(['','','Invoice Total','','',e.amount,e.balance,'','','','','','','','','']);
        ledgerRows.push({row:aoa.length-1,kind:'txn',subRows});
      }
    }
    aoa.push([]);
    aoa.push(['','','Closing Balance','','','',closingBalance,'','','','','','','','','']);
    ledgerRows.push({row:aoa.length-1,kind:'closing'});

    // ── Appendix: charges/items on the seller's bill that never made it
    // into our books at all — the user's own second ask ("if there is a
    // charge or item I have missed"). Blank rows: fill in Particulars +
    // Seller Qty/Rate (or just Seller Amount), Our side stays 0/blank by
    // design since it genuinely isn't in our books yet. Insert more rows
    // above "Total Missed" if 6 isn't enough.
    aoa.push([]);
    const missedBannerRow=aoa.length;
    aoa.push(['➕ ITEMS/CHARGES ON SELLER\'S BILL NOT YET IN MY BOOKS — add a row per item; leave "Our" columns blank, fill in the Seller columns','','','','','','','','','','','','','','','']);
    aoa.push(['Date','Type','Particulars','Qty','Rate','Amount','','',"Seller Qty","Seller Rate","Seller Amount",'','','Amount Diff','Match?','Note / Action']);
    const MISSED_ROWS=6;
    const missedRows=[];
    for(let i=0;i<MISSED_ROWS;i++){
      aoa.push(['','','','','',0,'','','','','','','','','','']);
      missedRows.push(aoa.length-1);
    }
    aoa.push(['','','Total Missed (per Seller)','','',0,'','','','',0,'','','','','']);
    const missedTotalRow=aoa.length-1;

    aoa.push([]);
    const summaryBannerRow=aoa.length;
    aoa.push(['📊 RECONCILIATION SUMMARY','','','','','','','','','','','','','','','']);
    aoa.push(['Our Closing Balance','','','','','','','','','','','','','','','']);
    const sumOurRow=aoa.length-1;
    aoa.push(["Seller's Closing Balance (their ledger, incl. missed items above)",'','','','','','','','','','','','','','','']);
    const sumSellerRow=aoa.length-1;
    aoa.push(['Net Difference (books to adjust / amount to query with seller)','','','','','','','','','','','','','','','']);
    const sumDiffRow=aoa.length-1;
    aoa.push(['Overall Status','','','','','','','','','','','','','','','']);
    const sumStatusRow=aoa.length-1;

    const ws=XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols']=[{wch:12},{wch:10},{wch:32},{wch:8},{wch:9},{wch:11},{wch:11},{wch:3},{wch:9},{wch:9},{wch:12},{wch:12},{wch:9},{wch:11},{wch:11},{wch:26}];
    ws['!merges']=[
      {s:{r:0,c:0},e:{r:0,c:15}},{s:{r:1,c:0},e:{r:1,c:15}},{s:{r:2,c:0},e:{r:2,c:15}},
      {s:{r:4,c:0},e:{r:4,c:15}},
      {s:{r:missedBannerRow,c:0},e:{r:missedBannerRow,c:15}},
      {s:{r:summaryBannerRow,c:0},e:{r:summaryBannerRow,c:15}},
      // Label merged A:I, value merged J:P (kept separate so the formula's
      // result — written at column J — is the merge's own anchor cell and
      // actually displays, instead of being swallowed by a label merge that
      // extended over it).
      {s:{r:sumOurRow,c:0},e:{r:sumOurRow,c:8}},{s:{r:sumOurRow,c:9},e:{r:sumOurRow,c:15}},
      {s:{r:sumSellerRow,c:0},e:{r:sumSellerRow,c:8}},{s:{r:sumSellerRow,c:9},e:{r:sumSellerRow,c:15}},
      {s:{r:sumDiffRow,c:0},e:{r:sumDiffRow,c:8}},{s:{r:sumDiffRow,c:9},e:{r:sumDiffRow,c:15}},
      {s:{r:sumStatusRow,c:0},e:{r:sumStatusRow,c:8}},{s:{r:sumStatusRow,c:9},e:{r:sumStatusRow,c:15}},
    ];

    const colLetter=['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P'];
    const R=n=>n+1;
    const cellRef=(c,r)=>colLetter[c]+R(r);
    const setF=(c,r,formula,value)=>{ ws[cellRef(c,r)]={t:typeof value==='number'?'n':'s',f:formula,v:value}; };

    // Amount (F) = Qty × Rate wherever both are present, so every figure is
    // traceable to its inputs rather than a bare number — applies to
    // single-item rows and each line of a multi-item invoice breakdown.
    const qtyRateRow=r=>{
      const q=ws[cellRef(3,r)]?.v, rt=ws[cellRef(4,r)]?.v;
      if(typeof q==='number'&&typeof rt==='number') setF(5,r,`${cellRef(3,r)}*${cellRef(4,r)}`,q*rt);
    };
    ledgerRows.forEach(lr=>{
      if(lr.subRows) lr.subRows.forEach(qtyRateRow);
      else if(lr.kind==='txn') qtyRateRow(lr.row);
    });
    // Invoice Total Amount (F) = SUM of its breakdown lines' Amount cells.
    ledgerRows.forEach(lr=>{
      if(lr.subRows&&lr.subRows.length){
        const first=cellRef(5,lr.subRows[0]),last=cellRef(5,lr.subRows[lr.subRows.length-1]);
        setF(5,lr.row,`SUM(${first}:${last})`,ws[cellRef(5,lr.row)].v);
      }
    });
    // Running Balance (G): Opening Balance is the known starting fact (an
    // input, not derived from this sheet); every later ledger row =
    // previous ledger row's Balance + this row's Amount; Closing Balance
    // mirrors the last one. Item-breakdown sub-rows never get their own
    // Balance.
    for(let i=1;i<ledgerRows.length;i++){
      const prev=ledgerRows[i-1],cur=ledgerRows[i];
      if(cur.kind==='closing') setF(6,cur.row,cellRef(6,prev.row),ws[cellRef(6,cur.row)].v);
      else setF(6,cur.row,`${cellRef(6,prev.row)}+${cellRef(5,cur.row)}`,ws[cellRef(6,cur.row)].v);
    }

    // ── Reconciliation (parallel section, columns I:P) ────────────────────
    // Seller Qty (I) / Seller Rate (J) are the cells meant to be typed into
    // for an item line — leaving both blank defaults Seller Amount (K) to
    // our own Qty×Rate, so a half-filled sheet never shows false
    // mismatches. For rows with no qty/rate (payments, invoice totals,
    // opening/closing), Seller Amount (K) itself is the editable figure.
    const setItemRowRecon=r=>{
      setF(10,r,`IF(${cellRef(8,r)}="",${cellRef(3,r)},${cellRef(8,r)})*IF(${cellRef(9,r)}="",${cellRef(4,r)},${cellRef(9,r)})`, ws[cellRef(5,r)].v);
      setF(12,r,`IF(${cellRef(9,r)}="","",${cellRef(4,r)}-${cellRef(9,r)})`,'');
      setF(13,r,`${cellRef(5,r)}-${cellRef(10,r)}`,0);
      setF(14,r,`IF(AND(${cellRef(8,r)}="",${cellRef(9,r)}=""),"⬜ Not checked",IF(ROUND(${cellRef(13,r)},2)=0,"✓ Match","✗ Mismatch"))`,'⬜ Not checked');
    };
    ledgerRows.forEach(lr=>{
      if(lr.subRows) lr.subRows.forEach(setItemRowRecon);
      else if(lr.kind==='txn'&&lr.hasQtyRate) setItemRowRecon(lr.row);
    });
    // Invoice Total Seller Amount (K) = SUM of its breakdown lines' Seller
    // Amount cells — aggregates any per-item overrides up to invoice level.
    // Cached value is computed from the subrows' own cached K values (NOT
    // read back from the Invoice Total row's own K cell, which is still its
    // untouched blank placeholder at this point — reading it here was a bug:
    // it fed a '' into every downstream running-Seller-Balance addition,
    // turning the whole rest of that balance column into string
    // concatenation, e.g. "10001200-2000" instead of 4700).
    ledgerRows.forEach(lr=>{
      if(lr.subRows&&lr.subRows.length){
        const first=cellRef(10,lr.subRows[0]),last=cellRef(10,lr.subRows[lr.subRows.length-1]);
        const kSum=lr.subRows.reduce((s,rr)=>s+(typeof ws[cellRef(10,rr)].v==='number'?ws[cellRef(10,rr)].v:0),0);
        setF(10,lr.row,`SUM(${first}:${last})`,kSum);
        const nDiff=ws[cellRef(5,lr.row)].v-kSum;
        setF(13,lr.row,`${cellRef(5,lr.row)}-${cellRef(10,lr.row)}`,nDiff);
        setF(14,lr.row,`IF(ROUND(${cellRef(13,lr.row)},2)=0,"✓ Match","✗ Mismatch")`,Math.round(nDiff*100)/100===0?'✓ Match':'✗ Mismatch');
      }
    });
    // Rows with no qty/rate (payments, opening, closing): Seller Amount (K)
    // / Seller Balance (L) are typed/computed directly, not derived from I*J.
    let sellerBal=openingBalance;
    ledgerRows.forEach((lr,i)=>{
      const r=lr.row;
      if(lr.kind==='opening'){ setF(11,r,`IF(${cellRef(10,r)}="",${cellRef(6,r)},${cellRef(10,r)})`,sellerBal); return; }
      const prev=ledgerRows[i-1];
      if(lr.kind==='closing'){
        setF(11,r,cellRef(11,prev.row),sellerBal);
        const diff=Math.round((ws[cellRef(6,r)].v-sellerBal)*100)/100;
        setF(13,r,`${cellRef(6,r)}-${cellRef(11,r)}`,diff);
        setF(14,r,`IF(ROUND(${cellRef(13,r)},2)=0,"✓ Reconciled","✗ Discrepancy")`,diff===0?'✓ Reconciled':'✗ Discrepancy');
        return;
      }
      if(lr.kind==='txn'&&!lr.hasQtyRate&&!lr.subRows){
        // Payment row — Seller Amount (K) stays a genuine blank/editable
        // input cell, no formula. A formula here would have to test "is K
        // blank" from inside K itself (IF(K="",F,K) written INTO K) — that's
        // a circular reference (a cell can't read its own prior content to
        // decide its own new content), which is exactly the bug that broke
        // this column: Excel disables auto-calc on any cell chain downstream
        // of a circular reference, so every Seller Balance (L) row after a
        // payment silently stopped recalculating. Fixed the same way the
        // combined-ledger export already does it correctly: leave K blank,
        // and let the cells that NEED "blank defaults to our Amount" wrap
        // the raw K reference in their OWN formula instead.
        const kv=ws[cellRef(10,r)].v;
        const hasOverride=typeof kv==='number';
        sellerBal+=hasOverride?kv:ws[cellRef(5,r)].v;
        setF(11,r,`${cellRef(11,prev.row)}+IF(${cellRef(10,r)}="",${cellRef(5,r)},${cellRef(10,r)})`,sellerBal);
        setF(13,r,`IF(${cellRef(10,r)}="","",${cellRef(5,r)}-${cellRef(10,r)})`,hasOverride?ws[cellRef(5,r)].v-kv:'');
        setF(14,r,`IF(${cellRef(10,r)}="","⬜ Not checked",IF(ROUND(${cellRef(13,r)},2)=0,"✓ Match","✗ Mismatch"))`,hasOverride?(Math.round((ws[cellRef(5,r)].v-kv)*100)/100===0?'✓ Match':'✗ Mismatch'):'⬜ Not checked');
        return;
      }
      sellerBal+=ws[cellRef(10,r)].v;
      setF(11,r,`${cellRef(11,prev.row)}+${cellRef(10,r)}`,sellerBal);
    });

    // ── Missed items/charges appendix formulas ────────────────────────────
    missedRows.forEach(r=>{
      setF(13,r,`${cellRef(5,r)}-${cellRef(10,r)}`,0);
      setF(14,r,`IF(${cellRef(10,r)}="","",IF(${cellRef(10,r)}=0,"⬜ Not checked","✗ Missing from my books"))`,'⬜ Not checked');
    });
    setF(10,missedTotalRow,`SUM(${cellRef(10,missedRows[0])}:${cellRef(10,missedRows[missedRows.length-1])})`,0);

    // ── Reconciliation summary ─────────────────────────────────────────────
    const closingLedgerRow=ledgerRows[ledgerRows.length-1].row;
    setF(9,sumOurRow,cellRef(6,closingLedgerRow),closingBalance);
    setF(9,sumSellerRow,`${cellRef(11,closingLedgerRow)}+${cellRef(10,missedTotalRow)}`,closingBalance);
    setF(9,sumDiffRow,`${cellRef(9,sumOurRow)}-${cellRef(9,sumSellerRow)}`,0);
    setF(9,sumStatusRow,`IF(ROUND(${cellRef(9,sumDiffRow)},2)=0,"✓ Fully Reconciled","✗ Adjust my books or query seller for the difference above")`,'✓ Fully Reconciled');

    const wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,ws,'Ledger');
    XLSX.writeFile(wb,party.name.replace(/[^a-z0-9]+/gi,'-')+'-ledger-'+today()+'.xlsx');
    toast('Ledger exported ✓');
  };

  const exportLedgerPDF=()=>{
    const {filtered,openingBalance,closingBalance}=buildExportWindow();
    if(!filtered.length)return toast('No transactions in this date range','error');
    const rs=n=>n===''?'':'Rs '+Number(n||0).toLocaleString('en-IN');
    const body=[['','','Opening Balance','','','',rs(openingBalance)]];
    for(const e of filtered){
      if(e.type==='payment'){
        body.push([fmtD(e.date),'Payment',e.desc||'Payment','','',rs(e.delta),rs(e.balance)]);
        continue;
      }
      const label=typeLabel[e.type]||'Sale';
      const items=e.items||[];
      if(items.length<=1){
        const it=items[0];
        body.push([fmtD(e.date),label,it?it.name:label,it?.qty??'',it?.rate!=null?rs(it.rate):'',rs(e.amount),rs(e.balance)]);
      }else{
        items.forEach((it,i)=>body.push([i===0?fmtD(e.date):'',i===0?label:'',it.name,it.qty??'',it.rate!=null?rs(it.rate):'',it.amount!=null?rs(it.amount):'','']));
        body.push(['','','Invoice Total','','',rs(e.amount),rs(e.balance)]);
      }
    }
    body.push(['','','Closing Balance','','','',rs(closingBalance)]);

    const doc=new jsPDF({orientation:'landscape',unit:'pt',format:'a4'});
    doc.setFontSize(16);doc.setFont(undefined,'bold');
    doc.text('Upkaran ERP - Party Ledger',40,40);
    doc.setFontSize(11);doc.setFont(undefined,'normal');
    doc.text(party.name,40,58);
    doc.setFontSize(9);
    doc.text('Period: '+(exFrom?fmtD(exFrom):'Beginning')+' to '+(exTo?fmtD(exTo):'Today'),40,72);
    autoTable(doc,{
      startY:84,
      head:[['Date','Type','Particulars','Qty','Rate','Amount','Balance']],
      body,
      styles:{fontSize:8,cellPadding:4},
      headStyles:{fillColor:[37,99,235],textColor:255,fontStyle:'bold'},
      columnStyles:{3:{halign:'right'},4:{halign:'right'},5:{halign:'right'},6:{halign:'right'}},
      margin:{left:40,right:40},
      didParseCell:(data)=>{
        const label=data.row.raw[2];
        if(label==='Opening Balance'||label==='Closing Balance'||label==='Invoice Total'){
          data.cell.styles.fontStyle='bold';
          data.cell.styles.fillColor=[243,244,246];
        }
      },
    });
    doc.save(party.name.replace(/[^a-z0-9]+/gi,'-')+'-ledger-'+today()+'.pdf');
    toast('Ledger exported ✓');
  };

  const actPageRows=rows.slice(actPage*PAGE,(actPage+1)*PAGE);
  const actTotalPages=Math.ceil(rows.length/PAGE);
  const histPageRows=histRows.slice(histPage*PAGE,(histPage+1)*PAGE);
  const histTotalPages=Math.ceil(histRows.length/PAGE);

  return <Modal title={party.name+' — Ledger'} onClose={onClose} width={680}>
    <TC/>
    {viewSale&&<SaleBillModal sale={viewSale} onClose={()=>setViewSale(null)}/>}
    {viewPurchase&&<PurchaseViewModal purchase={viewPurchase} onClose={()=>setViewPurchase(null)}/>}
    {showRepairModal&&<RepairExpenseModal party={party} onClose={()=>setShowRepairModal(false)} onSaved={()=>setShowRepairModal(false)}/>}
    {showProfit&&<PartySaleProfitModal party={party} onClose={()=>setShowProfit(false)}/>}
    {reconWin&&<SupplierReconcileModal party={party} from={reconWin.from} to={reconWin.to} openingBalance={reconWin.openingBalance} closingBalance={reconWin.closingBalance} onClose={r=>{setReconWin(null);if(r&&r.reportRecId){const rec=state.supplierReconciliations.find(x=>x.id===r.reportRecId);if(rec)setReconReport(rec.report||reconFallbackReport(rec));}}}/>}
    {reconHist&&<ReconHistoryModal party={party} onClose={()=>setReconHist(false)} onResume={()=>{setReconHist(false);openReconcile();}} onView={rec=>{setReconReport(rec.report||reconFallbackReport(rec));}}/>}
    {reconReport&&<ReconReportModal report={reconReport} onClose={()=>setReconReport(null)}/>}
    {/* 'both'-type parties never reach this component (see the early return
        above) — the Customer/Supplier toggle that used to live here is gone. */}
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:16}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>{currentOD<0?'In Credit':(isSupplier||isTransporterParty)?'Current Payable':'Current Outstanding'}</div>
        <div style={{fontSize:28,fontWeight:800,color:currentOD>0?C.red:C.green,fontVariantNumeric:'tabular-nums'}}>{currentOD<0?'−':''}{fmt(Math.abs(currentOD))}</div>
        {!isSupplier&&!isTransporterParty&&currentOD>0&&
          <button onClick={sendPaymentReminder} style={{marginTop:6,display:'flex',alignItems:'center',gap:6,padding:'5px 12px',borderRadius:7,border:'none',background:'#25D366',color:'#fff',cursor:'pointer',fontSize:11,fontWeight:700,fontFamily:'inherit'}}>📲 Send Payment Reminder</button>}
      </div>
      <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:8,textAlign:'right'}}>
        <div><div style={{fontSize:10,color:C.sub}}>{isSupplier?'Total Purchased':isTransporterParty?'Total Freight':'Total Sold'}</div><div style={{fontWeight:700,color:C.txt}}>{fmt(totalSold)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>{(isSupplier||isTransporterParty)?'Total Paid':'Total Received'}</div><div style={{fontWeight:700,color:C.green}}>{fmt(totalReceived)}</div></div>
        {totalReturned>0&&<div style={{gridColumn:'1/-1'}}><div style={{fontSize:10,color:C.sub}}>Total Returned</div><div style={{fontWeight:700,color:C.amber}}>{fmt(totalReturned)}</div></div>}
      </div>
    </div>

    <div style={{display:'flex',alignItems:mobile?'stretch':'flex-end',gap:8,flexWrap:'wrap',flexDirection:mobile?'column':'row',marginBottom:16,background:'#F9FAFB',border:`1px solid ${C.bdr}`,borderRadius:8,padding:'10px 12px'}}>
      <div style={{display:'flex',gap:8,width:mobile?'100%':'auto',flex:mobile?'none':undefined}}>
        <div style={{flex:1,minWidth:110}}>
          <label style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>From</label>
          <input type="date" value={exFrom} onChange={e=>setExFrom(e.target.value)} max={exTo||undefined}
            style={{width:'100%',padding:'6px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit',boxSizing:'border-box'}}/>
        </div>
        <div style={{flex:1,minWidth:110}}>
          <label style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>To</label>
          <input type="date" value={exTo} onChange={e=>setExTo(e.target.value)} min={exFrom||undefined}
            style={{width:'100%',padding:'6px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit',boxSizing:'border-box'}}/>
        </div>
      </div>
      <div style={{display:'flex',gap:8,width:mobile?'100%':'auto'}}>
        <Btn onClick={exportLedgerExcel} variant="secondary" size="sm" icon="⬇">Excel</Btn>
        <Btn onClick={exportLedgerPDF} variant="secondary" size="sm" icon="⬇">PDF</Btn>
        {isSupplier&&<Btn onClick={openReconcile} variant="primary" size="sm" icon="⚖">Reconcile</Btn>}
        {isSupplier&&<Btn onClick={()=>setReconHist(true)} variant="secondary" size="sm" icon="📄">Reconciliation reports</Btn>}
      </div>
    </div>

    {metrics&&<div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':isSupplier?'repeat(3,1fr)':'repeat(4,1fr)',gap:8,marginBottom:16}}>
      {/* Profit/Margin tiles (request #23) open the per-sale profit+interest
          drill-down page instead of showing the breakdown inline here. */}
      {!isSupplier&&<div onClick={()=>setShowProfit(true)} title="View per-sale profit & interest breakdown"
        style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`,cursor:'pointer'}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Profit <span style={{textDecoration:'underline'}}>›</span></div>
        <div style={{fontSize:14,fontWeight:800,color:metrics.profit>=0?C.blue:C.red}}>{fmt(metrics.profit)}</div>
      </div>}
      {!isSupplier&&<div onClick={()=>setShowProfit(true)} title="View per-sale profit & interest breakdown"
        style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`,cursor:'pointer'}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Margin <span style={{textDecoration:'underline'}}>›</span></div>
        <div style={{fontSize:14,fontWeight:800,color:C.txt}}>{metrics.avgMarginPct.toFixed(1)}%</div>
      </div>}
      <div style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Avg Payment Days</div>
        <div style={{fontSize:14,fontWeight:800,color:C.txt}}>{metrics.avgPaymentDays===null?'—':metrics.avgPaymentDays+'d'}</div>
      </div>
      <div style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Grade</div>
        <div style={{fontSize:14,fontWeight:800,color:metrics.grade?gradeColor[metrics.grade]:C.muted}}>{metrics.grade||'—'}</div>
      </div>
    </div>}

    {!isSupplier&&!isTransporterParty&&<div style={{marginBottom:16,background:'#FAF5FF',borderRadius:8,border:`1px solid ${C.purple}30`,padding:'10px 14px'}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
        <div>
          <div style={{fontSize:10,fontWeight:700,color:C.purple,textTransform:'uppercase',letterSpacing:.5}}>Repair Expenditure</div>
          <div style={{fontSize:16,fontWeight:800,color:C.purple}}>{fmt(repairExpTotal)}{repairExps.length>0&&<span style={{fontSize:11,fontWeight:400,color:C.sub,marginLeft:6}}>{repairExps.length} entr{repairExps.length===1?'y':'ies'}</span>}</div>
        </div>
        <Btn onClick={()=>setShowRepairModal(true)} variant="secondary" size="sm">+ Repair Expenditure</Btn>
      </div>
      {repairExps.length>0&&<div style={{marginTop:8,borderTop:`1px solid ${C.purple}20`,paddingTop:8}}>
        {repairExps.slice(0,5).map(r=><div key={r.id} style={{display:'flex',justifyContent:'space-between',fontSize:11,color:C.sub,padding:'2px 0'}}>
          <span>{fmtD(r.date)} · {r.itemName||(r.source==='payment'?'Reimbursement':'—')}{r.notes?' · '+r.notes:''}</span>
          <span style={{fontWeight:700,color:C.purple}}>{fmt(r.expenseAmount)}</span>
        </div>)}
        {repairExps.length>5&&<div style={{fontSize:10,color:C.muted,marginTop:2}}>+{repairExps.length-5} more</div>}
      </div>}
    </div>}

    <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Recent Activity {rows.length>0&&`(${rows.length})`}</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',marginBottom:8,background:mobile?'transparent':undefined,padding:mobile?8:0}}>
      <CardTable mobile={mobile} rows={actPageRows} keyFn={(r,i)=>i} emptyLabel="No sales or payments recorded yet"
        onRowClick={r=>{
          if(r.type==='sale'&&r.saleId){const found=state.sales.find(x=>x.id===r.saleId);if(found)setViewSale(found);}
          else if(r.type==='purchase'&&r.purchaseId){const found=state.purchases.find(x=>x.id===r.purchaseId);if(found)setViewPurchase(found);}
        }}
        footer={<div style={{display:'flex',justifyContent:'space-between',padding:'9px 12px',background:'#F6F8FA',fontWeight:700,color:C.txt}}>
          <span>Opening Balance</span><span style={{fontWeight:800,color:(party.ob||0)>0?C.red:C.green}}>{fmt(party.ob||0)}</span>
        </div>}
        columns={[
          {key:'date',label:'Date',render:r=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(r.date)}</span>},
          {key:'type',label:'Type',render:r=><Badge v={typeMeta[r.type].label} color={typeMeta[r.type].badge}/>},
          {key:'desc',label:'Description',render:r=>{
            const clickable=(r.type==='sale'&&r.saleId)||(r.type==='purchase'&&r.purchaseId);
            return <span style={{fontSize:12,color:clickable?C.blue:C.sub,textDecoration:clickable?'underline':'none',textDecorationStyle:'dotted'}}>{r.desc}</span>;
          }},
          {key:'amount',label:'Amount',align:'right',render:r=><span style={{fontWeight:700,color:typeMeta[r.type].color,fontVariantNumeric:'tabular-nums'}}>{r.delta>0?'+':r.delta<0?'−':''}{fmt(Math.abs(r.delta))}</span>},
          {key:'balance',label:'Balance',align:'right',render:r=><span style={{fontWeight:700,color:r.balance>0?C.red:C.green,fontVariantNumeric:'tabular-nums'}}>{fmt(r.balance)}</span>},
        ]}/>
    </div>
    {actTotalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginBottom:16}}>
      <Btn onClick={()=>setActPage(p=>Math.max(0,p-1))} disabled={actPage===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {actPage+1} of {actTotalPages}</span>
      <Btn onClick={()=>setActPage(p=>Math.min(actTotalPages-1,p+1))} disabled={actPage>=actTotalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}

    {histRows.length>0&&<div>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>History — rolled into opening balance ({histRows.length})</div>
      <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',background:mobile?'transparent':undefined,padding:mobile?8:0}}>
        <CardTable mobile={mobile} rows={histPageRows} keyFn={(r,i)=>i}
          onRowClick={r=>{
            const clickable=!isSupplier&&!isTransporterParty&&r.type==='sale'&&r.items;
            if(!clickable)return;
            setViewSale({id:null,date:r.date,partyId:party.id,partyName:party.name,total:r.amount,creditDays:party.credit||30,
              items:r.items.map(x=>Array.isArray(x)?{itemId:null,itemName:x[0],customerName:x[0],qty:x[1],rate:x[2],amount:x[1]*x[2]}:x)});
          }}
          columns={[
            {key:'date',label:'Date',render:r=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(r.date)}</span>},
            {key:'type',label:'Type',render:r=><Badge v={typeMeta[r.type].label} color={typeMeta[r.type].badge}/>},
            {key:'desc',label:'Description',render:r=>{
              const clickable=!isSupplier&&!isTransporterParty&&r.type==='sale'&&r.items;
              return <span style={{fontSize:12,color:clickable?C.blue:C.sub,textDecoration:clickable?'underline':'none',textDecorationStyle:'dotted'}}>{r.desc}</span>;
            }},
            {key:'amount',label:'Amount',align:'right',render:r=><span style={{fontWeight:600,color:typeMeta[r.type].color,fontVariantNumeric:'tabular-nums'}}>{fmt(r.amount)}</span>},
            {key:'balance',label:'Balance',align:'right',render:r=><span style={{fontWeight:700,color:r.balance>0?C.red:C.green,fontVariantNumeric:'tabular-nums'}}>{fmt(r.balance)}</span>},
          ]}/>
      </div>
      {histTotalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:8}}>
        <Btn onClick={()=>setHistPage(p=>Math.max(0,p-1))} disabled={histPage===0} variant="secondary" size="sm">← Prev</Btn>
        <span style={{fontSize:12,color:C.sub}}>Page {histPage+1} of {histTotalPages}</span>
        <Btn onClick={()=>setHistPage(p=>Math.min(histTotalPages-1,p+1))} disabled={histPage>=histTotalPages-1} variant="secondary" size="sm">Next →</Btn>
      </div>}
    </div>}
  </Modal>;
}

// ── Party Ledger: per-sale profit/interest drill-down (request #23) ────────
// Clicking the Profit or Margin tile on a customer's ledger opens this
// instead of cramming the breakdown onto the ledger itself: margin earned
// per sale, margin lost to interest (capital tied up from purchase-paid date
// to payment-received date), the resulting true margin, days from sale date
// to payment-received date, and the same three totals over the whole party
// relationship — each in both ₹ and %. Reuses getSaleProfitAnalysis(), the
// exact FIFO+interest engine the owner-only Profit Analysis module (requests
// #52-55) already runs app-wide, just filtered down to this one party —
// no parallel calculation, no new engine.
function PartySaleProfitModal({party,onClose}){
  const mobile=useIsMobile();
  const[viewSale,setViewSale]=useState(null);
  const[tab,setTab]=useState('sale'); // 'sale' | 'item' | 'cat'
  const rows=useMemo(()=>getSaleProfitAnalysis().filter(r=>r.partyId===party.id),
    [party.id,state.sales.length,state.payments.length,state.purchases.length,state.supplierPayments.length]);
  const{byItem,byCategory}=useMemo(()=>getItemMarginByParty(party.id),
    [party.id,state.sales.length,state.payments.length,state.purchases.length,state.supplierPayments.length]);

  const totals=rows.reduce((a,r)=>({
    revenue:a.revenue+r.revenue, grossProfit:a.grossProfit+r.grossProfit,
    interestLoad:a.interestLoad+r.interestLoad, netProfit:a.netProfit+r.netProfit,
  }),{revenue:0,grossProfit:0,interestLoad:0,netProfit:0});
  const grossPct=totals.revenue>0?Math.round(totals.grossProfit/totals.revenue*1000)/10:0;
  const intPct=totals.revenue>0?Math.round(totals.interestLoad/totals.revenue*1000)/10:0;
  const netPct=totals.revenue>0?Math.round(totals.netProfit/totals.revenue*1000)/10:0;
  const hasUntraceable=rows.some(r=>r.traceableCost<r.cost-1);
  // costUnknown: pre-ERP sale whose line items didn't resolve to any
  // current catalogue item at all — cost/interest show as 0 and margin as
  // 100% not because that's really true, but because there's no cost data.
  // Flagged separately from hasUntraceable (which covers opening-stock/
  // no-purchase-date cases where cost IS known, just not its paid date).
  const hasCostUnknown=rows.some(r=>r.costUnknown);
  const unsettled=rows.filter(r=>!r.settled);

  return <Modal title={party.name+' — Profit & Interest Breakdown'} onClose={onClose} width={780}>
    {viewSale&&<SaleBillModal sale={viewSale} onClose={()=>setViewSale(null)}/>}
    <div style={{display:'grid',gridTemplateColumns:mobile?'1fr':'repeat(3,1fr)',gap:10,marginBottom:18}}>
      <div style={{background:'#EFF6FF',borderRadius:8,border:`1px solid ${C.blue}30`,padding:'10px 14px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.blue,textTransform:'uppercase',letterSpacing:.5}}>Margin Earned (Gross)</div>
        <div style={{fontSize:20,fontWeight:800,color:C.blue}}>{fmt(totals.grossProfit)}</div>
        <div style={{fontSize:11,color:C.sub}}>{grossPct}% of revenue</div>
      </div>
      <div style={{background:'#FEF2F2',borderRadius:8,border:`1px solid ${C.red}30`,padding:'10px 14px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.red,textTransform:'uppercase',letterSpacing:.5}}>Margin Lost on Interest</div>
        <div style={{fontSize:20,fontWeight:800,color:C.red}}>{fmt(totals.interestLoad)}</div>
        <div style={{fontSize:11,color:C.sub}}>{intPct}% of revenue</div>
      </div>
      <div style={{background:'#F0FDF4',borderRadius:8,border:`1px solid ${C.green}30`,padding:'10px 14px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.green,textTransform:'uppercase',letterSpacing:.5}}>True Margin Earned</div>
        <div style={{fontSize:20,fontWeight:800,color:totals.netProfit>=0?C.green:C.red}}>{fmt(totals.netProfit)}</div>
        <div style={{fontSize:11,color:C.sub}}>{netPct}% of revenue</div>
      </div>
    </div>
    <div style={{display:'flex',gap:6,marginBottom:12}}>
      {[['sale','Per-Sale'],['item','By Item'],['cat','By Category']].map(([k,label])=>
        <button key={k} onClick={()=>setTab(k)} style={{padding:'6px 14px',borderRadius:7,border:`1.5px solid ${tab===k?C.blue:C.bdr}`,background:tab===k?C.blueSoft:'transparent',color:tab===k?C.blue:C.sub,fontWeight:700,fontSize:12,cursor:'pointer',fontFamily:'inherit'}}>{label}</button>)}
    </div>
    {tab==='sale'&&<>
    <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Per-Sale Breakdown ({rows.length})</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',background:mobile?'transparent':undefined,padding:mobile?8:0,marginBottom:8}}>
      <CardTable mobile={mobile} rows={rows} keyFn={r=>r.saleId} emptyLabel="No sales recorded yet"
        onRowClick={r=>{const found=state.sales.find(x=>x.id===r.saleId);if(found)setViewSale(found);}}
        columns={[
          {key:'date',label:'Date',render:r=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(r.date)}{r.costUnknown&&<span title="Cost unknown — old/renamed item not matched to catalogue" style={{marginLeft:4,color:C.red,fontWeight:700}}>*</span>}</span>},
          {key:'revenue',label:'Revenue',align:'right',render:r=><span style={{fontWeight:600}}>{fmt(r.revenue)}</span>},
          {key:'gross',label:'Gross Margin',align:'right',render:r=>r.costUnknown?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{fontWeight:700,color:C.blue}}>{fmt(r.grossProfit)}<span style={{fontSize:10,color:C.sub,fontWeight:400}}> ({r.grossMarginPct}%)</span></span>},
          {key:'days',label:'Days to Payment',align:'right',render:r=>r.settled?<span style={{color:C.sub}}>{r.daysToPayment}d</span>:<span style={{color:C.amber||'#B45309'}}>{r.daysToPayment}d so far<span style={{display:'block',fontSize:9,color:C.sub}}>₹{fmt(r.unsettledAmt)} still unpaid</span></span>},
          {key:'interest',label:'Interest Lost',align:'right',render:r=>r.costUnknown?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{fontWeight:700,color:r.interestLoad>0?C.red:r.interestLoad<0?C.green:C.sub}}>{r.interestLoad>0?'−':r.interestLoad<0?'+':''}{fmt(Math.abs(r.interestLoad))}{!r.settled&&<span style={{fontSize:9,color:C.sub,fontWeight:400}}> (so far)</span>}</span>},
          {key:'net',label:'True Margin',align:'right',render:r=>r.costUnknown?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{fontWeight:700,color:r.netProfit>=0?C.green:C.red}}>{fmt(r.netProfit)}<span style={{fontSize:10,color:C.sub,fontWeight:400}}> ({r.netMarginPct}%)</span></span>},
        ]}/>
    </div>
    {(hasUntraceable||hasCostUnknown||unsettled.length>0)&&<div style={{fontSize:11,color:C.muted,display:'grid',gap:4}}>
      {hasCostUnknown&&<div><span style={{color:C.red,fontWeight:700}}>*</span> Cost unknown for this sale — it's a pre-app bill whose item name(s) don't match anything in the current catalogue, so there's no purchase data to compute cost/margin/interest from (not a real 100% margin or ₹0 interest — it's unmeasured).</div>}
      {hasUntraceable&&<div>A sale drawing from stock with no traceable purchase date (opening stock, or a sales return put back at cost) has its interest load computed only on the traceable portion of its cost.</div>}
      {unsettled.length>0&&<div>{unsettled.length} sale{unsettled.length>1?'s':''} above {unsettled.length>1?'are':'is'} not fully paid yet — "days to payment" and "interest lost" for those are running totals as of today, not final figures.</div>}
    </div>}
    </>}
    {tab==='item'&&<>
    <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Item-wise Margin ({byItem.length})</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',background:mobile?'transparent':undefined,padding:mobile?8:0,marginBottom:8}}>
      <CardTable mobile={mobile} rows={byItem} keyFn={r=>r.itemId} emptyLabel="No item data yet"
        columns={[
          {key:'item',label:'Item',render:r=><span style={{fontWeight:600}}>{r.itemName}{r.costUnknownQty>0&&<span title="Cost unknown for some bills under this label" style={{marginLeft:4,color:C.red,fontWeight:700}}>*</span>}</span>},
          {key:'qty',label:'Qty',align:'right',render:r=><span style={{color:C.sub}}>{r.qty}</span>},
          {key:'revenue',label:'Revenue',align:'right',render:r=><span style={{fontWeight:600}}>{fmt(r.revenue)}</span>},
          {key:'gross',label:'Gross Margin',align:'right',render:r=>r.itemId==='__unknown__'?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{fontWeight:700,color:C.blue}}>{fmt(r.grossProfit)}<span style={{fontSize:10,color:C.sub,fontWeight:400}}> ({r.grossMarginPct}%)</span></span>},
          {key:'net',label:'True Margin',align:'right',render:r=>r.itemId==='__unknown__'?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{fontWeight:700,color:r.netProfit>=0?C.green:C.red}}>{fmt(r.netProfit)}<span style={{fontSize:10,color:C.sub,fontWeight:400}}> ({r.netMarginPct}%)</span></span>},
          {key:'perpc',label:'Per Pc',align:'right',render:r=>r.itemId==='__unknown__'?<span style={{color:C.muted}}>—</span>:<span style={{color:C.sub}}>{fmt(r.perPc)}</span>},
        ]}/>
    </div>
    <div style={{fontSize:11,color:C.muted}}>Sorted by true margin earned, highest first. {byItem.some(i=>i.itemId==='__unknown__')&&<span><span style={{color:C.red,fontWeight:700}}>*</span> "Unmatched / unknown item" groups pre-app bills whose line items don't match any current catalogue item — revenue is real, margin can't be computed.</span>}</div>
    </>}
    {tab==='cat'&&<>
    <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Category-wise Margin ({byCategory.length})</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden',background:mobile?'transparent':undefined,padding:mobile?8:0,marginBottom:8}}>
      <CardTable mobile={mobile} rows={byCategory} keyFn={r=>r.cat} emptyLabel="No category data yet"
        columns={[
          {key:'cat',label:'Category',render:r=><span style={{fontWeight:600}}>{r.cat}</span>},
          {key:'qty',label:'Qty',align:'right',render:r=><span style={{color:C.sub}}>{r.qty}</span>},
          {key:'revenue',label:'Revenue',align:'right',render:r=><span style={{fontWeight:600}}>{fmt(r.revenue)}</span>},
          {key:'gross',label:'Gross Margin',align:'right',render:r=><span style={{fontWeight:700,color:C.blue}}>{fmt(r.grossProfit)}<span style={{fontSize:10,color:C.sub,fontWeight:400}}> ({r.grossMarginPct}%)</span></span>},
          {key:'net',label:'True Margin',align:'right',render:r=><span style={{fontWeight:700,color:r.netProfit>=0?C.green:C.red}}>{fmt(r.netProfit)}<span style={{fontSize:10,color:C.sub,fontWeight:400}}> ({r.netMarginPct}%)</span></span>},
          {key:'perpc',label:'Per Pc',align:'right',render:r=><span style={{color:C.sub}}>{fmt(r.perPc)}</span>},
        ]}/>
    </div>
    <div style={{fontSize:11,color:C.muted}}>Sorted by true margin earned, highest first. Bills with no item-level match (pre-app, unmatched names) aren't included here — see the "By Item" tab's unmatched row.</div>
    </>}
  </Modal>;
}

// Standalone repair-expenditure log: a warranty part (PCB) was handed to this
// party — sometimes billed, sometimes free — and the faulty one has come
// back. Books the net cost (part cost minus whatever was billed) against the
// party for reporting, and decrements the part's stock since it physically
// left the shop. Deliberately doesn't touch the party's receivable — if the
// replacement was billed, that's recorded as an ordinary sale separately;
// reimbursing a party for repairs THEY paid for uses the "Repair ₹" field in
// Accounts/Outstanding instead, which does adjust what they owe.
function RepairExpenseModal({party,onClose,onSaved}){
  const[date,setDate]=useState(today());
  const[iq,setIq]=useState('');
  const[itemId,setItemId]=useState('');
  const[qty,setQty]=useState('1');
  const[billed,setBilled]=useState('0');
  const[expense,setExpense]=useState('');
  const[expTouched,setExpTouched]=useState(false);
  const[notes,setNotes]=useState('');
  const{toast,TC}=useToast();
  const candidates=useMemo(()=>iq.length<1?[]:state.items.filter(it=>it.active!==false&&(it.internal||it.name||'').toLowerCase().includes(iq.toLowerCase())).slice(0,8),[iq]);
  const selItem=state.items.find(it=>it.id===itemId);

  useEffect(()=>{
    if(expTouched)return;
    const q=Number(qty)||0;
    const cost=selItem?(selItem.purch||0)*q:0;
    const b=Number(billed)||0;
    setExpense(String(Math.max(0,Math.round(cost-b))));
  },[selItem,qty,billed,expTouched]);

  const doSave=()=>{
    const q=Number(qty)||0;
    const expAmt=Number(expense)||0;
    if(!selItem)return toast('Pick the PCB/part given','error');
    if(q<=0)return toast('Enter a valid quantity','error');
    if(expAmt<=0)return toast('Enter an expense amount','error');
    adjustStock(selItem.id,-q);
    recordRepairExpense({partyId:party.id,partyName:party.name,date,itemId:selItem.id,itemName:selItem.internal||selItem.name,qty:q,billedAmount:Number(billed)||0,expenseAmount:expAmt,source:'return',notes});
    toast('Repair expenditure recorded — '+fmt(expAmt)+' ✓');
    onSaved?.();
  };

  return <Modal title={'Record Repair Expenditure — '+party.name} onClose={onClose} width={460}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:14}}>Logs the cost of a warranty part given to this party and decrements its stock — doesn't change what they owe. If it was billed, record that separately as a normal sale; use the "Repair ₹" field at payment time instead to reimburse a party for repairs they paid for themselves.</div>
    <Grid2>
      <Inp label="Date" value={date} onChange={setDate} type="date" required/>
      <Inp label="Qty" value={qty} onChange={setQty} type="number"/>
      <div style={{gridColumn:'1/-1'}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Part / PCB</label>
        {selItem
          ?<div style={{display:'flex',alignItems:'center',gap:8,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,fontSize:13,color:C.txt}}>{selItem.internal||selItem.name}</span>
            <span style={{fontSize:11,color:C.sub}}>{selItem.stock||0} pcs in stock</span>
            <button onClick={()=>{setItemId('');setIq('');}} style={{background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
          </div>
          :<div style={{position:'relative'}}>
            <input value={iq} onChange={e=>setIq(e.target.value)} placeholder="Search item…" autoFocus autoComplete="off"
              style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {candidates.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)'}}>
              {candidates.map(it=><div key={it.id} onClick={()=>{setItemId(it.id);setIq('');}} style={{padding:'8px 12px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}}
                onMouseEnter={e=>e.currentTarget.style.background='#F9FAFB'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                <div style={{fontWeight:600,color:C.txt}}>{it.internal||it.name}</div>
                <div style={{fontSize:11,color:C.sub}}>{it.cat} · {it.stock||0} pcs in stock · cost {fmt(it.purch||0)}</div>
              </div>)}
            </div>}
          </div>}
      </div>
      <Inp label="Billed to party ₹ (0 if free)" value={billed} onChange={setBilled} type="number"/>
      <Inp label="Expense to book ₹" value={expense} onChange={v=>{setExpense(v);setExpTouched(true);}} type="number"/>
      <div style={{gridColumn:'1/-1'}}><Inp label="Notes (optional)" value={notes} onChange={setNotes} placeholder="e.g. PCB replaced under warranty"/></div>
    </Grid2>
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:16}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doSave}>Record</Btn>
    </div>
  </Modal>;
}

// ── ITEM MASTERS ─────────────────────────────────────────────────────────────

// ── DASHBOARD ─────────────────────────────────────────────────────────────────
// ── ACCOUNTS MODULE ───────────────────────────────────────────────────────────


// Quick-add party mini modal
function QuickAddPartyModal({defaultName, type='customer', onAdded, onClose}) {
  const [name,setName] = useState(defaultName||'');
  const [city,setCity] = useState('');
  const [route,setRoute] = useState('Raipur');
  const [credit,setCredit] = useState(30);
  const {toast,TC} = useToast();
  const save_party = () => {
    if (!name.trim()) return toast('Name required','error');
    const p = {id:uid('PTY'),name:name.trim(),city,route,credit:Number(credit)||30,ob:0,type,active:true};
    state.parties = [...state.parties, p];
    save.parties();
    toast((type==='supplier'?'Supplier':type==='transporter'?'Transporter':'Party')+' added ✓');
    onAdded(p);
  };
  return <Modal title={type==='supplier'?'Quick Add Supplier':type==='transporter'?'Quick Add Transporter':'Quick Add Party'} onClose={onClose} width={420}>
    <TC/>
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      <Inp label="Party Name" value={name} onChange={setName} required autoFocus/>
      <Grid2>
        <Inp label="City" value={city} onChange={setCity} placeholder="e.g. Raipur"/>
        <Sel label="Route" value={route} onChange={setRoute} options={[...ROUTES,'Other']}/>
      </Grid2>
      <Inp label="Credit Days" value={credit} onChange={v=>setCredit(Number(v)||30)} type="number"/>
      <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:4}}>
        <Btn onClick={onClose} variant="secondary" size="sm">Cancel</Btn>
        <Btn onClick={save_party} size="sm">Add Party</Btn>
      </div>
    </div>
  </Modal>;
}

function getAllCats() { return [...TXN_CATEGORIES, ...state.customCategories]; }
function getCatLabel(id) { return getAllCats().find(c=>c.id===id)?.label || id || '—'; }

function NewCategoryModal({onClose,onCreated}) {
  const [label,setLabel]=useState('');
  const [dir,setDir]=useState('out');
  const {toast,TC}=useToast();
  const doSave=()=>{
    if(!label.trim())return toast('Name required','error');
    const cat={id:'cc_'+uid(''),label:label.trim(),dir,party:null,icon:dir==='in'?'↑':'↓'};
    state.customCategories=[...state.customCategories,cat]; save.customCategories();
    toast('Category added ✓'); onCreated(cat);
  };
  return <Modal title="New Category" onClose={onClose} width={380}>
    <TC/>
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      <Inp label="Category Name" value={label} onChange={setLabel} placeholder="e.g. Repairs & Maintenance" required autoFocus/>
      <div>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Default Direction</label>
        <div style={{display:'flex',gap:6}}>
          {['in','out'].map(d=><button key={d} onClick={()=>setDir(d)} style={{flex:1,padding:'8px 10px',borderRadius:7,border:`1.5px solid ${dir===d?(d==='in'?C.green:C.red):C.bdr}`,background:dir===d?(d==='in'?C.greenSoft:C.redSoft):C.surf,color:dir===d?(d==='in'?C.green:C.red):C.sub,fontSize:13,fontWeight:700,cursor:'pointer',fontFamily:'inherit'}}>{d==='in'?'↑ Money In':'↓ Money Out'}</button>)}
        </div>
      </div>
      <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:4}}>
        <Btn onClick={onClose} variant="secondary" size="sm">Cancel</Btn>
        <Btn onClick={doSave} size="sm">Add Category</Btn>
      </div>
    </div>
  </Modal>;
}

function EditTxnModal({txn,onClose,onSaved}) {
  const allCats=getAllCats();
  const origMeta = txn.type==='transfer' ? {id:'transfer',label:'Transfer',dir:'contra',party:null}
    : txn.type==='party_payment' ? {id:'party_receipt',label:'Party Payment / Receipt',dir:'in',party:'customer'}
    : txn.type==='receipt' ? {id:'other_receipt',label:'Other Receipt',dir:'in',party:null}
    : (allCats.find(c=>c.id===txn.category) || {id:txn.category,label:getCatLabel(txn.category),dir:'out',party:null});
  // A transfer keeps being a transfer: without this, saving any edit turned it into a plain payment and the
  // destination account silently stopped receiving the money (an 80,000 cash drop on 20 Dec).
  const lockCategory = !!txn.partyId || txn.type==='transfer';
  const candidateCats = lockCategory ? [origMeta] : allCats.filter(c=>c.party===null&&c.id!=='transfer');
  const [categoryId,setCategoryId]=useState(origMeta.id);
  const catMeta = allCats.find(c=>c.id===categoryId) || origMeta;
  const initDir = origMeta.dir==='contra' ? 'contra' : (txn.amount>=0 ? origMeta.dir : (origMeta.dir==='in'?'out':'in'));
  const [dir,setDir]=useState(initDir);
  const [amount,setAmount]=useState(String(Math.abs(txn.amount)));
  const [date,setDate]=useState(txn.date);
  const [notes,setNotes]=useState(txn.notes||'');
  const {toast,TC}=useToast();

  const doSave=()=>{
    const amt=parseFloat(amount);
    if(!amt||amt<=0) return toast('Enter a valid amount','error');
    if(!date)return toast('Enter the date','error');
    const signedAmt = catMeta.dir==='contra' ? amt : (dir===catMeta.dir?amt:-amt);
    let savedType=txn.type, savedCategory=txn.category, savedSource=txn.source;
    if(!lockCategory){
      if(categoryId==='other_receipt'){ savedType='receipt'; savedCategory=undefined; savedSource='other'; }
      else { savedType='payment'; savedCategory=categoryId; savedSource=undefined; }
    }
    state.txns = state.txns.map(t=>t.id===txn.id?{...t,date,amount:signedAmt,notes,type:savedType,category:savedCategory,source:savedSource}:t);
    save.txns();
    state.payments = state.payments.map(p=>p.txnId===txn.id?{...p,date,amount:signedAmt,notes}:p);
    save.payments();
    state.supplierPayments = state.supplierPayments.map(p=>p.txnId===txn.id?{...p,date,amount:signedAmt,notes}:p);
    save.supplierPayments();
    toast('Updated ✓'); onSaved?.(); onClose();
  };

  return <Modal title="Edit Transaction" onClose={onClose} width={420}>
    <TC/>
    <div style={{display:'flex',flexDirection:'column',gap:12}}>
      <Inp label="Date" value={date} onChange={setDate} type="date"/>
      {lockCategory
        ? <div style={{fontSize:12,color:C.sub,background:'#F9FAFB',padding:'8px 12px',borderRadius:7,border:`1px solid ${C.bdr}`}}>
            Category: <b style={{color:C.txt}}>{origMeta.label}</b>{txn.partyName?<> — linked to <b style={{color:C.txt}}>{txn.partyName}</b></>:''}
            <div style={{fontSize:11,color:C.muted,marginTop:2}}>{txn.type==='transfer'?'Transfers keep their type — delete and re-enter to change the accounts.':'Party-linked entries keep their category — delete and re-enter to change the party.'}</div>
          </div>
        : <div>
            <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Category</label>
            <select value={categoryId} onChange={e=>{setCategoryId(e.target.value);const m=allCats.find(c=>c.id===e.target.value);setDir(m?.dir||'out');}}
              style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'inherit',color:C.txt,boxSizing:'border-box'}}>
              {candidateCats.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </div>}
      {catMeta.dir!=='contra'&&<div>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Direction</label>
        <div style={{display:'flex',gap:6}}>
          {['in','out'].map(d=><button key={d} onClick={()=>setDir(d)} style={{flex:1,padding:'7px 10px',borderRadius:7,border:`1.5px solid ${dir===d?(d==='in'?C.green:C.red):C.bdr}`,background:dir===d?(d==='in'?C.greenSoft:C.redSoft):C.surf,color:dir===d?(d==='in'?C.green:C.red):C.sub,fontSize:12,fontWeight:700,cursor:'pointer',fontFamily:'inherit'}}>{d==='in'?'↑ Money In':'↓ Money Out'}</button>)}
        </div>
      </div>}
      <Inp label="Amount ₹" value={amount} onChange={setAmount} type="number"/>
      <Inp label="Notes" value={notes} onChange={setNotes}/>
      <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:4}}>
        <Btn onClick={onClose} variant="secondary" size="sm">Cancel</Btn>
        <Btn onClick={doSave} size="sm">Save Changes</Btn>
      </div>
    </div>
  </Modal>;
}

// Shown in place of Accounts/Reports/Insights/Team for staff accounts —
// small inline placeholder rather than hiding the route entirely, so a
// staff member who lands here (e.g. stale bookmark/hash) gets an explanation
// instead of a blank screen.
function RestrictedAccess(){
  return <div style={{display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',
    gap:10,padding:'60px 20px',textAlign:'center'}}>
    <div style={{fontSize:32}}>🔒</div>
    <div style={{fontSize:15,fontWeight:700,color:C.txt}}>Owners only</div>
    <div style={{fontSize:13,color:C.sub,maxWidth:320}}>This section is restricted to the account owner. Ask an owner if you need access.</div>
  </div>;
}

// Owner-only: manage who can sign in and at what role. Actual login
// creation (Supabase Auth user) must still happen once in the Supabase
// dashboard — the anon key the app ships with cannot create auth users —
// this screen only manages the role row that governs what a signed-in
// email can see, kept in sync via the normal save.users()/kv_store path.
function TeamModule(){
  const {toast,TC} = useToast();
  const mobile = useIsMobile();
  const [,setTick] = useState(0);
  const bump = () => setTick(t=>t+1);
  const [email,setEmail] = useState('');
  const [role,setRole] = useState('staff');

  const addUser = () => {
    const e = email.trim().toLowerCase();
    if (!e) { toast('Enter an email','error'); return; }
    if (state.users.some(u=>(u.email||'').toLowerCase()===e)) { toast('Already added','error'); return; }
    state.users = [...state.users, { id: uid('USR'), email: e, role, createdAt: new Date().toISOString() }];
    save.users();
    setEmail(''); setRole('staff');
    toast('Team member added');
    bump();
  };
  const removeUser = (id) => {
    const u = state.users.find(x=>x.id===id);
    if (u && u.role==='owner' && state.users.filter(x=>x.role==='owner').length<=1) {
      toast('Cannot remove the last owner','error'); return;
    }
    state.users = state.users.filter(x=>x.id!==id);
    save.users();
    bump();
  };
  const changeRole = (id, newRole) => {
    const u = state.users.find(x=>x.id===id);
    if (u && u.role==='owner' && newRole!=='owner' && state.users.filter(x=>x.role==='owner').length<=1) {
      toast('Cannot demote the last owner','error'); return;
    }
    state.users = state.users.map(x=>x.id===id?{...x,role:newRole}:x);
    save.users();
    bump();
  };

  return <div>
    <TC/>
    <SectionHead title="Team" sub="Owner vs Staff access for this account"/>

    <div style={{background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:8,padding:16,marginBottom:18}}>
      <div style={{fontSize:12,fontWeight:700,color:C.sub,marginBottom:8}}>HOW TO ADD A STAFF LOGIN</div>
      <ol style={{margin:0,paddingLeft:18,fontSize:12.5,color:C.sub,lineHeight:1.7}}>
        <li>In the Supabase dashboard, go to <b>Authentication → Users → Add user</b> and create a login (email + password) for the staff member. This is a one-time step per person and must be done from the dashboard — the app itself cannot create logins.</li>
        <li>Come back here and add their email below with role <b>Staff</b>. They can then sign in with the password you set for them.</li>
      </ol>
    </div>

    <Grid2>
      <Inp label="Email" value={email} onChange={setEmail} placeholder="staff@example.com"/>
      <Sel label="Role" value={role} onChange={setRole} options={[{value:'staff',label:'Staff'},{value:'owner',label:'Owner'}]}/>
    </Grid2>
    <div style={{marginTop:12}}><Btn onClick={addUser}>+ Add team member</Btn></div>

    <div style={{marginTop:24}}>
      <SectionHead title="Members" sub={`${state.users.length} total`}/>
      <CardTable
        mobile={mobile}
        emptyLabel="No team members yet — this account is open to anyone who signs in."
        keyFn={u=>u.id}
        rows={state.users}
        columns={[
          {key:'email',label:'Email',render:u=>u.email},
          {key:'role',label:'Role',render:u=><Sel value={u.role} onChange={r=>changeRole(u.id,r)} options={[{value:'staff',label:'Staff'},{value:'owner',label:'Owner'}]}/>},
          {key:'createdAt',label:'Added',render:u=>u.createdAt?fmtD(u.createdAt.slice(0,10)):'—'},
          {key:'actions',label:'',align:'right',render:u=><Btn variant="danger" size="sm" onClick={()=>removeUser(u.id)}>Remove</Btn>},
        ]}
      />
    </div>
  </div>;
}

function AccountsModule() {
  // ── FORM STATE — category/account/date persist between saves ──────────────
  // Category is chosen AFTER the party / description: picking a party or a known description fills it in
  // (customer → receipt, supplier → vendor payment, …). '' = not chosen yet — Save asks for one.
  const [categoryId,setCategoryId] = useState('');
  const [dir,setDir]         = useState('out');
  // Last date (today only) and last account used are remembered for the next entry.
  const [date,setDate]       = useState(()=>lastUsed('acctDate',null,{sameDayOnly:true})||today());
  const [account,setAccount] = useState(()=>{const a=lastUsed('acctAccount',null);return a&&ACCOUNTS.some(x=>x.id===a)?a:'cash';});
  const [toAccount,setToAcc] = useState(()=>{const a=lastUsed('acctAccount',null);return a==='upkaran'?(ACCOUNTS.find(x=>x.id!=='upkaran')?.id||'cash'):'upkaran';});
  useEffect(()=>{ if(/^\d{4}-\d{2}-\d{2}$/.test(date))rememberLast('acctDate',date); },[date]);
  useEffect(()=>{ rememberLast('acctAccount',account); },[account]);
  // ── cleared on each save ─────────────────────────────────────────────────
  const [amount,setAmount]   = useState('');
  const [payee,setPayee]     = useState('');
  const [partyId,setPId]     = useState('');
  const [pq,setPq]           = useState('');
  const [pIdx,setPIdx]       = useState(0);
  const [notes,setNotes]     = useState('');
  useUnsavedGuard(!!amount||!!partyId||!!payee||!!pq||!!notes);     // a half-typed entry must survive another tab's saves
  const [selInvIds,setSelInvIds] = useState([]);   // selected invoice dates for this payment
  const [discount,setDiscount]   = useState({});   // per-invoice discount {disc_DATE: amount}
  const [supplierDiscount,setSupplierDiscount] = useState('');   // aggregate write-off against a vendor payment
  // Repair expenditure: same per-invoice mechanic as discount (reduces the
  // bill), but reimburses a customer for warranty repairs they paid for
  // themselves rather than forgiving old debt — so it also books a real
  // expense (repairExpOv lets that expense amount be edited separately from
  // what's deducted from the bill, defaulting to match it).
  const [repair,setRepair]       = useState({});   // per-invoice {rep_DATE: amount deducted from bill}
  const [repairExpOv,setRepairExpOv] = useState({}); // per-invoice {rep_DATE: expense override, defaults to repair amount}
  // ── UI state ─────────────────────────────────────────────────────────────
  const [ledger,setLedger]   = useState(null);
  const [quickAdd,setQuickAdd] = useState(null);
  const [newCat,setNewCat]   = useState(false);
  const [editTxn,setEditTxn] = useState(null);
  const [showReturn,setShowReturn] = useState(false);
  const [editReturnSale,setEditReturnSale] = useState(null);
  const [catLedger,setCatLedger] = useState(null);
  const [catFilter,setCatFilter] = useState('');
  const [srch,setSrch]       = useState('');
  const [page,setPage]       = useState(0);
  const [_fvAcc, _setFvAcc] = useState(0);
  const forceUpdate = () => _setFvAcc(v => v+1);
  const [showBankImport,setShowBankImport] = useState(false);
  const PAGE = 30;
  const {toast,TC} = useToast();
  const mobile = useIsMobile();

  const allCats = useMemo(()=>getAllCats(),[state.customCategories.length]);
  const NO_CAT = {id:'',label:'Category',dir:'out',party:null,icon:''};
  const catMeta = useMemo(()=>allCats.find(c=>c.id===categoryId)||NO_CAT,[allCats,categoryId]);
  const isTransfer  = categoryId==='transfer';
  const partyKind    = catMeta.party;
  const isSupplier    = partyKind==='supplier';
  const isTransporter = partyKind==='transporter';
  const isCustomerParty = partyKind==='customer';
  const isParty  = !!partyKind;

  // Does a party of this type belong under a category whose party kind is `kind`?
  const partyFits = (p,kind) => !!p&&(kind==='customer'?(p.type==='customer'||p.type==='both'):kind==='supplier'?(p.type==='supplier'||p.type==='both'):kind==='transporter'?p.type==='transporter':false);
  const chooseCategory = (id,keepParty) => {
    if(id==='__new__'){ setNewCat(true); return; }
    setCategoryId(id);
    const m=allCats.find(c=>c.id===id);
    setDir(m?.dir==='contra'?'contra':(m?.dir||'out'));
    // The text typed in Party / Description stays. A selected party stays only if it fits the new category;
    // otherwise it is dropped and its name becomes the description.
    const sp=keepParty||state.parties.find(p=>p.id===partyId);
    if(!(m&&m.party&&partyFits(sp,m.party))){ if(sp&&!keepParty){ setPayee(sp.name); setPq(sp.name); } setPId(''); }
    setSelInvIds([]); setDiscount({}); setSupplierDiscount(''); setRepair({}); setRepairExpOv({});
    // Switching into Transfer with From/To already pointing at the same
    // account (e.g. left over from before this category was picked) would
    // hit the same "From and To must differ" trap fixed on the From-Account
    // select below — same fix, applied at the other entry point.
    if(id==='transfer'&&account===toAccount){
      const fallback=ACCOUNTS.find(a=>a.id!==account);
      if(fallback)setToAcc(fallback.id);
    }
  };
  const categoryTypeahead = useCategoryTypeahead(allCats, chooseCategory);
  const catFilterTypeahead = useCategoryTypeahead(allCats, id=>{setCatFilter(id);setPage(0);});

  // Inlined rather than calling the module-level isCustomerParty/isSupplierParty
  // helpers — this component has its own *local* `isCustomerParty` const
  // (partyKind==='customer', below) that shadows the outer function name
  // throughout this scope, so calling the helper by name here would actually
  // invoke that local boolean instead.
  const custs    = useMemo(()=>state.parties.filter(p=>p.type==='customer'||p.type==='both'),[state.parties.length]);
  const supps    = useMemo(()=>state.parties.filter(p=>p.type==='supplier'||p.type==='both'),[state.parties.length]);
  const transporters = useMemo(()=>state.parties.filter(p=>p.type==='transporter'),[state.parties.length]);
  const selParty = useMemo(()=>state.parties.find(p=>p.id===partyId),[partyId,state.parties.length]);
  const partyOD  = useMemo(()=>{
    if(!selParty) return 0;
    // 'both'-type parties show the one netted balance (per the single-ledger
    // redesign) regardless of which side of the form (sale/purchase) is open,
    // rather than the one-sided customer/supplier figure.
    if(selParty.type==='both') return getPartyNetBal(selParty.id);
    if(isSupplier||isTransporter) return getSupplierBal(selParty.id);
    return getCustomerBal(selParty.id);
  },[selParty?.id,isSupplier,isTransporter,state.sales.length,state.payments.length,state.txns.length,state.purchases.length,state.supplierPayments.length,state.freightCharges.length]);
  const partyBills = useMemo(()=>{
    if(!selParty) return [];
    if(isSupplier||isTransporter) return getSupplierBills(selParty);
    return getPartyBills(selParty);
  },[selParty?.id,isSupplier,isTransporter,state.sales.length,state.payments.length,state.purchases.length,state.freightCharges.length,state.supplierPayments.length]);
  // Returns recorded for this party, so a mis-entered return (wrong invoice,
  // wrong qty) can be corrected right here instead of hunting for it in the
  // Sales Log — surfaced wherever it's created (via "+ Add Return" above).
  const partyReturns = useMemo(()=>{
    if(!selParty||isSupplier||isTransporter) return [];
    return state.sales.filter(s=>s.partyId===selParty.id&&s.type==='return').sort((a,b)=>b.date.localeCompare(a.date)||(b.createdAt||'').localeCompare(a.createdAt||''));
  },[selParty?.id,isSupplier,isTransporter,state.sales.length]);
  // ── Party / Description suggestions (one box for both) ─────────────────────
  // Picking a party fills the category from its role; picking a known description fills the category it was
  // last booked under. Anything else is kept as free text and the category is chosen by hand.
  const PARTY_ROLE_LABEL = {party_receipt:'Customer · receipt',vendor:'Supplier · payment',transporter_payment:'Transporter · payment'};
  const descIndex = useMemo(()=>{
    const m=new Map();
    for(const t of state.txns){
      if(t.partyId||t.type==='transfer'||t.type==='party_payment') continue;
      const name=(t.payee||'').trim(); if(!name) continue;
      const cat=t.type==='receipt'?'other_receipt':t.category; if(!cat) continue;
      const k=name.toLowerCase(); const cur=m.get(k)||{name,cats:new Map(),count:0,lastDate:''};
      cur.cats.set(cat,(cur.cats.get(cat)||0)+1); cur.count++; if(t.date>cur.lastDate)cur.lastDate=t.date; m.set(k,cur);
    }
    const out=[...m.values()].map(d=>({name:d.name,cat:[...d.cats.entries()].sort((a,b)=>b[1]-a[1])[0][0],count:d.count,lastDate:d.lastDate}))
      .sort((a,b)=>b.count-a.count||b.lastDate.localeCompare(a.lastDate));
    // starter items (Grocery, Hotel, …): only those that belong to ONE category can pick it automatically
    const where=new Map();
    for(const [cid,names] of Object.entries(PAYEE_ITEM_DEFAULTS)) for(const n of names){ const k=n.toLowerCase(); (where.get(k)||where.set(k,{n,cs:[]}).get(k)).cs.push(cid); }
    const have=new Set(out.map(d=>d.name.toLowerCase()));
    for(const {n,cs} of where.values()) if(cs.length===1&&!have.has(n.toLowerCase())) out.push({name:n,cat:cs[0],count:0,lastDate:''});
    return out;
  },[state.txns.length]);
  const sugg = useMemo(()=>{
    const q=pq.trim().toLowerCase();
    const rows=[];
    if(q){
      const roles=p=>p.type==='both'?['party_receipt','vendor']:p.type==='supplier'?['vendor']:p.type==='transporter'?['transporter_payment']:['party_receipt'];
      state.parties.filter(p=>p.active!==false&&(p.name.toLowerCase().includes(q)||(p.city||'').toLowerCase().includes(q)))
        .sort((x,y)=>(y.name.toLowerCase().startsWith(q)-x.name.toLowerCase().startsWith(q))||x.name.localeCompare(y.name))
        .slice(0,7).forEach(p=>roles(p).forEach(cat=>rows.push({kind:'party',p,cat,key:p.id+':'+cat})));
      // a category already chosen by hand? show matching-role parties first
      if(categoryId) rows.sort((x,y)=>((y.cat===categoryId)-(x.cat===categoryId)));
    }
    const descs=(q?descIndex.filter(d=>d.name.toLowerCase().includes(q)):descIndex).slice(0,q?6:8);
    descs.forEach(d=>rows.push({kind:'desc',d,key:'d:'+d.name}));
    if(q.length>=2&&!rows.some(r=>r.kind==='party')){
      const types=isSupplier?['supplier']:isTransporter?['transporter']:isCustomerParty?['customer']:['customer','supplier'];
      types.forEach(t=>rows.push({kind:'add',type:t,key:'add:'+t}));
    }
    return rows;
  },[pq,descIndex,state.parties.length,categoryId,isSupplier,isTransporter,isCustomerParty]);
  const pickParty = (p,cat) => { chooseCategory(cat,p); setPId(p.id); setPq(''); setPayee(''); setPIdx(0); foc('acct-amount'); };
  const pickDesc = d => { if(d.cat)chooseCategory(d.cat); else setPId(''); setPq(d.name); setPayee(d.name); setPIdx(0); foc('acct-amount'); };
  const pickRow = r => { if(!r)return; if(r.kind==='party')pickParty(r.p,r.cat); else if(r.kind==='desc')pickDesc(r.d); else if(r.kind==='add')setQuickAdd({name:pq,type:r.type}); };
  // A discount/write-off can be recorded on its own, with no cash actually
  // changing hands — e.g. writing off the last ₹630 of an old invoice — so
  // Save must accept that case even though the Amount field is 0.
  const discTotal=Object.values(discount||{}).reduce((s,v)=>s+(parseFloat(v)||0),0);
  const suppDiscTotal=parseFloat(supplierDiscount)||0;
  const repairTotal=Object.values(repair||{}).reduce((s,v)=>s+(parseFloat(v)||0),0);
  const canSave=(parseFloat(amount)||0)>0||(isCustomerParty&&discTotal>0)||(isSupplier&&suppDiscTotal>0)||(isCustomerParty&&repairTotal>0);

  const balances = useMemo(()=>ACCOUNTS.map(a=>({...a,bal:getAccBal(a.id)})),[state.txns.length,state.payments.length]);
  const totalBal = balances.reduce((s,a)=>s+a.bal,0);
  const allTxns  = useMemo(()=>[...state.txns].sort((a,b)=>b.date.localeCompare(a.date)||((b.createdAt||'').localeCompare(a.createdAt||''))),[state.txns.length,_fvAcc]);
  const matchesCat = (t,cid) => {
    if(!cid) return true;
    if(cid==='party_receipt') return t.type==='party_payment';
    if(cid==='other_receipt') return t.type==='receipt';
    if(cid==='transfer') return t.type==='transfer';
    return t.category===cid;
  };
  const filtered = useMemo(()=>allTxns.filter(t=>matchesCat(t,catFilter)&&(!srch||(t.payee||'').toLowerCase().includes(srch.toLowerCase())||(t.partyName||'').toLowerCase().includes(srch.toLowerCase()))),[allTxns,catFilter,srch]);
  const catTotals = useMemo(()=>{
    if(!catFilter) return null;
    let inSum=0,outSum=0;
    for(const t of filtered){
      const out=(t.type==='payment')===(t.amount>=0);
      if(out) outSum+=Math.abs(t.amount); else inSum+=Math.abs(t.amount);
    }
    return {inSum,outSum,net:inSum-outSum};
  },[filtered,catFilter]);
  const pageData = filtered.slice(page*PAGE,(page+1)*PAGE);
  const totalPages = Math.ceil(filtered.length/PAGE);

  // Focus helpers
  const foc = id => setTimeout(()=>{const el=document.getElementById(id);if(el){el.focus();if(el.tagName==='INPUT')el.select();}},40);
  useEffect(()=>{foc('acct-date');},[]);

  // Advancing date with arrow keys - handled natively by browser's date input
  // Only intercept Enter to advance to next field
  const dateKey = e => {
    if(e.key==='Enter'){e.preventDefault();nextFocus('date');}
  };

  // Cursor flow: date → party/description → amount → category → account → notes → save
  const FIELD_ORDER = ['date','party','amount','category','account','notes'];
  const nextFocus = cur => {
    const idx = FIELD_ORDER.indexOf(cur);
    const next = FIELD_ORDER[idx+1];
    if(next) foc('acct-'+next);
  };

  const enterFrom = field => e => {
    if(e.key==='Enter'){e.preventDefault();nextFocus(field);}
  };
  const selKey = field => e => {
    if(e.key==='Enter'){e.preventDefault();nextFocus(field);}
  };

  // Clear transient fields on save (keep date/category/account) — direction is
  // NOT kept: it always resets to the category's default so a manual override
  // used for one entry never silently carries over to the next.
  const clearTransient = () => {
    setAmount('');setPayee('');setPId('');setPq('');setPIdx(0);setNotes('');setSelInvIds([]);setDiscount({});setSupplierDiscount('');setRepair({});setRepairExpOv({});
    setCategoryId('');setDir('out');        // the next entry's party / description picks its own category
    foc('acct-party');
  };

  const doSave = () => {
    const amtRaw=parseFloat(amount)||0;
    if(!canSave) return toast('Enter a valid amount or discount','error');
    if(!date) return toast('Enter the date','error');
    if(!categoryId){ toast('Choose a category','error'); foc('acct-category'); return; }
    if(isTransfer&&account===toAccount) return toast('From and To must differ','error');
    // A party-type category (supplier/customer/transporter payment) with text
    // typed into the party box but never actually selected from the dropdown
    // leaves partyId empty. Every write below is gated on `&&partyId`, so
    // without this check the generic txn still saves and shows "Saved ✓" —
    // silently dropping the party attribution instead of erroring. Block it
    // here instead, with an explicit message, so it can't happen unnoticed.
    if(isParty&&!partyId) return toast('Select the party from the dropdown before saving','error');

    // The cash-movement side is entirely optional — a discount/write-off can
    // stand alone with no payment attached (amtRaw===0), e.g. writing off the
    // last ₹630 of an old invoice with nothing actually paid.
    if(amtRaw>0){
      const signedAmt = isTransfer ? amtRaw : (dir===catMeta.dir?amtRaw:-amtRaw);

      let savedType,savedCategory,savedSource;
      if(isTransfer) savedType='transfer';
      else if(categoryId==='party_receipt') savedType='party_payment';
      else if(categoryId==='other_receipt'){ savedType='receipt'; savedSource='other'; }
      else { savedType='payment'; savedCategory=categoryId; }

      const t={
        id:uid('TXN'),date,type:savedType,account,
        toAccount:isTransfer?toAccount:undefined,
        amount:signedAmt,
        payee:(savedType==='party_payment'||isSupplier||isTransporter)?(selParty?.name||''):(payee||''),
        partyId:isParty?partyId:undefined,
        partyName:selParty?.name||undefined,
        category:savedCategory,
        source:savedSource,
        notes,createdAt:new Date().toISOString(),
      };
      state.txns=[t,...state.txns]; save.txns();
      if((isSupplier||isTransporter)&&partyId){
        const sp={id:uid('SPMT'),txnId:t.id,date,partyId,partyName:selParty?.name||'',amount:signedAmt,account,notes};
        state.supplierPayments=[sp,...state.supplierPayments]; save.supplierPayments();
      } else if(isParty&&partyId){
        const pmt={id:uid('PMT'),txnId:t.id,date,partyId,partyName:selParty?.name||'',amount:signedAmt,account,notes};
        state.payments=[pmt,...state.payments]; save.payments();
      }
    }
    // Also save discount/write-off if entered (customer invoices only)
    const disc=isCustomerParty?discTotal:0;
    if(disc>0&&partyId){
      // The discount state keys are 'disc_'+bill.key, and bill.key is itself
      // '(N|H)_<date>_<index>' (see getPartyBills) — pull just the date back
      // out rather than feeding the whole key to fmtD, which silently renders
      // as "Invalid Date" for anything that isn't a bare YYYY-MM-DD string.
      const wo={id:uid('WO'),type:'writeoff',date,partyId,partyName:selParty?.name||'',amount:disc,account:'writeoff',notes:'Discount/write-off '+Object.entries(discount||{}).filter(([,v])=>parseFloat(v)>0).map(([k,v])=>{const m=k.match(/\d{4}-\d{2}-\d{2}/);return(m?fmtD(m[0]):'')+' ₹'+v;}).join(', '),createdAt:new Date().toISOString()};
      state.txns=[wo,...state.txns]; save.txns();
      const woPmt={id:uid('WOP'),txnId:wo.id,date,partyId,partyName:selParty?.name||'',amount:disc,account:'writeoff',notes:'Discount write-off'};
      state.payments=[woPmt,...state.payments]; save.payments();
    }
    // Repair expenditure: reduces the bill exactly like a discount (same
    // 'writeoff' account, no real cash involved) but additionally books a
    // repairExpenses record per invoice — kept separate from the discount
    // write-off above so P&L can report warranty cost as its own line.
    if(isCustomerParty&&repairTotal>0&&partyId){
      const wo={id:uid('WO'),type:'writeoff',date,partyId,partyName:selParty?.name||'',amount:repairTotal,account:'writeoff',notes:'Repair expenditure '+Object.entries(repair||{}).filter(([,v])=>parseFloat(v)>0).map(([k,v])=>{const m=k.match(/\d{4}-\d{2}-\d{2}/);return(m?fmtD(m[0]):'')+' ₹'+v;}).join(', '),createdAt:new Date().toISOString()};
      state.txns=[wo,...state.txns]; save.txns();
      const woPmt={id:uid('WOP'),txnId:wo.id,date,partyId,partyName:selParty?.name||'',amount:repairTotal,account:'writeoff',notes:'Repair expenditure adjustment'};
      state.payments=[woPmt,...state.payments]; save.payments();
      Object.entries(repair||{}).forEach(([k,v])=>{
        const amt=parseFloat(v)||0;
        if(amt<=0)return;
        const m=k.match(/\d{4}-\d{2}-\d{2}/);
        const expAmt=parseFloat(repairExpOv[k])||amt;
        recordRepairExpense({partyId,partyName:selParty?.name||'',date,itemId:'',itemName:'',qty:0,billedAmount:0,expenseAmount:expAmt,source:'payment',linkedTxnId:wo.id,notes:'Reimbursed against '+(m?fmtD(m[0]):'')+' invoice'});
      });
    }
    // Purchase-side write-off (reduces what we owe a supplier — no per-invoice
    // breakdown exists for purchases, so this is a single aggregate amount
    // rather than the per-invoice discount customers get).
    const suppDisc=isSupplier?suppDiscTotal:0;
    if(suppDisc>0&&partyId){
      const wo={id:uid('WO'),type:'writeoff',date,partyId,partyName:selParty?.name||'',amount:suppDisc,account:'writeoff',notes:'Purchase discount/write-off',createdAt:new Date().toISOString()};
      state.txns=[wo,...state.txns]; save.txns();
      const woSp={id:uid('SPMT'),txnId:wo.id,date,partyId,partyName:selParty?.name||'',amount:suppDisc,account:'writeoff',notes:'Purchase discount write-off'};
      state.supplierPayments=[woSp,...state.supplierPayments]; save.supplierPayments();
    }
    toast('Saved ✓'); forceUpdate(n=>n+1); clearTransient();
  };

  const deleteTxn = id => {
    if(!requireOwner(toast))return;
    if(!window.confirm('Delete?')) return;
    state.txns=state.txns.filter(t=>t.id!==id); save.txns();
    state.payments=state.payments.filter(p=>p.txnId!==id); save.payments();
    state.supplierPayments=state.supplierPayments.filter(p=>p.txnId!==id); save.supplierPayments();
    forceUpdate(n=>n+1);
  };

  const TYPE_LABEL={receipt:'Receipt',payment:'Expense',transfer:'Transfer',party_payment:'Party Pmt'};
  const TYPE_COLOR={receipt:C.green,payment:C.red,transfer:C.blue,party_payment:C.green};

  // Shared input style
  const fieldStyle = (active,extra={}) => ({
    width:'100%',padding:'9px 11px',borderRadius:7,fontFamily:'inherit',fontSize:13,outline:'none',
    border:`1.5px solid ${active?C.blue:C.bdr}`,background:C.surf,boxSizing:'border-box',...extra
  });
  const labelStyle = {fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.6,display:'block',marginBottom:4};

  const [focusedField,setFocused] = useState('date');

  return <div>
    <TC/>
    {ledger&&<AccountLedger accId={ledger} onClose={()=>setLedger(null)}/>}
    {quickAdd!==null&&<QuickAddPartyModal defaultName={quickAdd.name} type={quickAdd.type} onClose={()=>setQuickAdd(null)}
      onAdded={p=>{chooseCategory(quickAdd.type==='supplier'?'vendor':quickAdd.type==='transporter'?'transporter_payment':'party_receipt',p);setPId(p.id);setPq('');setPayee('');setQuickAdd(null);foc('acct-amount');}}/>}
    {showReturn&&<SalesReturnModal initialParty={selParty} initialDate={date} onClose={()=>setShowReturn(false)} onSaved={()=>{setShowReturn(false);forceUpdate(n=>n+1);}}/>}
    {editReturnSale&&<EditReturnModal sale={editReturnSale} onClose={()=>setEditReturnSale(null)} onSaved={()=>{setEditReturnSale(null);forceUpdate(n=>n+1);}}/>}

    {showBankImport&&<BankImportModal onClose={()=>setShowBankImport(false)} onDone={forceUpdate}/>}
    <PaymentDrafts onDone={()=>forceUpdate(n=>n+1)}/>
    <SectionHead title="Cash & Accounts" sub={`Net: ${fmt(totalBal)}`} action={<Btn onClick={()=>setShowBankImport(true)} variant="secondary" size="sm" icon="⬆">Import bank statement</Btn>}/>

    {/* Account balance cards */}
    <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(4,1fr)',gap:12,marginBottom:18}}>
      {balances.map(a=>(
        <div key={a.id} onClick={()=>setLedger(a.id)}
          style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'14px 16px',
            borderTop:`3px solid ${a.color}`,cursor:'pointer'}}
          {...(mobile?{}:{onMouseEnter:e=>e.currentTarget.style.boxShadow='0 4px 16px rgba(0,0,0,.1)',onMouseLeave:e=>e.currentTarget.style.boxShadow='none'})}>
          <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:4}}>{a.short}</div>
          <div style={{fontSize:20,fontWeight:800,color:a.bal>=0?a.color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(a.bal)}</div>
          <div style={{fontSize:10,color:C.muted,marginTop:2}}>OB {fmt(a.ob)}</div>
        </div>
      ))}
    </div>

    {/* ── INLINE ENTRY FORM — category-first: pick what it is, direction is auto-detected ── */}
    {/* No overflow:hidden so party dropdown shows above ledger */}
    <div style={{background:C.surf,borderRadius:10,border:`1px solid ${C.bdr}`,marginBottom:18}}>
      {newCat&&<NewCategoryModal onClose={()=>setNewCat(false)} onCreated={cat=>{setNewCat(false);chooseCategory(cat.id);}}/>}

      {/* Field row — order: Date | Party / Description | Amount | Category (auto) | Account | Notes | Save */}
      <div style={{padding:'16px 16px 16px',
        display:mobile?'flex':'grid',flexDirection:mobile?'column':undefined,
        gridTemplateColumns:mobile?undefined:'120px 1.7fr 120px 1.3fr 1fr 1fr auto',
        gridTemplateRows:mobile?undefined:'auto auto',gap:mobile?14:10,position:'relative'}}>

        {/* 1. DATE */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end'}}>
          <label style={labelStyle}>Date <span style={{color:C.muted,fontWeight:400}}>↑↓</span></label>
          <input id="acct-date" type="date" value={date} onChange={e=>setDate(e.target.value)}
            onKeyDown={dateKey} onFocus={()=>setFocused('date')} onBlur={()=>setFocused('')}
            style={fieldStyle(focusedField==='date')}/>
        </div>

        {/* 2. PARTY / DESCRIPTION — picking a party or a known description fills in the category */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end',position:'relative'}}>
          <label style={labelStyle}>Party / Description
            {!selParty&&<span style={{color:C.muted,fontWeight:400,marginLeft:5,fontSize:9}}>party name, or e.g. Milk / Salary — Ramesh</span>}
          </label>
          {selParty&&isParty
            ?<div style={{padding:'7px 11px',borderRadius:7,border:`1.5px solid ${C.green}`,background:C.greenSoft,display:'flex',alignItems:'center',gap:8,boxSizing:'border-box'}}>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontWeight:700,fontSize:13,color:C.txt,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{selParty.name}<span style={{fontSize:10,fontWeight:500,color:C.sub,marginLeft:6}}>{PARTY_ROLE_LABEL[categoryId]||''}</span></div>
                <div style={{fontSize:10,color:C.sub,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                  {selParty.city}{partyOD!==0?<span style={{color:partyOD>0?C.red:C.green,marginLeft:6}}>{partyOD>0?'OD '+fmt(partyOD):'Credit '+fmt(-partyOD)}</span>:''}
                </div>
              </div>
              <button onClick={()=>{setPId('');setPq('');setPayee('');setPIdx(0);setSelInvIds([]);setDiscount({});setCategoryId('');foc('acct-party');}}
                style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:18,padding:0,flexShrink:0,lineHeight:1}}>×</button>
            </div>
            :<input id="acct-party" autoComplete="off" autoCorrect="off"
              value={pq}
              onChange={e=>{ setPq(e.target.value); setPayee(e.target.value); setPIdx(0); }}
              onFocus={()=>setFocused('party')} onBlur={()=>setTimeout(()=>setFocused(''),150)}
              onKeyDown={e=>{
                if(e.key==='ArrowDown'){e.preventDefault();setPIdx(i=>Math.min(i+1,sugg.length-1));}
                else if(e.key==='ArrowUp'){e.preventDefault();setPIdx(i=>Math.max(i,1)-1);}
                else if(e.key==='Enter'){
                  e.preventDefault();
                  const r=sugg[pIdx]||sugg[0];
                  // pick the highlighted party / description; "+ Add new party" only by Enter once a party category is chosen
                  if(pq.trim()&&r&&(r.kind!=='add'||isParty)) pickRow(r);
                  else foc('acct-amount');
                }
              }}
              placeholder="Type a party name, or a description…"
              style={fieldStyle(focusedField==='party')}/>}
          {/* Combined dropdown — parties (with role) and past descriptions */}
          {!selParty&&focusedField==='party'&&sugg.length>0&&(
            <div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,
              border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:2000,
              boxShadow:'0 12px 32px rgba(0,0,0,.18)',overflow:'hidden',maxHeight:260,overflowY:'auto'}}>
              {sugg.map((r,i)=>{
                const base={padding:'8px 14px',cursor:'pointer',background:i===pIdx?C.blueSoft:'transparent',borderBottom:`1px solid ${C.bdr}`,fontSize:13};
                if(r.kind==='party'){
                  const od=r.p.type==='both'?getPartyNetBal(r.p.id):(r.cat!=='party_receipt')?getSupplierBal(r.p.id):getCustomerBal(r.p.id);
                  return <div key={r.key} onMouseDown={()=>pickParty(r.p,r.cat)} onMouseEnter={()=>setPIdx(i)} style={base}>
                    <span style={{fontWeight:600,color:C.txt}}>{r.p.name}</span>
                    <span style={{fontSize:11,color:C.sub,marginLeft:8}}>{r.p.city}</span>
                    <span style={{fontSize:10,marginLeft:8,padding:'1px 6px',borderRadius:8,background:r.cat==='party_receipt'?C.greenSoft:C.redSoft,color:r.cat==='party_receipt'?C.green:C.red,fontWeight:700}}>{PARTY_ROLE_LABEL[r.cat]}</span>
                    {od!==0&&<span style={{fontSize:11,color:od>0?C.red:C.green,marginLeft:8,fontWeight:600}}>{od>0?'OD '+fmt(od):'Cr '+fmt(-od)}</span>}
                  </div>;
                }
                if(r.kind==='desc') return <div key={r.key} onMouseDown={()=>pickDesc(r.d)} onMouseEnter={()=>setPIdx(i)} style={{...base,display:'flex',justifyContent:'space-between',gap:8}}>
                  <span style={{fontWeight:600,color:C.txt}}>{r.d.name}</span>
                  <span style={{fontSize:11,color:C.muted,whiteSpace:'nowrap'}}>{(allCats.find(c=>c.id===r.d.cat)?.label)||''}{r.d.count>0?' · used '+r.d.count+'×':' · suggestion'}</span>
                </div>;
                return <div key={r.key} onMouseDown={()=>pickRow(r)} onMouseEnter={()=>setPIdx(i)} style={{...base,color:C.blue,fontWeight:600,background:C.blueSoft}}>
                  + Add "{pq}" as new {r.type}
                </div>;
              })}
            </div>
          )}
        </div>

        {/* 3. AMOUNT */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end'}}>
          <label style={labelStyle}>Amount ₹ <span style={{color:C.muted,fontWeight:400}}>e.g. 5000</span></label>
          <div style={{position:'relative'}}>
            <span style={{position:'absolute',left:9,top:'50%',transform:'translateY(-50%)',fontWeight:800,color:C.sub,fontSize:13,pointerEvents:'none'}}>₹</span>
            <input id="acct-amount" type="number" value={amount} onChange={e=>setAmount(e.target.value)}
              onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();foc('acct-category');}}}
              onFocus={()=>setFocused('amount')} onBlur={()=>setFocused('')}
              placeholder="0"
              style={{...fieldStyle(focusedField==='amount'),paddingLeft:22,fontSize:15,fontWeight:700}}/>
          </div>
        </div>

        {/* 4. CATEGORY — filled in from the party / description; change it here if it's wrong */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end'}}>
          <label style={labelStyle}>Category{categoryId&&<span style={{color:C.muted,fontWeight:400,marginLeft:5,fontSize:9}}>auto · change if wrong</span>}</label>
          <select id="acct-category" value={categoryId} onChange={e=>chooseCategory(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();foc('acct-account');}else categoryTypeahead(e);}}
            onFocus={()=>setFocused('category')} onBlur={()=>setFocused('')}
            style={fieldStyle(focusedField==='category',{color:categoryId?C.txt:C.muted,...(!categoryId&&(parseFloat(amount)||0)>0?{border:`1.5px solid ${C.amber}`}:{})})}>
            {!categoryId&&<option value="">— choose —</option>}
            {allCats.map(cx=><option key={cx.id} value={cx.id}>{cx.icon} {cx.label}</option>)}
            <option value="__new__">+ New Category…</option>
          </select>
          {/* Direction toggle — a row lower, under Category, so it never disturbs the main row's alignment */}
          {categoryId&&!isTransfer&&<div style={{display:'flex',gap:mobile?6:4,marginTop:5}}>
            {['in','out'].map(d=><button key={d} onClick={()=>setDir(d)} type="button" style={{
              flex:1,padding:mobile?'7px 6px':'3px 6px',borderRadius:5,border:`1px solid ${dir===d?(d==='in'?C.green:C.red):C.bdr}`,
              background:dir===d?(d==='in'?C.greenSoft:C.redSoft):'transparent',
              color:dir===d?(d==='in'?C.green:C.red):C.muted,fontSize:mobile?12:10,fontWeight:700,cursor:'pointer',fontFamily:'inherit'}}>
              {d==='in'?'↑ In':'↓ Out'}
            </button>)}
          </div>}
          {categoryId&&!isTransfer&&dir!==catMeta.dir&&<div style={{fontSize:9,color:C.amber,fontWeight:700,marginTop:4}}>⚠ Unusual for {catMeta.label} — normally {catMeta.dir==='in'?'In':'Out'}</div>}
          {isTransfer&&<div style={{fontSize:9,color:C.muted,marginTop:4}}>Contra — moves between your own accounts</div>}
        </div>

        {/* 5. ACCOUNT (+ To Account for a transfer) */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end'}}>
          <label style={labelStyle}>{isTransfer?'From Account':'Account'}</label>
          <select id="acct-account" value={account} onChange={e=>{
              const newAcc=e.target.value;
              setAccount(newAcc);
              // "To Account" only ever renders accounts other than the current
              // "From Account", so if From is changed to match whatever To
              // already was, To's rendered value silently falls out of sync
              // with its own state (the option it's bound to disappears from
              // the list) — Save then compares the two *state* values, sees
              // them still equal, and refuses with "From and To must differ"
              // even though the dropdowns looked fine. Nudge To off of it here.
              if(isTransfer&&newAcc===toAccount){
                const fallback=ACCOUNTS.find(a=>a.id!==newAcc);
                if(fallback)setToAcc(fallback.id);
              }
            }}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();foc(isTransfer?'acct-toacc':'acct-notes');}}}
            onFocus={()=>setFocused('account')} onBlur={()=>setFocused('')}
            style={fieldStyle(focusedField==='account',{color:C.txt})}>
            {ACCOUNTS.map(a=><option key={a.id} value={a.id}>{a.icon} {a.short} {fmt(getAccBal(a.id))}</option>)}
          </select>
          {isTransfer&&<div style={{marginTop:6}}>
            <label style={labelStyle}>To Account</label>
            <select id="acct-toacc" value={toAccount} onChange={e=>setToAcc(e.target.value)}
              onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();foc('acct-notes');}}}
              style={fieldStyle(false,{color:C.txt})}>
              {ACCOUNTS.filter(a=>a.id!==account).map(a=><option key={a.id} value={a.id}>{a.icon} {a.short}</option>)}
            </select>
          </div>}
        </div>

        {/* 6. NOTES */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end'}}>
          <label style={labelStyle}>Notes <span style={{color:C.muted,fontWeight:400}}>optional</span></label>
          <input id="acct-notes" value={notes} onChange={e=>setNotes(e.target.value)}
            onFocus={()=>setFocused('notes')} onBlur={()=>setFocused('')}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();doSave();}}}
            placeholder="Inv # / reference"
            style={fieldStyle(focusedField==='notes')}/>
        </div>

        {/* 7. SAVE */}
        <div style={{gridRow:1,alignSelf:mobile?'stretch':'end',paddingTop:mobile?4:18}}>
          <button onClick={doSave} disabled={!canSave}
            style={{padding:'9px 18px',borderRadius:8,border:'none',fontFamily:'inherit',fontWeight:700,fontSize:14,
              background:!canSave?'#E5E7EB':dir==='out'?C.red:dir==='contra'?C.purple:C.green,
              color:!canSave?C.muted:'#fff',
              cursor:!canSave?'not-allowed':'pointer',
              whiteSpace:'nowrap',width:mobile?'100%':undefined,minWidth:80}}>
            Save ↵
          </button>
          {amount>0&&<div style={{fontSize:10,fontWeight:600,marginTop:4,textAlign:'center',
            color:dir==='out'?C.red:dir==='contra'?C.purple:C.green,whiteSpace:'nowrap'}}>
            {fmt(parseFloat(amount)||0)}
          </div>}
        </div>

      </div>
    </div>

    {/* ── INVOICE PICKER — appears between form and ledger when party selected ── */}
    {selParty&&isParty&&(()=>{
      const hasDue=partyBills.length>0||partyOD>0;
      const unpaidBills=partyBills.filter(b=>!b.paid);
      const billNoun=isSupplier?'Bills':isTransporter?'Bills':'Invoices';

      return <div style={{background:'#F0FDF4',borderRadius:10,border:`1.5px solid #86EFAC`,padding:'14px 18px',marginBottom:18}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10}}>
          <div style={{fontSize:13,fontWeight:700,color:C.green}}>
            Outstanding {billNoun}
            <span style={{fontSize:11,fontWeight:400,color:C.sub,marginLeft:8}}>FIFO — oldest settled first · select to override{isCustomerParty?' · add discount':''}</span>
          </div>
          <div style={{display:'flex',gap:8}}>
            {selInvIds.length>0&&<button onClick={()=>{
              const selTotal=partyBills.filter(x=>selInvIds.includes(x.key)).reduce((s,x)=>s+(x.remaining||0),0);
              setAmount(String(Math.round(selTotal)));
            }} style={{padding:'4px 12px',borderRadius:6,border:`1px solid ${C.green}`,background:C.surf,color:C.green,fontWeight:700,fontSize:12,cursor:'pointer',fontFamily:'inherit'}}>
              Use selected total
            </button>}
            {isCustomerParty&&<button onClick={()=>setShowReturn(true)} style={{padding:'4px 12px',borderRadius:6,border:`1px solid ${C.amber}`,background:C.surf,color:C.amber,fontWeight:700,fontSize:12,cursor:'pointer',fontFamily:'inherit'}}>
              ↩ Add Return
            </button>}
          </div>
        </div>

        {!hasDue&&<div style={{fontSize:12,color:C.sub,padding:'8px 0'}}>No outstanding dues</div>}
        {hasDue&&partyBills.length===0&&<div style={{fontSize:12,color:C.sub,padding:'8px 0'}}>No {billNoun.toLowerCase()} breakdown — total {isCustomerParty?'OD':'payable'}: <b style={{color:C.red}}>{fmt(partyOD)}</b></div>}

        {unpaidBills.map(b=>{
          const sel=selInvIds.includes(b.key);
          const discKey='disc_'+b.key;
          const repKey='rep_'+b.key;
          const discAmt=isCustomerParty?(parseFloat(discount[discKey]||0)||0):0;
          const repAmt=isCustomerParty?(parseFloat(repair[repKey]||0)||0):0;
          const netOutstanding=Math.max(0,b.remaining-discAmt-repAmt);
          return <div key={b.key} style={{
            display:mobile?'flex':'grid',flexDirection:mobile?'column':undefined,
            gridTemplateColumns:mobile?undefined:'auto 1fr auto auto',gap:mobile?8:12,alignItems:mobile?undefined:'center',
            padding:'10px 12px',borderRadius:8,marginBottom:6,
            border:`1.5px solid ${sel?C.blue:C.bdr}`,
            background:sel?C.blueSoft:C.surf,
            transition:'all .12s'}}>
            {/* Checkbox + date — display:contents on desktop so checkbox and bill-info
                stay as two separate grid items (unchanged layout); a real flex row on mobile */}
            <div style={mobile?{display:'flex',alignItems:'center',gap:10}:{display:'contents'}}>
            <input type="checkbox" checked={sel} onChange={e=>{
              setSelInvIds(ids=>e.target.checked?[...ids,b.key]:ids.filter(k=>k!==b.key));
            }} style={{cursor:'pointer',width:16,height:16,flexShrink:0}}/>

            {/* Bill info */}
            <div>
              <div style={{display:'flex',alignItems:'center',gap:8}}>
                <span style={{fontWeight:700,color:C.txt,fontSize:13}}>{fmtD(b.date)}</span>
                {b.overdue>0
                  ?<span style={{fontSize:10,fontWeight:700,padding:'2px 7px',borderRadius:20,background:C.red,color:'#fff'}}>{b.overdue}d overdue</span>
                  :<span style={{fontSize:10,fontWeight:700,padding:'2px 7px',borderRadius:20,background:C.greenSoft,color:C.green}}>In credit</span>}
                {b.isNew&&<span style={{fontSize:10,fontWeight:700,color:C.blue}}>NEW</span>}
              </div>
              <div style={{fontSize:11,color:C.sub,marginTop:1}}>{b.items||'—'}</div>
            </div>
            </div>

            {/* Per-invoice discount + repair expenditure — customer invoices only;
                suppliers/transporters use the single aggregate write-off box below instead. */}
            {isCustomerParty
              ?<div style={{display:'flex',flexDirection:'column',gap:5}}>
                <div style={{display:'flex',alignItems:'center',gap:6}}>
                  <span style={{fontSize:11,color:C.sub,whiteSpace:'nowrap'}}>Discount ₹</span>
                  <input type="number" placeholder="0"
                    value={discount[discKey]||''}
                    onChange={e=>setDiscount(d=>({...d,[discKey]:e.target.value}))}
                    style={{width:80,padding:'5px 8px',borderRadius:6,border:`1px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',textAlign:'right'}}
                    onFocus={e=>e.target.style.borderColor=C.amber} onBlur={e=>e.target.style.borderColor=C.bdr}/>
                </div>
                <div style={{display:'flex',alignItems:'center',gap:6}}>
                  <span style={{fontSize:11,color:C.sub,whiteSpace:'nowrap'}}>Repair ₹</span>
                  <input type="number" placeholder="0"
                    value={repair[repKey]||''}
                    onChange={e=>setRepair(d=>({...d,[repKey]:e.target.value}))}
                    style={{width:80,padding:'5px 8px',borderRadius:6,border:`1px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',textAlign:'right'}}
                    onFocus={e=>e.target.style.borderColor=C.purple} onBlur={e=>e.target.style.borderColor=C.bdr}/>
                </div>
                {repAmt>0&&<div style={{display:'flex',alignItems:'center',gap:6}}>
                  <span style={{fontSize:10,color:C.muted,whiteSpace:'nowrap'}}>↳ Expense ₹</span>
                  <input type="number" placeholder={String(repAmt)}
                    value={repairExpOv[repKey]||''}
                    onChange={e=>setRepairExpOv(d=>({...d,[repKey]:e.target.value}))}
                    style={{width:70,padding:'4px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:11,outline:'none',fontFamily:'inherit',textAlign:'right',color:C.muted}}
                    onFocus={e=>e.target.style.borderColor=C.purple} onBlur={e=>e.target.style.borderColor=C.bdr}/>
                </div>}
              </div>
              :<div/>}

            {/* Net outstanding */}
            <div style={{textAlign:mobile?'left':'right',minWidth:80}}>
              {b.remaining!==b.orig&&<div style={{fontSize:10,color:C.sub,textDecoration:'line-through'}}>{fmt(b.orig)}</div>}
              {(discAmt>0||repAmt>0)&&<div style={{fontSize:10,color:C.amber,textDecoration:'line-through'}}>{fmt(b.remaining)}</div>}
              <div style={{fontWeight:800,color:netOutstanding>0?C.red:C.green,fontSize:14,fontVariantNumeric:'tabular-nums'}}>{fmt(netOutstanding)}</div>
            </div>
          </div>;
        })}

        {/* Summary row */}
        {(partyBills.length>0||partyOD>0)&&<div style={{display:'flex',justifyContent:'space-between',alignItems:'center',
          borderTop:`1px dashed #86EFAC`,marginTop:8,paddingTop:8,fontSize:12}}>
          <div style={{color:C.sub}}>
            {selInvIds.length>0&&<span>Selected: <b style={{color:C.txt}}>{selInvIds.length} bill{selInvIds.length>1?'s':''}</b></span>}
            {isCustomerParty&&Object.values(discount||{}).some(v=>parseFloat(v)>0)&&
              <span style={{marginLeft:12,color:C.amber}}>Total discount: <b>{fmt(Object.values(discount||{}).reduce((s,v)=>s+(parseFloat(v)||0),0))}</b></span>}
            {isCustomerParty&&repairTotal>0&&
              <span style={{marginLeft:12,color:C.purple}}>Total repair: <b>{fmt(repairTotal)}</b></span>}
          </div>
          <div style={{color:(partyOD-(parseFloat(amount)||0)-(isCustomerParty?Object.values(discount||{}).reduce((s,v)=>s+(parseFloat(v)||0),0):0)-(isCustomerParty?repairTotal:0))>0?C.red:C.green,fontWeight:800,fontSize:16}}>
            Net {isCustomerParty?'outstanding':'payable'}: {fmt(partyOD - (parseFloat(amount)||0) - (isCustomerParty?Object.values(discount||{}).reduce((s,v)=>s+(parseFloat(v)||0),0):0) - (isCustomerParty?repairTotal:0))}
          </div>
        </div>}

        {partyReturns.length>0&&<div style={{borderTop:`1px dashed #86EFAC`,marginTop:10,paddingTop:10}}>
          <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:6}}>Recent Returns</div>
          {partyReturns.map(r=><div key={r.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'6px 10px',borderRadius:6,marginBottom:4,background:C.redSoft}}>
            <div>
              <span style={{fontWeight:600,color:C.txt,fontSize:12}}>{fmtD(r.date)}</span>
              <span style={{fontSize:11,color:C.sub,marginLeft:8}}>{(r.items||[]).slice(0,2).map(x=>x.customerName||x.itemName).join(', ')}{(r.items||[]).length>2?` +${r.items.length-2} more`:''}</span>
            </div>
            <div style={{display:'flex',alignItems:'center',gap:8}}>
              <span style={{fontWeight:700,color:C.red,fontSize:13,fontVariantNumeric:'tabular-nums'}}>−{fmt(Math.abs(r.total))}</span>
              <button onClick={()=>setEditReturnSale(r)} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:13,padding:'0 4px'}} title="Edit return">✎</button>
            </div>
          </div>)}
        </div>}
      </div>;
    })()}

    {/* ── PURCHASE WRITE-OFF — vendor payments have no per-invoice breakdown
         (purchase history has no outstanding-per-bill field like customer
         invoices do), so this is a single aggregate discount against the
         running payable rather than a per-invoice picker. ── */}
    {selParty&&isSupplier&&partyOD!==0&&(()=>{
      const suppDisc=parseFloat(supplierDiscount)||0;
      return <div style={{background:'#FFF7ED',borderRadius:10,border:`1.5px solid #FDBA74`,padding:'14px 18px',marginBottom:18}}>
        <div style={{fontSize:13,fontWeight:700,color:C.amberBright,marginBottom:10}}>
          Purchase Discount / Write-off
          <span style={{fontSize:11,fontWeight:400,color:C.sub,marginLeft:8}}>reduces total purchase amount owed to this supplier</span>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap'}}>
          <div style={{display:'flex',alignItems:'center',gap:6}}>
            <span style={{fontSize:12,color:C.sub}}>Discount ₹</span>
            <input type="number" placeholder="0" value={supplierDiscount} onChange={e=>setSupplierDiscount(e.target.value)}
              style={{width:100,padding:'6px 9px',borderRadius:6,border:`1px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',textAlign:'right'}}
              onFocus={e=>e.target.style.borderColor=C.amber} onBlur={e=>e.target.style.borderColor=C.bdr}/>
          </div>
          <div style={{marginLeft:'auto',fontSize:12,color:partyOD-suppDisc>0?C.red:C.green,fontWeight:700}}>
            Net payable: {fmt(partyOD-suppDisc)}
          </div>
        </div>
      </div>;
    })()}

    {/* ── LEDGER — category-wise entries: pick a category to see its own in/out ledger ── */}
    {editTxn&&<EditTxnModal txn={editTxn} onClose={()=>setEditTxn(null)} onSaved={()=>forceUpdate(n=>n+1)}/>}
    {catLedger&&<CategoryLedger catId={catLedger} onClose={()=>setCatLedger(null)}/>}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',maxHeight:480,overflowY:'auto'}}>
      <div style={{padding:'11px 16px',borderBottom:`1px solid ${C.bdr}`,display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
        <span style={{fontSize:14,fontWeight:700,color:C.txt,marginRight:4}}>Transactions · {filtered.length}</span>
        <input value={srch} onChange={e=>{setSrch(e.target.value);setPage(0);}} placeholder="Search…"
          style={{flex:1,minWidth:140,padding:'6px 10px',borderRadius:6,border:`1px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
        <select value={catFilter} onChange={e=>{setCatFilter(e.target.value);setPage(0);}} onKeyDown={catFilterTypeahead}
          style={{padding:'6px 10px',borderRadius:6,border:`1px solid ${catFilter?C.blue:C.bdr}`,color:catFilter?C.blue:C.sub,fontSize:12,fontWeight:600,fontFamily:'inherit',background:catFilter?C.blueSoft:C.surf}}>
          <option value="">All categories</option>
          {allCats.map(cx=><option key={cx.id} value={cx.id}>{cx.icon} {cx.label}</option>)}
        </select>
      </div>
      {catTotals&&<div style={{display:'flex',gap:16,padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`,background:'#F9FAFB',fontSize:12,alignItems:'center'}}>
        <span style={{color:C.sub}}>{getCatLabel(catFilter)} (this app) —</span>
        <span style={{color:C.green,fontWeight:700}}>In {fmt(catTotals.inSum)}</span>
        <span style={{color:C.red,fontWeight:700}}>Out {fmt(catTotals.outSum)}</span>
        <span style={{color:catTotals.net>=0?C.txt:C.red,fontWeight:700}}>Net {catTotals.net<0?'−':''}{fmt(Math.abs(catTotals.net))}</span>
        <button onClick={()=>setCatLedger(catFilter)} style={{marginLeft:'auto',padding:'3px 10px',borderRadius:6,border:`1px solid ${C.blue}`,background:C.surf,color:C.blue,fontWeight:700,fontSize:11,cursor:'pointer',fontFamily:'inherit'}}>View Full Ledger</button>
      </div>}
      <CardTable mobile={mobile} rows={pageData} keyFn={(t,i)=>t.id||i} emptyLabel="No transactions yet"
        columns={[
          {key:'date',label:'Date',render:t=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(t.date)}</span>},
          {key:'type',label:'Type',render:t=><span style={{fontSize:11,fontWeight:700,padding:'2px 8px',borderRadius:20,background:(TYPE_COLOR[t.type]||C.blue)+'18',color:TYPE_COLOR[t.type]||C.blue}}>{TYPE_LABEL[t.type]||t.type}</span>},
          {key:'account',label:'Account',render:t=><span><span style={{fontSize:12,fontWeight:600,color:ACC_MAP[t.account]?.color||C.sub}}>{ACC_MAP[t.account]?.short}</span>{t.toAccount&&<span style={{fontSize:11,color:C.muted}}> → {ACC_MAP[t.toAccount]?.short}</span>}</span>},
          {key:'desc',label:'Description',render:t=>{
            const desc=t.type==='transfer'?`${ACC_MAP[t.account]?.short} → ${ACC_MAP[t.toAccount]?.short}`
              :t.type==='party_payment'?(t.partyName||t.payee||'—')
              :t.payee||t.partyName||(t.category?getCatLabel(t.category):'—');
            return <div><div style={{fontWeight:500,color:C.txt}}>{desc}</div>{t.notes&&<div style={{fontSize:11,color:C.muted}}>{t.notes}</div>}{t.category&&<div style={{fontSize:10,color:C.muted}}>{getCatLabel(t.category)}</div>}</div>;
          }},
          {key:'amount',label:'Amount',align:'right',render:t=>{
            const isOut=(t.type==='payment')===(t.amount>=0);
            return <span style={{fontWeight:700,fontVariantNumeric:'tabular-nums',color:isOut?C.red:C.green}}>{isOut?'−':'+'}{fmt(Math.abs(t.amount))}</span>;
          }},
          {key:'actions',label:'',cardLabel:'Actions',render:t=>
            <div style={{display:'flex',gap:6,justifyContent:'flex-end'}}>
              <Btn onClick={()=>{if(requireOwner(toast))setEditTxn(t);}} variant="ghost" size="sm">Edit</Btn>
              <Btn onClick={()=>deleteTxn(t.id)} variant="ghost" size="sm">Delete</Btn>
            </div>},
        ]}/>
      {totalPages>1&&<div style={{padding:'10px 16px',borderTop:`1px solid ${C.bdr}`,display:'flex',justifyContent:'center',gap:8}}>
        <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
        <span style={{fontSize:12,color:C.sub,alignSelf:'center'}}>Page {page+1} of {totalPages}</span>
        <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
      </div>}
    </div>
  </div>;
}

function AccountLedger({accId,onClose}) {
  const acc=ACC_MAP[accId];
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(0);
  const mobile=useIsMobile();
  const PAGE=20;
  const histEntries=useMemo(()=>ACCOUNT_HISTORY[accId]||[],[accId]);
  const newTxns=useMemo(()=>state.txns.filter(t=>t.account===accId||t.toAccount===accId),[accId,state.txns.length]);

  // acc.ob is the balance as of when this app started — i.e. AFTER all the
  // historical entries below already happened. To show one continuous running
  // balance across historical + new, walk forward from a computed "true"
  // opening balance (ob minus the historical entries' net effect) through
  // both, oldest first, landing back on ob right before the new entries begin.
  const histNet=useMemo(()=>histEntries.reduce((s,e)=>s+e[1],0),[histEntries]);
  const trueOpening=acc.ob-histNet;

  const allRows=useMemo(()=>{
    const events=[
      ...histEntries.map(([d,amt,desc])=>({date:d,delta:amt,desc,isHist:true,sortKey:d})),
      ...newTxns.map(t=>{
        const isIn=t.type==='transfer'?t.toAccount===accId:(t.type==='receipt'||t.type==='party_payment');
        const delta=t.type==='transfer'?(t.account===accId?-t.amount:t.amount):((t.type==='receipt'||t.type==='party_payment')?t.amount:-t.amount);
        const isVendorLike=t.category==='vendor'||t.category==='transporter_payment';
        const desc=t.type==='transfer'?(isIn?`From ${ACC_MAP[t.account]?.short}`:`To ${ACC_MAP[t.toAccount]?.short}`)
          :t.type==='party_payment'?'Party — '+(t.partyName||t.payee)
          :isVendorLike?getCatLabel(t.category)+' — '+(t.partyName||t.payee)
          :t.partyName?'Receipt — '+t.partyName
          :(t.category?getCatLabel(t.category)+' — ':'')+(t.payee||'');
        return {date:t.date,delta,desc,notes:t.notes,isHist:false,sortKey:t.date+'_'+(t.createdAt||'')};
      }),
    ].sort((a,b)=>a.sortKey.localeCompare(b.sortKey));
    let running=trueOpening;
    return events.map(e=>{running+=e.delta;return {...e,balance:running};}).reverse();
  },[histEntries,newTxns,trueOpening,accId]);

  const filtered=useMemo(()=>allRows.filter(r=>!search||r.desc.toLowerCase().includes(search.toLowerCase())||(r.notes||'').toLowerCase().includes(search.toLowerCase())),[allRows,search]);
  const pageRows=filtered.slice(page*PAGE,(page+1)*PAGE);
  const totalPages=Math.ceil(filtered.length/PAGE);
  return <Modal title={acc.label} onClose={onClose} width={640}>
    <div style={{display:'flex',flexDirection:mobile?'column':'row',gap:mobile?14:0,justifyContent:'space-between',alignItems:mobile?'flex-start':'center',marginBottom:16}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>Current Balance</div>
        <div style={{fontSize:28,fontWeight:800,color:getAccBal(accId)>=0?acc.color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(getAccBal(accId))}</div>
      </div>
      <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:8,textAlign:mobile?'left':'right',width:mobile?'100%':undefined}}>
        <div><div style={{fontSize:10,color:C.sub}}>Opening (pre-app)</div><div style={{fontWeight:700,color:C.txt}}>{fmt(trueOpening)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Entries</div><div style={{fontWeight:700,color:C.txt}}>{allRows.length}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total IN</div><div style={{fontWeight:700,color:C.green}}>{fmt(allRows.filter(r=>r.delta>0).reduce((s,r)=>s+r.delta,0))}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total OUT</div><div style={{fontWeight:700,color:C.red}}>{fmt(Math.abs(allRows.filter(r=>r.delta<0).reduce((s,r)=>s+r.delta,0)))}</div></div>
      </div>
    </div>
    <div style={{background:C.surf,borderRadius:7,border:`1px solid ${C.bdr}`,padding:'7px 11px',marginBottom:12}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden'}}>
      <CardTable mobile={mobile} rows={pageRows} keyFn={(t,i)=>i} emptyLabel="No transactions"
        columns={[
          {key:'date',label:'Date',render:t=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(t.date)}</span>},
          {key:'desc',label:'Description',render:t=><div><div style={{fontWeight:500,color:C.txt}}>{t.desc}{t.isHist&&<span style={{fontSize:10,color:C.muted,marginLeft:6}}>pre-app</span>}</div>{t.notes&&<div style={{fontSize:11,color:C.muted}}>{t.notes}</div>}</div>},
          {key:'in',label:'In ↑',align:'right',render:t=><span style={{fontWeight:700,color:C.green,fontVariantNumeric:'tabular-nums'}}>{t.delta>0?fmt(t.delta):'—'}</span>},
          {key:'out',label:'Out ↓',align:'right',render:t=><span style={{fontWeight:700,color:C.red,fontVariantNumeric:'tabular-nums'}}>{t.delta<=0?fmt(Math.abs(t.delta)):'—'}</span>},
          {key:'balance',label:'Balance',align:'right',render:t=><span style={{fontWeight:700,color:t.balance>=0?C.txt:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(t.balance)}</span>},
        ]}/>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:12}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages} · {filtered.length} entries</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
  </Modal>;
}

function CategoryLedger({catId,onClose}) {
  const label=getCatLabel(catId);
  const catMeta=getAllCats().find(c=>c.id===catId)||{dir:'out'};
  const historical=HISTORICAL_EXPENSES[catId]||0;
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(0);
  const [groupView,setGroupView]=useState(false);
  const [expandedName,setExpandedName]=useState(null);
  const mobile=useIsMobile();
  const subGroups=useMemo(()=>getCategorySubLedger(catId),[catId,state.txns.length]);
  const PAGE=20;
  const matchesCat=t=>{
    if(catId==='party_receipt') return t.type==='party_payment';
    if(catId==='other_receipt') return t.type==='receipt';
    if(catId==='transfer') return t.type==='transfer';
    return t.category===catId;
  };
  const txns=useMemo(()=>state.txns.filter(t=>matchesCat(t)&&(!search||(t.payee||'').toLowerCase().includes(search.toLowerCase())||(t.partyName||'').toLowerCase().includes(search.toLowerCase())||(t.notes||'').toLowerCase().includes(search.toLowerCase())))
    .sort((a,b)=>b.date.localeCompare(a.date)||((b.createdAt||'').localeCompare(a.createdAt||''))),[catId,search,state.txns.length]);

  // Two different numbers per entry:
  //  - isOut: the literal cash direction (money actually paid out vs received) — drives
  //    the In/Out columns and the Total In/Out summary, same convention as everywhere else.
  //  - catDelta: contribution to the category's own cumulative total (e.g. total spent, for
  //    an expense category). An entry matching the category's home direction ADDS to that
  //    running total; a reversed/overridden entry (e.g. a refund) SUBTRACTS — the OPPOSITE
  //    convention from a cash-account balance, where money in always adds.
  let running=historical; const rows=[];
  for(const t of [...txns].reverse()){
    const isOut=(t.type==='payment')===(t.amount>=0);
    const catDelta=(isOut===(catMeta.dir==='out'))?Math.abs(t.amount):-Math.abs(t.amount);
    running+=catDelta; rows.unshift({...t,isOut,catDelta,balance:running});
  }
  const totalIn=rows.filter(r=>!r.isOut).reduce((s,r)=>s+Math.abs(r.amount),0);
  const totalOut=rows.filter(r=>r.isOut).reduce((s,r)=>s+Math.abs(r.amount),0);
  const pageRows=rows.slice(page*PAGE,(page+1)*PAGE);
  const totalPages=Math.ceil(rows.length/PAGE);

  return <Modal title={label+' — Ledger'} onClose={onClose} width={640}>
    <div style={{display:'flex',flexDirection:mobile?'column':'row',gap:mobile?14:0,justifyContent:'space-between',alignItems:mobile?'flex-start':'center',marginBottom:16}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>{catMeta.dir==='out'?'Total Spent':'Total Collected'} (historical + this app)</div>
        <div style={{fontSize:28,fontWeight:800,color:running>=0?C.txt:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(running)}</div>
      </div>
      <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:8,textAlign:mobile?'left':'right',width:mobile?'100%':undefined}}>
        <div><div style={{fontSize:10,color:C.sub}}>Historical</div><div style={{fontWeight:700,color:C.txt}}>{fmt(historical)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Entries (this app)</div><div style={{fontWeight:700,color:C.txt}}>{txns.length}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total In</div><div style={{fontWeight:700,color:C.green}}>{fmt(totalIn)}</div></div>
        <div><div style={{fontSize:10,color:C.sub}}>Total Out</div><div style={{fontWeight:700,color:C.red}}>{fmt(totalOut)}</div></div>
      </div>
    </div>
    <div style={{display:'flex',gap:8,marginBottom:12}}>
      <Chip v="Timeline" active={!groupView} onClick={()=>setGroupView(false)}/>
      <Chip v="By Person / Head" active={groupView} onClick={()=>setGroupView(true)}/>
    </div>
    {groupView?(
      subGroups.length===0
        ?<div style={{padding:'30px',textAlign:'center',color:C.muted,border:`1px solid ${C.bdr}`,borderRadius:8}}>No named breakdown available for this category yet — entries will group here once they share a payee name.</div>
        :<div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden'}}>
          <CardTable mobile={mobile} rows={subGroups} keyFn={g=>g.name} emptyLabel="No named breakdown"
            onRowClick={g=>setExpandedName(expandedName===g.name?null:g.name)}
            renderSubRow={g=>expandedName===g.name?
              <div style={{padding:mobile?'8px 14px':'8px 12px 8px 30px',background:'#F9FAFB'}}>
                {[...g.histEntries.map(e=>({date:e[0],amount:e[1],refund:e[1]<0})),...g.newEntries.map(t=>({date:t.date,amount:Math.abs(t.amount),refund:false}))]
                  .sort((a,b)=>b.date.localeCompare(a.date)).map((e,j)=>(
                  <div key={j} style={{display:'flex',justifyContent:'space-between',padding:'3px 0',fontSize:12,borderBottom:j<g.histEntries.length+g.newEntries.length-1?`1px solid ${C.bdr}`:'none'}}>
                    <span style={{color:C.sub}}>{fmtD(e.date)}{e.refund&&<span style={{color:C.amber,marginLeft:6}}>refund</span>}</span>
                    <span style={{fontWeight:600,color:e.refund?C.red:C.txt}}>{e.refund?'−':''}{fmt(Math.abs(e.amount))}</span>
                  </div>
                ))}
              </div>:null}
            columns={[
              {key:'name',label:'Name',render:g=><span style={{fontWeight:600,color:C.blue}}>{expandedName===g.name?'▾':'▸'} {g.name}</span>},
              {key:'hist',label:'Historical',align:'right',render:g=><span style={{color:g.histTotal<0?C.red:C.sub}}>{g.histTotal<0?'−':''}{fmt(Math.abs(g.histTotal))}</span>},
              {key:'new',label:'This App',align:'right',render:g=><span style={{color:g.newTotal<0?C.red:C.sub}}>{g.newTotal<0?'−':''}{fmt(Math.abs(g.newTotal))}</span>},
              {key:'total',label:'Total',align:'right',render:g=><span style={{fontWeight:700,color:g.total<0?C.red:C.txt}}>{g.total<0?'−':''}{fmt(Math.abs(g.total))}</span>},
            ]}/>
        </div>
    ):<>
    <div style={{background:C.surf,borderRadius:7,border:`1px solid ${C.bdr}`,padding:'7px 11px',marginBottom:12}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden'}}>
      <CardTable mobile={mobile} rows={pageRows} keyFn={(t,i)=>i} emptyLabel="No entries recorded in this app yet"
        footer={<div style={{display:'flex',justifyContent:'space-between',padding:'9px 12px',background:'#F6F8FA',fontWeight:700,color:C.txt}}>
          <span>Historical (pre-app)</span><span style={{fontWeight:800}}>{fmt(historical)}</span>
        </div>}
        columns={[
          {key:'date',label:'Date',render:t=><span style={{color:C.sub,whiteSpace:'nowrap'}}>{fmtD(t.date)}</span>},
          {key:'desc',label:'Description',render:t=>{
            const desc=t.partyName||t.payee||'—';
            return <div><div style={{fontWeight:500,color:C.txt}}>{desc}</div>{t.notes&&<div style={{fontSize:11,color:C.muted}}>{t.notes}</div>}</div>;
          }},
          {key:'in',label:'In ↑',align:'right',render:t=><span style={{fontWeight:700,color:C.green,fontVariantNumeric:'tabular-nums'}}>{!t.isOut?fmt(Math.abs(t.amount)):'—'}</span>},
          {key:'out',label:'Out ↓',align:'right',render:t=><span style={{fontWeight:700,color:C.red,fontVariantNumeric:'tabular-nums'}}>{t.isOut?fmt(Math.abs(t.amount)):'—'}</span>},
          {key:'balance',label:catMeta.dir==='out'?'Spent so far':'Collected so far',align:'right',render:t=><span style={{fontWeight:700,color:t.balance>=0?C.txt:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(t.balance)}</span>},
        ]}/>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:12}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages} · {rows.length} entries</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
    </>}
  </Modal>;
}

function Dashboard({navigate,reviewOrder,setReviewOrder,doneSale,setDoneSale}){
  const mobile=useIsMobile();
  const role=useRole();
  const customers=state.parties.filter(isCustomerParty);
  const salesByParty=state.sales.reduce((m,s)=>{m[s.partyId]=(m[s.partyId]||0)+(s.total||0);return m;},{});
  const paymentsByParty=state.payments.reduce((m,p)=>{m[p.partyId]=(m[p.partyId]||0)+(p.amount||0);return m;},{});
  const odParties=customers
    .map(p=>({...p,od:(p.ob||0)+(salesByParty[p.id]||0)-(paymentsByParty[p.id]||0)}))
    // Not Recoverable parties are excluded here too, matching the main
    // Outstanding list — they're bad debt, not a "due to collect" figure.
    .filter(p=>p.od>0&&!p.notRecoverable).sort((a,b)=>b.od-a.od);
  const totalOD=odParties.reduce((s,p)=>s+p.od,0);
  // An item already has a Purchase Order in flight (status ordered/dispatched,
  // i.e. not yet received — see getExpectedStockMap) shouldn't also nag as
  // "Out of Stock": the restock is already in motion, so it's excluded here
  // rather than shown redundantly alongside the Pending Purchase Orders board.
  const expectedStockMap=getExpectedStockMap();
  const allOutOfStock=state.items.filter(it=>it.active!==false&&(it.stock||0)<=0&&!(expectedStockMap[it.id]>0));
  const hiddenSet=new Set(state.dashboardHiddenOOS||[]);
  const outOfStock=allOutOfStock.filter(it=>!hiddenSet.has(it.id));
  const hiddenOutOfStock=allOutOfStock.filter(it=>hiddenSet.has(it.id));
  const monthPrefix=today().slice(0,7);
  const monthSales=state.sales.filter(s=>s.date&&s.date.startsWith(monthPrefix));
  const monthAmt=monthSales.reduce((s,t)=>s+t.total,0);
  // Two-bucket breakup requested for the Sales This Month card — Lighter is
  // its own high-volume category, everything else (Infrared, Induction, Gas
  // Stove, etc.) rolls up into "Appliances".
  const monthCatSplit=monthSales.reduce((acc,s)=>{
    for(const l of (s.items||[])){
      const it=state.items.find(x=>x.id===l.itemId);
      const amt=l.amount??(l.qty*l.rate);
      if(it?.cat==='Lighter')acc.lighter+=amt;else acc.appliances+=amt;
    }
    return acc;
  },{lighter:0,appliances:0});
  const t=today();
  const[_fvD,_setFvD]=useState(0); const forceUpdate=()=>_setFvD(v=>v+1);
  const[ledgerParty,setLedgerParty]=useState(null);
  const[showHiddenOOS,setShowHiddenOOS]=useState(false);
  const[reorderEditorOpen,setReorderEditorOpen]=useState(false);
  const reorderItems=useMemo(()=>getReorderItems(),[state.items.length,state.purchases.length,state.orders.length,_fvD]);
  // "Profit This Month" tile (request #7) — true FIFO landed-cost margin for
  // sales dated in the current calendar month, not the flat item.purch
  // proxy used by the plain "Sales This Month" card above.
  const monthProfit=useMemo(()=>getFifoProfitInRange(today().slice(0,7)+'-01',today()),[state.sales.length,state.purchases.length,_fvD]);
  // "Profit Net of Business Expenses" tile (request #25) — monthProfit above
  // is pure trading margin (revenue − FIFO landed cost); this nets out the
  // same month's business-tagged operating spend (rent, salary, etc. — see
  // getExpensesInRange in store.js) to show what's actually left.
  const monthBizExpenses=useMemo(()=>getExpensesInRange(today().slice(0,7)+'-01',today()).business,[state.txns.length,state.customCategories.length,_fvD]);
  const netOfExpenses=monthProfit.profit-monthBizExpenses;
  // Finance tiles (new request) — Total Receivables / Receivables Due /
  // Total Payables / Total Stock Value. Receivables+Payables reuse
  // getBalanceSheet()'s existing per-party sums (which in turn already
  // benefit from the just-fixed "liability only counts once received"
  // gate in getSupplierBal). "Due" narrows Receivables down to the
  // actually-overdue portion (party.credit days elapsed), via each
  // customer's getPartyBills() per-bill `overdue` flag — a plain
  // "outstanding" figure already exists elsewhere (Top Outstanding card),
  // so this tile is specifically the collections-priority subset of it.
  // Stock value here is deliberately selling-price basis (item.sale), not
  // the cost-basis figure getBalanceSheet().inventoryValue already uses
  // elsewhere — a different, non-cost-sensitive number so Staff can see it.
  const financeTiles=useMemo(()=>{
    const bs=getBalanceSheet();
    let due=0;
    for(const p of customers){
      due+=getPartyBills(p).filter(b=>b.remaining>0.5&&b.overdue>0).reduce((s,b)=>s+b.remaining,0);
    }
    const stockValueAtSale=state.items.filter(it=>it.active!==false).reduce((s,it)=>s+(it.stock||0)*(it.sale||0),0);
    return {receivables:bs.receivables,due,payables:bs.payables,stockValueAtSale};
  },[state.sales.length,state.payments.length,state.purchases.length,state.freightCharges.length,state.supplierPayments.length,state.items.length,_fvD]);
  const hideOOS=id=>{hideFromDashboardOOS(id);forceUpdate();};
  const unhideOOS=id=>{unhideFromDashboardOOS(id);forceUpdate();};
  const followupsDue=state.followups.filter(f=>f.status==='open'&&f.followUpDate&&f.followUpDate<=t).sort((a,b)=>a.followUpDate.localeCompare(b.followUpDate));
  const followupsUpcoming=state.followups.filter(f=>f.status==='open'&&f.followUpDate&&f.followUpDate>t).sort((a,b)=>a.followUpDate.localeCompare(b.followUpDate)).slice(0,5);
  const markDone=id=>{state.followups=state.followups.map(f=>f.id===id?{...f,status:'done'}:f);save.followups();forceUpdate(n=>n+1);};

  // ── Order-status board (linked backorder-style, Feature #6) ─────────────
  // One row per non-invoiced Sales Order (request #91 — a multi-item order
  // used to render as N separate flattened lines; now it's a single
  // concise row, with the full per-item breakdown one click away via
  // ReviewOrderModal, reused as-is below since it already supports
  // deselecting/qty/rate-editing a line before dispatch — request #88).
  const pendingOrdersOpen=useMemo(()=>state.orders.filter(o=>o.status!=='invoiced')
    .sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||'')),[state.orders.length,_fvD]);
  const pendingOrdersCount=pendingOrdersOpen.length;
  // reviewOrder/setReviewOrder/doneSale/setDoneSale are owned by App() and
  // passed in as props (same fix as OrdersModule, see App()'s comment near
  // its own reviewOrder/doneSale state) — a local useState here gets wiped
  // by the liveTick remount the instant save.orders() fires inside
  // ReviewOrderModal's onSaved handler, which silently dropped the
  // WhatsApp/invoice-send step after a dispatch made from this board.
  // Open (not-yet-received) Purchase Orders — the other half of the board.
  const pendingPurchases=useMemo(()=>state.purchases.filter(p=>getPurchaseStatus(p)!=='received')
    .sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||'')),[state.purchases.length,_fvD]);
  // Request #92: editable at any time (not just set-once-on-dispatch) — see
  // updatePurchaseDispatchDates in store.js-style helpers above.
  const[editDatesId,setEditDatesId]=useState(null);
  const[dispatchedDraft,setDispatchedDraft]=useState('');
  const[expectedDraft,setExpectedDraft]=useState('');
  const openDateEditor=p=>{
    setEditDatesId(p.id);
    setDispatchedDraft(p.dispatchedOn||p.bookedDate||p.date||today());
    setExpectedDraft(p.expectedDate||'');
  };
  const confirmDates=id=>{
    updatePurchaseDispatchDates(id,{dispatchedOn:dispatchedDraft,expectedDate:expectedDraft});
    setEditDatesId(null);
    forceUpdate(n=>n+1);
  };
  const doMarkReceived=id=>{
    markPurchaseReceived(id);
    forceUpdate(n=>n+1);
  };
  const[viewPurchase,setViewPurchase]=useState(null);

  const pendingOrdersBlock=<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
    <div style={{padding:'12px 16px',borderBottom:`1px solid ${C.bdr}`,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <h3 style={{margin:0,fontSize:14,fontWeight:700,color:C.txt}}>📲 Pending Sales Orders · {pendingOrdersCount} pending dispatch</h3>
      <button onClick={()=>navigate('orders')} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.blue,fontWeight:600}}>All →</button>
    </div>
    {pendingOrdersOpen.length===0
      ?<div style={{padding:'20px',textAlign:'center',color:C.muted,fontSize:13}}>No pending sales orders ✓</div>
      :pendingOrdersOpen.slice(0,8).map(order=>{
        const st=computeOrderStatus(order);
        const lines=(order.items||[]).filter(l=>(l.qty||0)>0);
        return <div key={order.id} onClick={()=>setReviewOrder(order)} title="Click to review, edit, and dispatch"
          style={{padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`,cursor:'pointer'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:10,marginBottom:3}}>
            <div style={{fontWeight:600,color:C.txt,fontSize:12}}>{order.partyName}</div>
            {/* Marking "Dispatched" only opens the review modal — the Sale
                (and this order's disappearance from Sales Log/Party Ledger)
                only happens once "Create Invoice" is clicked inside it. If
                that modal gets closed first, the order used to sit here with
                no visible difference from a never-touched one — this badge
                makes that half-finished state obvious so it's never lost. */}
            {order.status==='dispatched'?<Badge v="⏳ Invoice Pending" color="amber"/>:<Badge v={st.label} color={st.color}/>}
          </div>
          {/* Request #4: every line of the order under the party name — rate +
              qty per item, colored by live availability (green = available,
              red = not available yet) rather than one collapsed summary line
              or a single order-level badge hiding which specific item is stuck. */}
          <div style={{display:'flex',flexDirection:'column',gap:1}}>
            {lines.map((l,i)=>{
              const lst=computeOrderLineStatus(l);
              const available=lst.label==='Available';
              return <div key={i} style={{fontSize:11,color:available?C.green:C.red,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                {l.dispatchName||l.itemName} ×{l.qty} @ {fmt(l.rate)}{!available?' — '+lst.label:''}
              </div>;
            })}
          </div>
        </div>;
      })}
  </div>;

  const pendingPurchasesBlock=<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
    <div style={{padding:'12px 16px',borderBottom:`1px solid ${C.bdr}`,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <h3 style={{margin:0,fontSize:14,fontWeight:700,color:C.txt}}>🚚 Pending Purchase Orders · {pendingPurchases.length}</h3>
      <button onClick={()=>navigate('purch-log')} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.blue,fontWeight:600}}>All →</button>
    </div>
    {pendingPurchases.length===0
      ?<div style={{padding:'20px',textAlign:'center',color:C.muted,fontSize:13}}>No open purchase orders ✓</div>
      :pendingPurchases.slice(0,8).map(p=>{
        const st=getPurchaseStatus(p);
        const editing=editDatesId===p.id;
        return <div key={p.id} onClick={()=>!editing&&setViewPurchase(p)} title="Click to view full purchase order"
          style={{padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`,cursor:editing?'default':'pointer'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:10}}>
            <div style={{minWidth:0}}>
              <div style={{fontWeight:600,color:C.txt,fontSize:12}}>{p.partyName}</div>
              <div style={{fontSize:11,color:C.sub,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{(p.items||[]).slice(0,2).map(l=>l.customerName||l.itemName).join(', ')}{(p.items||[]).length>2?' +'+(p.items.length-2):''}</div>
            </div>
            <Badge v={st==='dispatched'?(p.dispatchedOn?'Dispatched '+fmtD(p.dispatchedOn):'Dispatched')+(p.expectedDate?' · exp '+fmtD(p.expectedDate):''):'Ordered'} color={st==='dispatched'?'amber':'blue'}/>
          </div>
          <div onClick={e=>e.stopPropagation()} style={{display:'flex',gap:6,marginTop:6,flexWrap:'wrap',alignItems:'center'}}>
            {editing
              ?<>
                <span style={{fontSize:10,color:C.sub}}>Dispatched:</span>
                <input type="date" value={dispatchedDraft} onChange={e=>setDispatchedDraft(e.target.value)} style={{padding:'3px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:11,fontFamily:'inherit'}}/>
                <span style={{fontSize:10,color:C.sub}}>Expected:</span>
                <input type="date" value={expectedDraft} onChange={e=>setExpectedDraft(e.target.value)} style={{padding:'3px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:11,fontFamily:'inherit'}}/>
                <Btn onClick={()=>confirmDates(p.id)} size="sm" variant="amber">Save</Btn>
                <Btn onClick={()=>setEditDatesId(null)} size="sm" variant="ghost">Cancel</Btn>
              </>
              :<Btn onClick={()=>openDateEditor(p)} size="sm" variant="secondary">{st==='dispatched'?'Edit Dates':'Mark Dispatched'}</Btn>}
            {!editing&&<Btn onClick={()=>doMarkReceived(p.id)} size="sm" variant="success">Mark Received</Btn>}
          </div>
        </div>;
      })}
  </div>;

  // Out of Stock list with per-item hide/unhide (request #4) — hiding is a
  // soft dismissal (state.dashboardHiddenOOS), never a data change; a
  // "Hidden (n)" toggle at the bottom reveals the hidden ones again with an
  // Unhide action, so nothing is ever permanently lost from view.
  const outOfStockBlock=<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
    <div style={{padding:'12px 16px',borderBottom:`1px solid ${C.bdr}`,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <h3 style={{margin:0,fontSize:14,fontWeight:700,color:C.txt}}>🚫 Out of Stock · {outOfStock.length}</h3>
      <button onClick={()=>{pendingItemsFilter='oos';navigate('items');}} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.blue,fontWeight:600}}>All →</button>
    </div>
    {outOfStock.length===0
      ?<div style={{padding:'20px',textAlign:'center',color:C.muted,fontSize:13}}>All items stocked ✓</div>
      :outOfStock.slice(0,8).map(it=>
        <div key={it.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`,gap:10}}>
          <div style={{minWidth:0,fontSize:12,fontWeight:600,color:C.txt,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{it.dispatchName||it.internal||it.name}</div>
          <IconBtn onClick={()=>hideOOS(it.id)} title="Hide from this list">🙈</IconBtn>
        </div>)}
    {hiddenOutOfStock.length>0&&<div style={{borderTop:`1px solid ${C.bdr}`}}>
      <button onClick={()=>setShowHiddenOOS(v=>!v)} style={{width:'100%',textAlign:'left',padding:'8px 16px',background:'none',border:'none',cursor:'pointer',fontSize:11,color:C.sub,fontWeight:600,fontFamily:'inherit'}}>
        {showHiddenOOS?'▾':'▸'} Hidden ({hiddenOutOfStock.length})
      </button>
      {showHiddenOOS&&hiddenOutOfStock.map(it=>
        <div key={it.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 16px',borderTop:`1px solid ${C.bdr}`,gap:10}}>
          <div style={{minWidth:0,fontSize:12,color:C.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{it.dispatchName||it.internal||it.name}</div>
          <IconBtn onClick={()=>unhideOOS(it.id)} title="Unhide">👁️</IconBtn>
        </div>)}
    </div>}
  </div>;

  // Reorder list (requests #5/#6 — one feature: a list of items at/below
  // their set reorder level, plus a bulk editor to set levels for all
  // items). getReorderItems() (store.js) reads item.reorderLevel.
  // Request #5 (this batch): "Place Order" button — prefills the Purchase
  // form (supplier from whoever most recently sold us this item, qty = the
  // shortfall back up to the reorder level, rate = that supplier's last
  // rate for it) via the pendingPurchasePrefill hand-off, then jumps to the
  // Purchases page where PurchaseEntry consumes it on mount.
  const placeOrder=it=>{
    const lastSup=getLastSupplierForItem(it.id);
    const shortfall=Math.max(it.reorderLevel-it.available,it.peti||1);
    pendingPurchasePrefill={
      partyId:lastSup?.partyId||'',partyName:lastSup?.partyName||'',
      items:[{itemId:it.id,itemName:it.internal||it.name||'',customerName:it.customer||it.internal||'',
        supplierName:it.supplier||it.internal||'',peti:it.peti||1,qty:shortfall,rate:lastSup?.rate||it.purch||0}],
    };
    navigate('purch-log');
  };
  const reorderBlock=<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
    <div style={{padding:'12px 16px',borderBottom:`1px solid ${C.bdr}`,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <h3 style={{margin:0,fontSize:14,fontWeight:700,color:C.txt}}>🔁 Reorder List · {reorderItems.length}</h3>
      <div style={{display:'flex',gap:10}}>
        {reorderItems.length>0&&<button onClick={()=>{pendingItemsFilter='reorder';navigate('items');}} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.blue,fontWeight:600}}>View all →</button>}
        <button onClick={()=>setReorderEditorOpen(true)} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.blue,fontWeight:600}}>Set levels →</button>
      </div>
    </div>
    {reorderItems.length===0
      ?<div style={{padding:'20px',textAlign:'center',color:C.muted,fontSize:13}}>{state.items.some(it=>it.reorderLevel>0)?'Nothing below its reorder level ✓':'No reorder levels set yet'}</div>
      :reorderItems.slice(0,8).map(it=>
        <div key={it.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`,gap:10}}>
          <div style={{minWidth:0,fontSize:12,fontWeight:600,color:C.txt,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
            {it.dispatchName||it.internal||it.name}
            {it.reserved>0&&<span style={{display:'block',fontSize:10,color:C.sub,fontWeight:400}}>{it.stock||0} on hand − {it.reserved} to go out</span>}
          </div>
          <div style={{display:'flex',alignItems:'center',gap:8,flexShrink:0}}>
            <Badge v={it.available+' / '+it.reorderLevel} color={it.available<=0?'red':'amber'}/>
            <Btn onClick={()=>placeOrder(it)} size="sm" variant="secondary">Place Order</Btn>
          </div>
        </div>)}
  </div>;

  const followupsBlock=<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
    <div style={{padding:'12px 16px',borderBottom:`1px solid ${C.bdr}`,background:'#FFF8C5',display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <h3 style={{margin:0,fontSize:14,fontWeight:700,color:C.amberBright}}>📋 Follow-ups · {followupsDue.length} due</h3>
      {followupsUpcoming.length>0&&<span style={{fontSize:11,color:C.sub}}>{followupsUpcoming.length} upcoming</span>}
    </div>
    {[...followupsDue,...followupsUpcoming].length===0
      ?<div style={{padding:'28px',textAlign:'center',color:C.muted,fontSize:13}}>No follow-ups pending ✓</div>
      :[...followupsDue,...followupsUpcoming].slice(0,8).map((f,i)=>{
        const isDue=f.followUpDate<=t;
        return <div key={i} style={{display:'flex',alignItems:'flex-start',gap:10,padding:'10px 16px',borderBottom:`1px solid ${C.bdr}`,background:isDue?'#FFFFF0':'transparent'}}>
          <div style={{flex:1,minWidth:0}}>
            <div onClick={()=>{const p=state.parties.find(pp=>pp.id===f.partyId);if(p)setLedgerParty(p);}}
              style={{fontWeight:600,color:C.blue,fontSize:13,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}}>{f.partyName}</div>
            <div style={{fontSize:11,marginTop:1}}>
              <span style={{color:TAG_COLORS[f.tags[0]]||C.blue,fontWeight:700}}>{f.label}</span>
              <span style={{color:C.sub}}>{' · '}{isDue?'Due today':'Due '+fmtD(f.followUpDate)}</span>
            </div>
            <div style={{fontSize:11,color:C.muted,fontStyle:'italic',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>"{f.response}"</div>
          </div>
          <div style={{display:'flex',gap:5,flexShrink:0}}>
            <button onClick={()=>markDone(f.id)} style={{padding:'3px 8px',borderRadius:5,background:C.greenSoft,color:C.green,border:`1px solid ${C.green}40`,cursor:'pointer',fontSize:11,fontWeight:700,fontFamily:'inherit'}}>Done</button>
            <button onClick={()=>navigate('outstanding')} style={{padding:'3px 8px',borderRadius:5,background:C.blueSoft,color:C.blue,border:`1px solid ${C.blue}40`,cursor:'pointer',fontSize:11,fontWeight:600,fontFamily:'inherit'}}>View</button>
          </div>
        </div>;
      })}
  </div>;
  const topOutstandingBlock=<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
    <div style={{padding:'12px 16px',borderBottom:`1px solid ${C.bdr}`,display:'flex',justifyContent:'space-between'}}>
      <h3 style={{margin:0,fontSize:14,fontWeight:700,color:C.txt}}>Top Outstanding</h3>
      <button onClick={()=>navigate('outstanding')} style={{background:'none',border:'none',cursor:'pointer',fontSize:12,color:C.blue,fontWeight:600}}>All →</button>
    </div>
    {odParties.length===0
      ?<div style={{padding:'20px',textAlign:'center',color:C.muted,fontSize:13}}>No outstanding dues ✓</div>
      :odParties.slice(0,6).map((p,i)=><div key={i} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`}}>
        <div>
          <div onClick={()=>setLedgerParty(p)} style={{fontWeight:600,color:C.blue,fontSize:12,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}}>{p.name}</div>
          <div style={{fontSize:10,color:C.muted}}>{p.city}·{p.route}</div>
        </div>
        <span style={{fontWeight:700,color:C.red,fontVariantNumeric:'tabular-nums',fontSize:13}}>{fmt(p.od)}</span>
      </div>)}
  </div>;
  // Previously its own full-width "Quick Actions" card below the stat row;
  // moved to sit top-right of the greeting header on desktop (mirroring the
  // existing "+ New Sale" top-bar button's position) — a compact single row
  // of pill buttons rather than a bordered card with a title. Still renders
  // as the original card grid on mobile, where there's no header real-estate
  // to dock onto.
  const quickActions=[{l:'New Sale Order',i:'📲',m:'orders',c:C.amber},{l:'Outstanding',i:'⏰',m:'outstanding',c:C.red},{l:'Parties',i:'🏪',m:'parties',c:C.green},{l:'Inventory',i:'📦',m:'items',c:C.purple}];
  const quickActionsBlock=mobile
    ?<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'14px 16px'}}>
      <h3 style={{margin:'0 0 10px',fontSize:14,fontWeight:700,color:C.txt}}>Quick Actions</h3>
      <div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:8}}>
        {quickActions.map(a=>(
          <button key={a.m} onClick={()=>navigate(a.m)} style={{display:'flex',flexDirection:'column',alignItems:'center',gap:4,padding:'10px 4px',borderRadius:7,border:`1px solid ${a.c}20`,background:a.c+'08',cursor:'pointer',fontSize:10,fontWeight:600,color:a.c,fontFamily:'inherit'}}>
            <span style={{fontSize:19}}>{a.i}</span>{a.l}
          </button>
        ))}
      </div>
    </div>
    :<div style={{display:'flex',gap:6,flexWrap:'wrap',justifyContent:'flex-end'}}>
      {quickActions.map(a=>(
        <button key={a.m} onClick={()=>navigate(a.m)} title={a.l} style={{display:'flex',alignItems:'center',gap:6,padding:'6px 12px',borderRadius:7,border:'none',background:a.c,color:'#fff',cursor:'pointer',fontSize:12,fontWeight:700,fontFamily:'inherit',whiteSpace:'nowrap'}}>
          <span style={{fontSize:14}}>{a.i}</span>{a.l}
        </button>
      ))}
    </div>;

  return <div>
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',gap:12,marginBottom:18,flexWrap:'wrap'}}>
      <div>
        <h1 style={{margin:0,fontSize:mobile?19:22,fontWeight:800,color:C.txt,letterSpacing:-.5}}>{new Date().getHours()<12?'Good morning':'Good afternoon'}, Pratik 👋</h1>
        <p style={{margin:'3px 0 0',fontSize:13,color:C.sub}}>{new Date().toLocaleDateString('en-IN',{weekday:'long',day:'numeric',month:'long'})}</p>
      </div>
      {!mobile&&quickActionsBlock}
    </div>
    {role==='owner'&&<PaymentDrafts onDone={()=>forceUpdate(n=>n+1)}/>}
    {role==='owner'&&<BooksCheck/>}
    {/* Request #98: exactly 4 top tiles, in this order — Sales This Month,
        Profit This Month, Net of Business Expenses, Pending Sale Orders
        (count, clickable). Profit/Net stay owner-only, consistent with
        every other margin-adjacent figure already gated by role elsewhere
        in this app, so Staff see just the two non-sensitive tiles. */}
    <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(auto-fit,minmax(175px,1fr))',gap:mobile?10:12,marginBottom:18}}>
      <StatCard label="Sales This Month" value={monthSales.length?fmtL(monthAmt):'—'} sub={monthSales.length?<>
        {monthSales.length} invoices
        <div style={{marginTop:2}}>Lighter {fmtL(monthCatSplit.lighter)} · Appliances {fmtL(monthCatSplit.appliances)}</div>
      </>:'No sales'} color={C.green} icon="🧾"/>
      {role==='owner'&&<StatCard label="Profit This Month" value={fmtL(monthProfit.profit)} sub={monthProfit.qty?`${monthProfit.qty} pcs · FIFO landed cost`:'No sales yet'} color={monthProfit.profit>=0?C.green:C.red} icon="💰"/>}
      {role==='owner'&&<StatCard label="Net Profit" value={fmtL(netOfExpenses)} sub={monthBizExpenses?`− ${fmtL(monthBizExpenses)} business expenses`:'No expenses booked'} color={netOfExpenses>=0?C.green:C.red} icon="🧮" onClick={()=>navigate('profit')}/>}
      <StatCard label="Pending Sale Orders" value={String(pendingOrdersCount)} sub={pendingOrdersCount?'Awaiting dispatch':'All clear'} color={pendingOrdersCount>0?C.amber:C.green} icon="📲" onClick={()=>navigate('orders')}/>
    </div>
    {/* Finance tiles — Total Receivables / Receivables Due / Total Payables
        (owner-only, same gate as Accounts/Profit — it's a purchase-cost-
        adjacent liability figure) / Total Stock Value at selling price
        (not cost, so visible to Staff too, same as item.sale already is). */}
    <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(auto-fit,minmax(175px,1fr))',gap:mobile?10:12,marginBottom:18}}>
      <StatCard label="Total Receivables" value={fmtL(financeTiles.receivables)} sub="Outstanding from customers" color={C.blue} icon="📥" onClick={()=>navigate('outstanding')}/>
      <StatCard label="Receivables Due" value={fmtL(financeTiles.due)} sub={financeTiles.due>0?'Past credit terms':'Nothing overdue ✓'} color={financeTiles.due>0?C.red:C.green} icon="⏰" onClick={()=>navigate('outstanding')}/>
      {role==='owner'&&<StatCard label="Total Payables" value={fmtL(financeTiles.payables)} sub="Owed to suppliers/transporters" color={C.amber} icon="📤"/>}
      <StatCard label="Stock Value (Selling Price)" value={fmtL(financeTiles.stockValueAtSale)} sub="Current stock × sale rate" color={C.purple} icon="📦" onClick={()=>navigate('items')}/>
    </div>
    {reorderEditorOpen&&<ReorderLevelEditorModal onClose={()=>{setReorderEditorOpen(false);forceUpdate();}}/>}
    {mobile
      ?<div style={{display:'flex',flexDirection:'column',gap:12}}>
        {quickActionsBlock}
        {followupsBlock}
        {topOutstandingBlock}
        {pendingOrdersBlock}
        {pendingPurchasesBlock}
        {outOfStockBlock}
        {reorderBlock}
      </div>
      :<div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:14,alignItems:'start'}}>
        <div style={{display:'flex',flexDirection:'column',gap:12}}>
          {followupsBlock}
          {topOutstandingBlock}
          {outOfStockBlock}
        </div>
        <div style={{display:'flex',flexDirection:'column',gap:12}}>
          {pendingOrdersBlock}
          {pendingPurchasesBlock}
          {reorderBlock}
        </div>
      </div>}
    {reviewOrder&&<ReviewOrderModal order={reviewOrder} onClose={()=>setReviewOrder(null)}
      onSaved={sale=>{setReviewOrder(null);setDoneSale(sale);}}/>}
    {/* doneSale is handled by the single InvoiceModal rendered at the App()
        level (shared with OrdersModule) — no second render site needed here. */}
    {viewPurchase&&<PurchaseViewModal purchase={viewPurchase} onClose={()=>setViewPurchase(null)}/>}
  </div>;
}

// Bulk editor for request #5/#6 — "give option to set reorder levels for
// all items" — one screen listing every active item with an editable
// reorder-level number input, following the same inline-edit/blur-to-save
// pattern as ItemNamingEditor above (no separate save button per row).
function ReorderLevelEditorModal({onClose}){
  const[search,setSearch]=useState('');
  const[items,setItems]=useState(()=>state.items.filter(it=>it.active!==false).sort((a,b)=>(a.cat||'').localeCompare(b.cat||'')||(a.internal||a.name||'').localeCompare(b.internal||b.name||'')));
  const filtered=items.filter(it=>!search||(it.internal||it.customer||it.name||'').toLowerCase().includes(search.toLowerCase()));
  const update=(id,val)=>{
    setItems(list=>list.map(it=>it.id===id?{...it,reorderLevel:val}:it));
    setReorderLevel(id,val);
  };
  return <Modal title="Reorder Levels" onClose={onClose} width={640}>
    <p style={{margin:'0 0 12px',fontSize:12,color:C.sub}}>Set a reorder level (pcs) per item — items at or below this level show up in the Dashboard's Reorder list. Leave at 0 to exclude an item.</p>
    <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search items…"
      style={{width:'100%',marginBottom:12,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
    <div style={{maxHeight:420,overflow:'auto',border:`1px solid ${C.bdr}`,borderRadius:8}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA',position:'sticky',top:0}}>
          <th style={{padding:'8px 12px',textAlign:'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>Item</th>
          <th style={{padding:'8px 12px',textAlign:'right',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>Stock</th>
          <th style={{padding:'8px 12px',textAlign:'right',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase'}}>Reorder Level</th>
        </tr></thead>
        <tbody>
          {filtered.length===0&&<tr><td colSpan={3} style={{padding:30,textAlign:'center',color:C.muted}}>No items match</td></tr>}
          {filtered.map(it=><tr key={it.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'6px 12px',fontWeight:600,color:C.txt}}>{it.internal||it.name}</td>
            <td style={{padding:'6px 12px',textAlign:'right',color:C.sub}}>{it.stock||0}</td>
            <td style={{padding:'4px 6px',textAlign:'right'}}>
              <input type="number" min={0} value={it.reorderLevel||0} onChange={e=>update(it.id,Math.max(0,Number(e.target.value)||0))}
                style={{width:80,padding:'5px 8px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12.5,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </Modal>;
}

// ── ITEM MASTERS ──────────────────────────────────────────────────────────────
function CategoryDetail({cat,items,onClose}){
  const mobile=useIsMobile();
  const[search,setSearch]=useState('');
  const[page,setPage]=useState(0);
  const PAGE=20;
  // includeInactive=true (request #137): this drill-down is reached from
  // CategoryAnalytics, which now folds discontinued items into its totals
  // too — keeping this at the old filtered default would make the detail
  // view's item list/totals disagree with the summary row that opened it.
  const metrics=useMemo(()=>getAllItemMetrics(true),[state.sales.length,state.purchases.length,state.items.length]);
  const expectedMap=useMemo(()=>getExpectedStockMap(),[state.purchases.length]);
  // FIFO-costed stock value — item.purch is a flat rate only refreshed by the
  // offline seed/import script, so it goes stale the moment an in-app
  // purchase lands at a different rate. getFifoStockMap layers real
  // purchase/sale/repair-expense events (dated, itemId-tagged) on top of a
  // reconciled baseline instead — see its definition in store.js.
  const fifoMap=useMemo(()=>getFifoStockMap(),[state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  const catMetrics=useMemo(()=>metrics.filter(m=>(m.item.cat||'Other')===cat),[metrics,cat]);
  const b=useMemo(()=>catMetrics.reduce((s,m)=>{
    const stock=m.item.stock||0;
    const fifo=fifoMap[m.item.id];
    s.stock+=stock; s.stockValue+=fifo?fifo.value:(stock*(m.item.purch||0)); s.damaged+=(m.item.damaged||0);
    s.totalSoldQty+=m.totalSoldQty; s.totalRevenue+=m.totalRevenue; s.profit+=m.profit; s.expected+=(expectedMap[m.item.id]||0);
    return s;
  },{stock:0,stockValue:0,damaged:0,totalSoldQty:0,totalRevenue:0,profit:0,expected:0}),[catMetrics,expectedMap,fifoMap]);
  const avgProfitPct=b.totalRevenue>0?Math.round(b.profit/b.totalRevenue*1000)/10:0;
  const itemRows=useMemo(()=>catMetrics.filter(m=>!search||(m.item.internal||m.item.name||'').toLowerCase().includes(search.toLowerCase())).sort((a,b)=>b.totalRevenue-a.totalRevenue),[catMetrics,search]);
  const pageRows=itemRows.slice(page*PAGE,(page+1)*PAGE);
  const totalPages=Math.ceil(itemRows.length/PAGE);
  const detailColumns=[
    {key:'item',label:'Item',render:m=><span style={{fontWeight:600,color:C.txt}}>{m.item.internal||m.item.name}</span>},
    {key:'stock',label:'Stock',align:'right',render:m=><span style={{color:C.sub}}>{m.item.stock||0}</span>},
    {key:'stockValue',label:'Stock Value',align:'right',render:m=>{
      const fifo=fifoMap[m.item.id];
      const v=fifo?fifo.value:((m.item.stock||0)*(m.item.purch||0));
      return <span style={{fontWeight:600,color:C.txt}}>{fmt(v)}</span>;
    }},
    {key:'expected',label:'Expected',align:'right',render:m=>{
      const expected=expectedMap[m.item.id]||0;
      return <span style={{color:expected>0?C.amber:C.muted}}>{expected>0?'+'+expected:'—'}</span>;
    }},
    {key:'sold',label:'Sold',align:'right',render:m=><span style={{color:C.sub}}>{m.totalSoldQty}</span>},
    {key:'revenue',label:'Revenue',align:'right',render:m=><span style={{fontWeight:600,color:C.txt}}>{fmt(m.totalRevenue)}</span>},
    {key:'profit',label:'Profit',align:'right',render:m=><span style={{fontWeight:600,color:m.profit>=0?C.blue:C.red}}>{fmt(m.profit)}</span>},
    {key:'profitPct',label:'Profit %',align:'right',render:m=>{
      const pct=m.totalRevenue>0?Math.round(m.profit/m.totalRevenue*1000)/10:0;
      return <Badge v={pct+'%'} color={pct>25?'green':pct>15?'amber':'red'}/>;
    }},
    {key:'damaged',label:'Damaged',align:'right',render:m=><span style={{color:(m.item.damaged||0)>0?C.amber:C.sub}}>{m.item.damaged||0}</span>},
  ];
  return <Modal title={cat+' — Category Detail'} onClose={onClose} width={720}>
    <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(4,1fr)',gap:8,marginBottom:16}}>
      {[['Items',catMetrics.length],['Stock (pcs)',b.stock],['Stock Value',fmt(b.stockValue)],['Damaged Stock',b.damaged+' pcs'],
        ['Total Sold (pcs)',b.totalSoldQty],['Total Revenue',fmt(b.totalRevenue)],['Profit Earned',fmt(b.profit)],['Avg Profit %',avgProfitPct+'%'],['Expected (Incoming)',b.expected+' pcs']]
        .map(([label,value],i)=><div key={i} style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>{label}</div>
          <div style={{fontSize:14,fontWeight:800,color:C.txt}}>{value}</div>
        </div>)}
    </div>
    <div style={{background:C.surf,borderRadius:7,border:`1px solid ${C.bdr}`,padding:'7px 11px',marginBottom:12}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search items in this category…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{border:mobile?'none':`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden'}}>
      <CardTable mobile={mobile} columns={detailColumns} rows={pageRows} keyFn={(m,i)=>i} emptyLabel="No items match"/>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:12}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages} · {itemRows.length} items</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
  </Modal>;
}

function CategoryAnalytics(){
  const[catDetail,setCatDetail]=useState(null);
  const[showHidden,setShowHidden]=useState(false);
  const allRows=useMemo(()=>{
    // Request #137: includeInactive=true — discontinued items' stock,
    // damaged pcs, and historical sold/revenue/profit used to vanish from
    // these totals the moment an item was marked inactive, understating
    // the category's real numbers. Every OTHER caller of getAllItemMetrics
    // still gets the filtered (active-only) default — this is the one view
    // that explicitly wants the fuller picture.
    const metrics=getAllItemMetrics(true);
    const expectedMap=getExpectedStockMap();
    // See getFifoStockMap in store.js — replaces the flat, easily-stale
    // item.purch×stock estimate with FIFO-costed layers built from real
    // dated purchase/sale/repair events.
    const fifoMap=getFifoStockMap();
    const grandRevenue=metrics.reduce((s,m)=>s+m.totalRevenue,0);
    const byCat={};
    for(const m of metrics){
      const cat=m.item.cat||'Other';
      if(!byCat[cat])byCat[cat]={cat,count:0,stock:0,stockValue:0,damaged:0,totalSoldQty:0,totalRevenue:0,profit:0,expected:0,petis:0,loose:0};
      const b=byCat[cat];
      const stock=m.item.stock||0;
      const fifo=fifoMap[m.item.id];
      b.count++; b.stock+=stock; b.stockValue+=fifo?fifo.value:(stock*(m.item.purch||0)); b.damaged+=(m.item.damaged||0);
      b.totalSoldQty+=m.totalSoldQty; b.totalRevenue+=m.totalRevenue; b.profit+=m.profit; b.expected+=(expectedMap[m.item.id]||0);
      // Request #135: peti+loose breakdown. Each item has its own peti
      // (carton) size — same usesPeti convention as formatStockQty/
      // ItemDetail elsewhere (a peti size of 1 means "sold loose", except
      // the Lighter category where 1 is a real peti) — summed per category
      // using each item's own size, so a category mixing box sizes still
      // gets a sensible "N full petis + M loose pcs" total.
      const peti=m.item.peti||1;
      const usesPeti=m.item.cat==='Lighter'||peti>1;
      if(usesPeti){ b.petis+=Math.floor(stock/peti); b.loose+=stock%peti; }
      else { b.loose+=stock; }
    }
    return Object.values(byCat).map(b=>({
      ...b,
      avgProfitPct: b.totalRevenue>0?Math.round(b.profit/b.totalRevenue*1000)/10:0,
      shareOfBusiness: grandRevenue>0?Math.round(b.totalRevenue/grandRevenue*1000)/10:0,
    })).sort((a,b)=>b.totalRevenue-a.totalRevenue);
  },[state.sales.length,state.purchases.length,state.items.length,state.repairExpenses.length]);
  // Request #133: categories the user has chosen to hide from this view —
  // soft dismissal only (hideCategoryFromAnalytics/unhideCategoryFromAnalytics
  // in store.js), same "Hidden (n)" collapsible pattern already used for
  // Dashboard's Out of Stock list.
  const hiddenSet=new Set(state.hiddenCategories||[]);
  const visibleRows=useMemo(()=>allRows.filter(r=>!hiddenSet.has(r.cat)),[allRows,state.hiddenCategories.length]);
  const hiddenRows=useMemo(()=>allRows.filter(r=>hiddenSet.has(r.cat)),[allRows,state.hiddenCategories.length]);
  const totals=useMemo(()=>visibleRows.reduce((s,r)=>({count:s.count+r.count,stock:s.stock+r.stock,stockValue:s.stockValue+r.stockValue,damaged:s.damaged+r.damaged,totalSoldQty:s.totalSoldQty+r.totalSoldQty,totalRevenue:s.totalRevenue+r.totalRevenue,profit:s.profit+r.profit,expected:s.expected+r.expected,petis:s.petis+r.petis,loose:s.loose+r.loose,shareOfBusiness:s.shareOfBusiness+r.shareOfBusiness}),{count:0,stock:0,stockValue:0,damaged:0,totalSoldQty:0,totalRevenue:0,profit:0,expected:0,petis:0,loose:0,shareOfBusiness:0}),[visibleRows]);
  const mobile=useIsMobile();
  // Request #134 fix: the old footer was a hand-built flex row with only 5
  // of the 11 columns, laid out with justifyContent:'space-between' — it
  // was never actually aligned under the table's real column grid (whose
  // widths are driven by content, not fixed %), so it visibly drifted out
  // of alignment. Appending a real "Total" row through the exact same
  // columns/render path as every other row guarantees pixel-perfect
  // alignment, since it's the same <td> grid, not a separate layout.
  const totalRow={cat:'__TOTAL__',...totals,avgProfitPct:totals.totalRevenue>0?Math.round(totals.profit/totals.totalRevenue*1000)/10:0};
  const tableRows=visibleRows.length>0?[...visibleRows,totalRow]:visibleRows;
  const columns=[
    {key:'cat',label:'Category',render:r=>r.cat==='__TOTAL__'?<span style={{fontWeight:800,color:C.txt}}>Total</span>:<Badge v={r.cat} color="blue"/>},
    {key:'count',label:'Items',align:'right',render:r=><span style={{color:C.sub,fontWeight:r.cat==='__TOTAL__'?700:400}}>{r.count}</span>},
    {key:'stock',label:'Stock (Peti+Pcs)',align:'right',render:r=>
      <span style={{color:C.sub,fontWeight:r.cat==='__TOTAL__'?700:400}}>
        {r.petis>0?`${r.petis} peti${r.petis===1?'':'s'} + ${r.loose} pc${r.loose===1?'':'s'}`:`${r.loose} pc${r.loose===1?'':'s'}`}
        <span style={{color:C.muted}}> ({r.stock})</span>
      </span>},
    {key:'expected',label:'Expected',align:'right',render:r=><span style={{color:r.expected>0?C.amber:C.muted,fontWeight:r.cat==='__TOTAL__'?700:400}}>{r.expected>0?'+'+r.expected:'—'}</span>},
    {key:'stockValue',label:'Stock Value',align:'right',render:r=><span style={{fontWeight:600,color:C.txt}}>{fmt(r.stockValue)}</span>},
    {key:'sold',label:'Sold (pcs)',align:'right',render:r=><span style={{color:C.sub,fontWeight:r.cat==='__TOTAL__'?700:400}}>{r.totalSoldQty}</span>},
    {key:'revenue',label:'Revenue',align:'right',render:r=><span style={{fontWeight:600,color:C.txt}}>{fmt(r.totalRevenue)}</span>},
    {key:'profit',label:'Profit',align:'right',render:r=><span style={{fontWeight:600,color:r.profit>=0?C.blue:C.red}}>{fmt(r.profit)}</span>},
    {key:'profitPct',label:'Profit %',align:'right',render:r=><Badge v={r.avgProfitPct+'%'} color={r.avgProfitPct>25?'green':r.avgProfitPct>15?'amber':'red'}/>},
    {key:'share',label:'Share of Biz',align:'right',render:r=><span style={{color:C.sub,fontWeight:r.cat==='__TOTAL__'?700:400}}>{r.shareOfBusiness}%</span>},
    {key:'damaged',label:'Damaged',align:'right',render:r=><span style={{color:r.damaged>0?C.amber:C.sub,fontWeight:r.cat==='__TOTAL__'?700:400}}>{r.damaged}</span>},
    {key:'hide',label:'',align:'right',render:r=>r.cat==='__TOTAL__'?null:
      <span onClick={e=>e.stopPropagation()}><IconBtn onClick={()=>hideCategoryFromAnalytics(r.cat)} title="Hide this category">🙈</IconBtn></span>},
  ];
  return <div>
    {catDetail&&<CategoryDetail cat={catDetail} onClose={()=>setCatDetail(null)}/>}
    <SectionHead title="Category Analytics" sub={`${totals.count} items (incl. discontinued) · ${fmt(totals.stockValue)} total stock value · click a category for item-level detail`}/>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={tableRows} keyFn={(r,i)=>r.cat+i}
        rowStyle={r=>r.cat==='__TOTAL__'?{background:'#F6F8FA',borderTop:`2px solid ${C.bdr}`}:null}
        onRowClick={r=>{if(r.cat!=='__TOTAL__')setCatDetail(r.cat);}} emptyLabel="No categories to show"/>
    </div>
    {hiddenRows.length>0&&<div style={{marginTop:10}}>
      <button onClick={()=>setShowHidden(v=>!v)} style={{width:'100%',textAlign:'left',padding:'8px 12px',background:'none',border:'none',cursor:'pointer',fontSize:11,color:C.sub,fontWeight:600,fontFamily:'inherit'}}>
        {showHidden?'▾':'▸'} Hidden categories ({hiddenRows.length})
      </button>
      {showHidden&&<div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
        {hiddenRows.map(r=>
          <div key={r.cat} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 16px',borderBottom:`1px solid ${C.bdr}`,gap:10}}>
            <div style={{minWidth:0,fontSize:12,color:C.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.cat} · {r.count} items · {fmt(r.stockValue)}</div>
            <IconBtn onClick={()=>unhideCategoryFromAnalytics(r.cat)} title="Unhide">👁️</IconBtn>
          </div>)}
      </div>}
    </div>}
  </div>;
}

function ItemLog(){
  const[search,setSearch]=useState('');
  const[dateFrom,setDateFrom]=useState('');
  const[dateTo,setDateTo]=useState('');
  const[dirF,setDirF]=useState('');
  const[page,setPage]=useState(0);
  const PAGE=50;

  const allRows=useMemo(()=>getAllItemRows().sort((a,b)=>b.d.localeCompare(a.d)),[state.sales.length,state.purchases.length]);

  const filtered=useMemo(()=>allRows.filter(r=>
    (!search||(r.item||'').toLowerCase().includes(search.toLowerCase())||(r.party||'').toLowerCase().includes(search.toLowerCase()))&&
    (!dateFrom||r.d>=dateFrom)&&(!dateTo||r.d<=dateTo)&&
    (!dirF||r.dir===dirF)
  ),[allRows,search,dateFrom,dateTo,dirF]);

  const pageData=filtered.slice(page*PAGE,(page+1)*PAGE);
  const totalPages=Math.ceil(filtered.length/PAGE);
  const totalIn=Math.round(filtered.filter(r=>r.dir==='in').reduce((s,r)=>s+(r.qty||0),0));
  const totalOut=Math.round(Math.abs(filtered.filter(r=>r.dir==='out').reduce((s,r)=>s+(r.qty||0),0)));
  const mobile=useIsMobile();
  const columns=[
    {key:'date',label:'Date',render:r=><span style={{whiteSpace:'nowrap',color:C.sub}}>{fmtD(r.d)}{r.isNew&&<span style={{fontSize:10,color:C.blue,fontWeight:700,marginLeft:5}}>NEW</span>}</span>},
    {key:'item',label:'Item',render:r=><span style={{fontWeight:600,color:C.txt}}>{r.item||'—'}</span>},
    {key:'party',label:'Party',render:r=><span style={{color:C.sub}}>{r.party||'—'}</span>},
    {key:'qty',label:'Qty',align:'right',render:r=><span style={{color:r.dir==='out'&&r.qty<0?C.amber:C.txt}}>{r.qty}</span>},
    {key:'rate',label:'Rate ₹',align:'right',render:r=><span style={{color:C.sub}}>{fmt(r.rate)}</span>},
    {key:'amount',label:'Amount',align:'right',render:r=><span style={{fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(r.amount)}</span>},
    {key:'type',label:'Type',align:'center',render:r=><Badge v={r.isReturn?'Return':r.dir==='in'?'Purchased':'Sold'} color={r.isReturn?'amber':r.dir==='in'?'green':'blue'}/>},
  ];

  return <div>
    <SectionHead title="Item Log" sub={`${filtered.length} lines · ${totalIn} pcs in · ${totalOut} pcs out`}/>
    <div style={{display:'flex',gap:10,marginBottom:14,flexWrap:'wrap',alignItems:'center'}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search item or party…"
        style={{flex:1,minWidth:200,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}
        onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
      <input type="date" value={dateFrom} onChange={e=>{setDateFrom(e.target.value);setPage(0);}}
        style={{padding:'8px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      <input type="date" value={dateTo} onChange={e=>{setDateTo(e.target.value);setPage(0);}}
        style={{padding:'8px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      <Chip v="All" active={!dirF} onClick={()=>{setDirF('');setPage(0);}}/>
      <Chip v="Purchased" active={dirF==='in'} onClick={()=>{setDirF('in');setPage(0);}}/>
      <Chip v="Sold" active={dirF==='out'} onClick={()=>{setDirF('out');setPage(0);}}/>
      {(search||dateFrom||dateTo||dirF)&&<Btn onClick={()=>{setSearch('');setDateFrom('');setDateTo('');setDirF('');setPage(0);}} variant="secondary" size="sm">Clear</Btn>}
    </div>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={pageData} keyFn={(r,i)=>i} emptyLabel="No entries match"
        rowStyle={r=>r.isNew?{background:C.blueSoft}:null}/>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:14,flexWrap:'wrap'}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages} · {filtered.length} lines</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
  </div>;
}

// Sells off a batch straight from a non-plain-stock bucket (damaged/repaired)
// or from a discontinued item — none of which the normal multi-line SaleEntry
// flow can reach (it only searches active items and only sells from `stock`).
// Deliberately a standalone one-line sale, not routed through SaleEntry's
// qty/rate wizard — this is a clearance/one-off action, not a regular sale.
// Known limitation: if this sale is later edited via EditSaleModal, its
// qty-delta reconciliation restores/deducts the item's plain `stock` field
// (the same as any other sale line) rather than the original bucket — editing
// a bucket-sourced quick-sale after the fact is an edge case left unhandled.
function QuickSellModal({item,source,onClose,onSold}){
  const{toast,TC}=useToast();
  const mobile=useIsMobile();
  const buckets=[
    {key:'stock',label:'Fresh stock',qty:item.stock||0},
    {key:'damaged',label:'Damaged stock',qty:item.damaged||0},
    {key:'repaired',label:'Repaired stock',qty:item.repaired||0},
  ].filter(b=>b.qty>0);
  const[bucket,setBucket]=useState(source||buckets[0]?.key||'stock');
  const[date,setDate]=useState(today());
  const[pq,setPq]=useState('');
  const[partyId,setPartyId]=useState('');
  const[qty,setQty]=useState('');
  // Damaged/repaired items can have their own default selling price set in
  // their respective inventory lists (they're usually sold at a discount
  // off the fresh-stock rate) — prefill from that override when selling out
  // of that bucket, falling back to the normal item.sale rate otherwise.
  const defaultRateFor=b=>(b==='damaged'?item.damagedSalePrice:b==='repaired'?item.repairedSalePrice:null)||item.sale||0;
  const[rate,setRate]=useState(defaultRateFor(bucket));
  const changeBucket=b=>{setBucket(b);setRate(defaultRateFor(b));};
  const custs=useMemo(()=>state.parties.filter(isCustomerParty).sort((a,b)=>a.name.localeCompare(b.name)),[]);
  const sel=custs.find(p=>p.id===partyId);
  const psugg=useMemo(()=>pq.length<1?[]:custs.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,8),[pq,custs]);
  const avail=buckets.find(b=>b.key===bucket)?.qty||0;
  const doSave=()=>{
    const q=Number(qty);
    if(!partyId)return toast('Select a party','error');
    if(!q||q<=0||q>avail)return toast('Enter a valid qty (≤ '+avail+' available)','error');
    const r=Number(rate)||0;
    const line={itemId:item.id,itemName:item.internal||item.name||'',customerName:item.customer||item.internal||'',dispatchName:item.dispatchName||item.internal||'',qty:q,rate:r,amount:q*r,stockSource:bucket!=='stock'?bucket:undefined};
    const sale={id:uid('SAL'),date,partyId,partyName:sel?.name||'',transport:'',bilty:'',freightMode:'topay',freightAmt:0,freightAddToInv:false,creditDays:sel?.credit||30,items:[line],total:q*r,createdAt:new Date().toISOString()};
    state.sales=[sale,...state.sales];save.sales();
    state.items=state.items.map(x=>x.id===item.id?{...x,[bucket]:(x[bucket]||0)-q}:x);
    save.items();
    toast('Sale recorded ✓');
    onSold?.();
    onClose();
  };
  return <Modal title={'Sell "'+(item.internal||item.name)+'"'} onClose={onClose} width={440}>
    <TC/>
    {buckets.length>1&&<div style={{marginBottom:12}}>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:6}}>Sell from</div>
      <div style={{display:'flex',gap:6,flexWrap:'wrap'}}>
        {buckets.map(b=><Chip key={b.key} v={b.label+' ('+b.qty+')'} active={bucket===b.key} onClick={()=>changeBucket(b.key)}/>)}
      </div>
    </div>}
    {buckets.length===0&&<div style={{padding:'10px 14px',background:C.redSoft,borderRadius:8,color:C.red,fontSize:12,marginBottom:12}}>No stock left in any bucket for this item.</div>}
    <Grid2>
      <Inp label="Date" value={date} onChange={setDate} type="date"/>
      <Inp label={'Qty (pcs) · '+avail+' available'} value={qty} onChange={setQty} type="number"/>
      <Inp label="Rate ₹/pc" value={rate} onChange={setRate} type="number"/>
      <div style={{fontSize:12,color:C.sub,alignSelf:'end',paddingBottom:8}}>Amount: <strong style={{color:C.txt}}>{fmt((Number(qty)||0)*(Number(rate)||0))}</strong></div>
    </Grid2>
    <div style={{marginTop:10}}>
      <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:6}}>Party</div>
      {sel
        ?<div style={{padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
          <span style={{fontWeight:600,color:C.txt,fontSize:13}}>{sel.name}</span>
          <button onClick={()=>setPartyId('')} style={{background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
        </div>
        :<>
          <input value={pq} onChange={e=>setPq(e.target.value)} placeholder="Search customer…" autoFocus
            style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
          {psugg.length>0&&<div style={{marginTop:6,border:`1px solid ${C.bdr}`,borderRadius:7,overflow:'hidden'}}>
            {psugg.map(p=><div key={p.id} onClick={()=>{setPartyId(p.id);setPq('');}} style={{padding:'7px 12px',cursor:'pointer',borderBottom:`1px solid ${C.bdr}`,fontSize:13}}>{p.name}</div>)}
          </div>}
        </>}
    </div>
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:18}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doSave} disabled={buckets.length===0}>Record Sale</Btn>
    </div>
  </Modal>;
}

// Discontinued items keep their damaged stock on the books (going inactive
// doesn't clear it), and the only path to actually clear it out — repair,
// correct back to stock, or sell off — lives on this one screen. Sorting
// active items first and discontinued items into their own block below (vs.
// just interleaving them in whatever order state.items happens to be in)
// makes that damaged-but-discontinued stock something you actually notice
// here, instead of easy to scroll past unlabeled.
function DamagedInventory(){
  // Request #136 — group by category (with a per-category pcs+value
  // subtotal banner, same visual convention as ItemMasters' groupHeader)
  // instead of one flat list, so "which categories are actually carrying
  // the damaged stock" is visible at a glance rather than needing to scan
  // every row's Category column and add it up by hand. Sort by category
  // first so adjacent-row comparison in groupHeader works; keep the
  // existing "discontinued items last" ordering as the tie-break within
  // a category.
  const sortItems=list=>[...list].sort((a,b)=>(a.cat||'Other').localeCompare(b.cat||'Other')||((a.active===false?1:0)-(b.active===false?1:0)));
  const[items,setItems]=useState(()=>sortItems(state.items.filter(it=>(it.damaged||0)>0)));
  const[repairQty,setRepairQty]=useState({});
  const[fixQty,setFixQty]=useState({});
  const[priceVal,setPriceVal]=useState({});
  const[sellItem,setSellItem]=useState(null);
  const{toast,TC}=useToast();
  const refresh=()=>setItems(sortItems(state.items.filter(it=>(it.damaged||0)>0)));
  const doSetPrice=it=>{
    const v=priceVal[it.id];
    if(v===undefined||v==='')return;
    const n=Number(v);
    if(isNaN(n)||n<0)return toast('Enter a valid price','error');
    state.items=state.items.map(x=>x.id===it.id?{...x,damagedSalePrice:n}:x);
    save.items();
    setPriceVal(p=>({...p,[it.id]:''}));
    refresh();
    toast('Selling price set ✓');
  };
  // A returned-goods trail (a sales return that touched this item) means the
  // damaged qty is legitimate. Anything sitting in damaged with NO such trail
  // can only have gotten there before purchases were fixed to land in stock
  // instead — i.e. it's very likely fresh stock stuck in the wrong bucket.
  const hasReturnHistory=useMemo(()=>{
    const ids=new Set();
    for(const s of state.sales) if(s.type==='return') for(const l of (s.items||[])) if(l.itemId) ids.add(l.itemId);
    return ids;
  },[state.sales.length]);
  // Who each item's damaged pieces were recovered from — cross-references
  // every return line landed as 'damaged' back to the return it came from, so
  // "why is this damaged" has an answer beyond just a running count.
  const damageSources=useMemo(()=>{
    const map={};
    for(const s of state.sales){
      if(s.type!=='return')continue;
      for(const l of (s.items||[])){
        if(!l.itemId||l.destination!=='damaged')continue;
        (map[l.itemId]=map[l.itemId]||[]).push({date:s.date,party:s.partyName,qty:Math.abs(l.qty||0),note:l.damageNote||''});
      }
    }
    for(const arr of Object.values(map))arr.sort((a,b)=>b.date.localeCompare(a.date));
    return map;
  },[state.sales.length]);
  const doRepair=it=>{
    const q=Number(repairQty[it.id])||0;
    if(q<=0||q>(it.damaged||0))return toast('Enter a valid qty (≤ damaged)','error');
    repairStock(it.id,q);
    setRepairQty(r=>({...r,[it.id]:''}));
    refresh();
    toast('Moved '+q+' pcs to repaired stock ✓');
  };
  const doCorrect=it=>{
    const q=Number(fixQty[it.id])||0;
    if(q<=0||q>(it.damaged||0))return toast('Enter a valid qty (≤ damaged)','error');
    correctDamagedToStock(it.id,q);
    setFixQty(f=>({...f,[it.id]:''}));
    refresh();
    toast('Corrected '+q+' pcs back to stock ✓');
  };
  const totalDamaged=items.reduce((s,it)=>s+(it.damaged||0),0);
  const totalValue=items.reduce((s,it)=>s+(it.damaged||0)*(it.purch||0),0);
  const discontinuedCount=items.filter(it=>it.active===false).length;
  // Per-category subtotal for the groupHeader banner below (request #136).
  const catTotals=useMemo(()=>{
    const map={};
    for(const it of items){
      const cat=it.cat||'Other';
      const b=map[cat]||(map[cat]={pcs:0,value:0});
      b.pcs+=(it.damaged||0); b.value+=(it.damaged||0)*(it.purch||0);
    }
    return map;
  },[items]);
  const mobile=useIsMobile();
  const columns=[
    {key:'item',label:'Item',render:it=>{
      const suspect=!hasReturnHistory.has(it.id);
      return <div>
        <span style={{fontWeight:600,color:C.txt}}>{it.internal||it.name}</span>
        {it.active===false&&<span style={{marginLeft:6,fontSize:10,fontWeight:700,color:C.muted,border:`1px solid ${C.bdr}`,borderRadius:4,padding:'1px 5px'}}>DISCONTINUED</span>}
        {suspect&&<div title="No sales-return on record for this item — likely a purchase that landed here before that bug was fixed, not real damage" style={{fontSize:10,color:C.amberBright,fontWeight:700,marginTop:2}}>⚠ No return on record</div>}
      </div>;
    }},
    {key:'cat',label:'Category',render:it=><span style={{color:C.sub}}>{it.cat||'—'}</span>},
    {key:'damaged',label:'Damaged (pcs)',align:'right',render:it=><span style={{fontWeight:700,color:C.amber}}>{it.damaged||0}</span>},
    {key:'value',label:'Value',align:'right',render:it=><span style={{color:C.sub}}>{fmt((it.damaged||0)*(it.purch||0))}</span>},
    {key:'sellPrice',label:'Selling Price ₹',align:'right',render:it=>
      <div style={{display:'flex',gap:4,justifyContent:'flex-end',alignItems:'center'}}>
        <input type="number" value={priceVal[it.id]??''} onChange={e=>setPriceVal(p=>({...p,[it.id]:e.target.value}))}
          placeholder={String(it.damagedSalePrice||it.sale||0)} onKeyDown={e=>{if(e.key==='Enter')doSetPrice(it);}}
          style={{width:65,padding:'4px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit'}}/>
        <Btn onClick={()=>doSetPrice(it)} size="sm" variant="secondary">Set</Btn>
      </div>},
    {key:'repair',label:'Repair (genuinely damaged)',align:'right',render:it=>
      <div style={{display:'flex',gap:4,justifyContent:'flex-end',alignItems:'center'}}>
        <input type="number" value={repairQty[it.id]||''} onChange={e=>setRepairQty(r=>({...r,[it.id]:e.target.value}))}
          placeholder="qty" onKeyDown={e=>{if(e.key==='Enter')doRepair(it);}}
          style={{width:55,padding:'4px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit'}}/>
        <Btn onClick={()=>doRepair(it)} size="sm">Repair</Btn>
      </div>},
    {key:'correct',label:'Correct (never damaged)',align:'right',render:it=>
      <div style={{display:'flex',gap:4,justifyContent:'flex-end',alignItems:'center'}}>
        <input type="number" value={fixQty[it.id]||''} onChange={e=>setFixQty(f=>({...f,[it.id]:e.target.value}))}
          placeholder="qty" onKeyDown={e=>{if(e.key==='Enter')doCorrect(it);}}
          style={{width:55,padding:'4px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit'}}/>
        <Btn onClick={()=>doCorrect(it)} size="sm" variant="secondary">→ Stock</Btn>
      </div>},
    {key:'sell',label:'Sell off',align:'right',render:it=><Btn onClick={()=>setSellItem(it)} size="sm" variant="amber">Sell</Btn>},
  ];
  const renderSubRow=it=>{
    const sources=damageSources[it.id]||[];
    if(!sources.length)return null;
    const suspect=!hasReturnHistory.has(it.id);
    return <div style={{padding:mobile?'8px 0 0':'2px 12px 9px 12px',background:mobile?'transparent':(suspect?C.amberSoft:'#FAFAFA')}}>
      <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.3,marginBottom:3}}>Recovered from</div>
      {sources.slice(0,4).map((s,i)=><div key={i} style={{display:'flex',justifyContent:'space-between',fontSize:11,color:C.sub,padding:'1px 0'}}>
        <span>{fmtD(s.date)} · {s.party} · {s.qty} pc{s.qty===1?'':'s'}{s.note?' — '+s.note:''}</span>
      </div>)}
      {sources.length>4&&<div style={{fontSize:10,color:C.muted}}>+{sources.length-4} more</div>}
    </div>;
  };
  return <div>
    <TC/>
    {sellItem&&<QuickSellModal item={sellItem} source="damaged" onClose={()=>setSellItem(null)} onSold={refresh}/>}
    <SectionHead title="Damaged Inventory" sub={`${items.length} items${discontinuedCount?` (${discontinuedCount} discontinued)`:''} · ${totalDamaged} pcs · ${fmt(totalValue)} value`}/>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={items} keyFn={it=>it.id} emptyLabel="No damaged stock ✓"
        renderSubRow={renderSubRow}
        groupHeader={(it,prev)=>{
          const cat=it.cat||'Other';
          const prevCat=prev?(prev.cat||'Other'):null;
          if(cat===prevCat)return null;
          const b=catTotals[cat]||{pcs:0,value:0};
          return <div style={{padding:'10px 12px',background:C.blueSoft,fontSize:13,fontWeight:800,color:C.blue,
            borderTop:prev?`2px solid ${C.blue}`:'none',borderRadius:mobile?7:0,marginTop:mobile&&prev?10:0,
            display:'flex',justifyContent:'space-between',alignItems:'baseline'}}>
            <span>{cat}</span>
            <span style={{fontSize:12,fontWeight:700,color:C.sub}}>{b.pcs} pcs · {fmt(b.value)}</span>
          </div>;
        }}
        rowStyle={it=>!hasReturnHistory.has(it.id)?{background:C.amberSoft}:null}/>
    </div>
  </div>;
}

function RepairedInventory(){
  const[items,setItems]=useState(()=>state.items.filter(it=>(it.repaired||0)>0));
  const[editVal,setEditVal]=useState({});
  const[shiftVal,setShiftVal]=useState({});
  const[priceVal,setPriceVal]=useState({});
  const[sellItem,setSellItem]=useState(null);
  const{toast,TC}=useToast();
  const refresh=()=>setItems(state.items.filter(it=>(it.repaired||0)>0));
  const doSetPrice=it=>{
    const v=priceVal[it.id];
    if(v===undefined||v==='')return;
    const n=Number(v);
    if(isNaN(n)||n<0)return toast('Enter a valid price','error');
    state.items=state.items.map(x=>x.id===it.id?{...x,repairedSalePrice:n}:x);
    save.items();
    setPriceVal(p=>({...p,[it.id]:''}));
    refresh();
    toast('Selling price set ✓');
  };
  const doShift=it=>{
    const v=shiftVal[it.id];
    const n=Number(v);
    if(!v||isNaN(n)||n<=0)return toast('Enter a valid quantity','error');
    if(n>(it.repaired||0))return toast('Only '+(it.repaired||0)+' repaired in stock','error');
    shiftRepairedToFresh(it.id,n);
    setShiftVal(s=>({...s,[it.id]:''}));
    refresh();
    toast('Shifted '+n+' pcs to fresh stock ✓');
  };
  // Repaired stock is a direct override here rather than a transfer action —
  // unlike damaged/stock, there's no "move" counterpart to it yet (no sale
  // flow draws from repaired), so correcting a wrong count just means
  // setting the number, the same field Item Masters' edit form exposes.
  const doSet=it=>{
    const v=editVal[it.id];
    if(v===undefined||v==='')return;
    const n=Number(v);
    if(isNaN(n)||n<0)return toast('Enter a valid quantity','error');
    state.items=state.items.map(x=>x.id===it.id?{...x,repaired:n}:x);
    save.items();
    setEditVal(e=>({...e,[it.id]:''}));
    refresh();
    toast('Updated ✓');
  };
  const totalRepaired=items.reduce((s,it)=>s+(it.repaired||0),0);
  const totalValue=items.reduce((s,it)=>s+(it.repaired||0)*(it.purch||0),0);
  const mobile=useIsMobile();
  const columns=[
    {key:'item',label:'Item',render:it=><span style={{fontWeight:600,color:C.txt}}>{it.internal||it.name}</span>},
    {key:'cat',label:'Category',render:it=><span style={{color:C.sub}}>{it.cat||'—'}</span>},
    {key:'repaired',label:'Repaired (pcs)',align:'right',render:it=><span style={{fontWeight:700,color:C.green}}>{it.repaired||0}</span>},
    {key:'value',label:'Value',align:'right',render:it=><span style={{color:C.sub}}>{fmt((it.repaired||0)*(it.purch||0))}</span>},
    {key:'sellPrice',label:'Selling Price ₹',align:'right',render:it=>
      <div style={{display:'flex',gap:4,justifyContent:'flex-end',alignItems:'center'}}>
        <input type="number" value={priceVal[it.id]??''} onChange={e=>setPriceVal(p=>({...p,[it.id]:e.target.value}))}
          placeholder={String(it.repairedSalePrice||it.sale||0)} onKeyDown={e=>{if(e.key==='Enter')doSetPrice(it);}}
          style={{width:65,padding:'4px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit'}}/>
        <Btn onClick={()=>doSetPrice(it)} size="sm" variant="secondary">Set</Btn>
      </div>},
    {key:'correct',label:'Correct qty',align:'right',render:it=>
      <div style={{display:'flex',gap:4,justifyContent:'flex-end',alignItems:'center'}}>
        <input type="number" value={editVal[it.id]??''} onChange={e=>setEditVal(v=>({...v,[it.id]:e.target.value}))}
          placeholder={String(it.repaired||0)} onKeyDown={e=>{if(e.key==='Enter')doSet(it);}}
          style={{width:60,padding:'4px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit'}}/>
        <Btn onClick={()=>doSet(it)} size="sm" variant="secondary">Set</Btn>
      </div>},
    {key:'shift',label:'Shift to fresh',align:'right',render:it=>
      <div style={{display:'flex',gap:4,justifyContent:'flex-end',alignItems:'center'}}>
        <input type="number" value={shiftVal[it.id]??''} onChange={e=>setShiftVal(v=>({...v,[it.id]:e.target.value}))}
          placeholder="qty" onKeyDown={e=>{if(e.key==='Enter')doShift(it);}}
          style={{width:60,padding:'4px 6px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',fontFamily:'inherit'}}/>
        <Btn onClick={()=>doShift(it)} size="sm" variant="success">Shift</Btn>
      </div>},
    {key:'sell',label:'Sell off',align:'right',render:it=><Btn onClick={()=>setSellItem(it)} size="sm" variant="amber">Sell</Btn>},
  ];
  return <div>
    <TC/>
    {sellItem&&<QuickSellModal item={sellItem} source="repaired" onClose={()=>setSellItem(null)} onSold={refresh}/>}
    <SectionHead title="Repaired Inventory" sub={`${items.length} items · ${totalRepaired} pcs · ${fmt(totalValue)} value`}/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Kept separate from fresh stock by default — repaired units are usually sold on their own (often at a discount). Use "Shift to fresh" to merge a batch back into regular sellable stock, or "Sell" to sell it directly from the repaired bucket.</div>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={items} keyFn={it=>it.id} emptyLabel="No repaired stock"/>
    </div>
  </div>;
}

// Read-only audit trail of every moveItemStock() transfer (see MoveStockModal
// above) — surfaces the reason text captured at the time of the transfer so a
// stock-count correction between two items is explainable later, not silent.
function StockAdjustmentLog(){
  const mobile=useIsMobile();
  const rows=[...state.stockAdjustments].sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||''));
  const columns=[
    {key:'date',label:'Date',render:r=>fmtD(r.date)},
    {key:'from',label:'From Item',render:r=><span style={{color:C.red,fontWeight:600}}>{r.fromItemName||'—'}</span>},
    {key:'to',label:'To Item',render:r=><span style={{color:C.green,fontWeight:600}}>{r.toItemName||'—'}</span>},
    {key:'qty',label:'Qty',align:'right',render:r=><span style={{fontWeight:700,color:C.txt}}>{r.qty||0}</span>},
    {key:'reason',label:'Reason',render:r=><span style={{color:C.sub}}>{r.reason||'—'}</span>},
  ];
  return <div>
    <SectionHead title="Stock Adjustments" sub={`${rows.length} adjustment${rows.length===1?'':'s'} logged`}/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Every stock transfer between two items (via "Move" in Inventory), plus damaged/repaired/fresh bucket movements for a single item, is logged here with the reason given, so a correction is always explainable later.</div>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={rows} keyFn={r=>r.id} emptyLabel="No stock adjustments yet"/>
    </div>
  </div>;
}

function ItemNamingEditor(){
  const[items,setItems]=useState(()=>[...state.items].sort((a,b)=>(a.cat||'').localeCompare(b.cat||'')||(a.internal||a.name||'').localeCompare(b.internal||b.name||'')));
  const[search,setSearch]=useState('');
  const{toast,TC}=useToast();
  const active=items.filter(it=>it.active!==false);
  const filtered=active.filter(it=>!search||[it.internal,it.customer,it.supplier,it.dispatchName].some(v=>(v||'').toLowerCase().includes(search.toLowerCase())));
  const update=(id,field,val)=>setItems(list=>list.map(it=>it.id===id?{...it,[field]:val}:it));
  const commit=(id,field)=>{
    const it=items.find(x=>x.id===id);
    state.items=state.items.map(x=>x.id===id?{...x,[field]:it[field]}:x);
    save.itemsSilent();
  };
  return <div>
    <TC/>
    <SectionHead title="Naming Conventions" sub={`${filtered.length} active items · edit any name, click away to save`}/>
    <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search items…"
      style={{width:'100%',marginBottom:14,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}
      onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'auto'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Category','Internal Name','Customer Name','Supplier Name','Dispatch Name'].map((h,i)=><th key={i} style={{padding:'9px 12px',textAlign:'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`,whiteSpace:'nowrap'}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {filtered.length===0&&<tr><td colSpan={5} style={{padding:'40px',textAlign:'center',color:C.muted}}>No items match</td></tr>}
          {filtered.map(it=>(
            <tr key={it.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
              <td style={{padding:'6px 12px',color:C.sub,whiteSpace:'nowrap'}}>{it.cat||'—'}{it.active===false?<span style={{marginLeft:6,fontSize:10,color:C.muted}}>(inactive)</span>:null}</td>
              {['internal','customer','supplier','dispatchName'].map(field=>(
                <td key={field} style={{padding:'4px 6px'}}>
                  <input value={it[field]||''} onChange={e=>update(it.id,field,e.target.value)} onBlur={()=>commit(it.id,field)}
                    style={{width:'100%',minWidth:140,padding:'6px 8px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12.5,outline:'none',fontFamily:'inherit'}}
                    onFocus={e=>e.target.style.borderColor=C.blue}/>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>;
}

// Lets a sub-category (subHead) — the mini-headers inside a category in Item
// Masters' table, e.g. "1B Variants" or "Supya Ivansh" under Gas Stoves — be
// reassigned per item, grouped by category so a messy category can be
// reviewed and fixed item-by-item in one screen. There was previously no UI
// for this field at all (not even in the Add/Edit Item modal), which is how
// a category's sub-groupings silently drift out of sync with reality (an
// item physically belonging to one variant group ends up tagged into
// another, or ungrouped). Reassigning here goes through setItemSubHead
// (above), which also re-sequences sortOrder so the item visually rejoins
// its new group in the main table, not just in this field.
function SubHeadManager(){
  const[items,setItems]=useState(()=>[...state.items]);
  const[catF,setCatF]=useState('');
  const[search,setSearch]=useState('');
  const{toast,TC}=useToast();
  const cats=useMemo(()=>[...new Set(state.items.map(i=>i.cat||'Other'))].sort(),[]);
  const refresh=()=>setItems([...state.items]);
  const scoped=items.filter(it=>it.active!==false&&(!catF||(it.cat||'Other')===catF));
  const filtered=scoped.filter(it=>!search||(it.internal||it.name||'').toLowerCase().includes(search.toLowerCase()));
  const sorted=filtered.slice().sort((a,b)=>normSubHeadDisplay(a.subHead||'￿').localeCompare(normSubHeadDisplay(b.subHead||'￿'))||(a.sortOrder??Infinity)-(b.sortOrder??Infinity)||(a.internal||'').localeCompare(b.internal||''));
  // Dedupe suggestions by normalized text too, so the datalist offers one
  // entry per real group instead of a near-duplicate per casing variant
  // already lurking in the data.
  const existingSubHeads=useMemo(()=>{
    const byNorm=new Map();
    for(const it of scoped){ if(!it.subHead) continue; const k=normSubHeadDisplay(it.subHead); if(!byNorm.has(k))byNorm.set(k,it.subHead); }
    return[...byNorm.values()].sort();
  },[scoped]);
  const applySubHead=(it,val)=>{
    setItemSubHead(it.id,val);
    refresh();
    toast(val?'Moved to "'+val.trim()+'" ✓':'Ungrouped ✓');
  };
  return <div>
    <TC/>
    <SectionHead title="Sub-Categories" sub="Fix which variant/sub-group each item belongs to within its category"/>
    <div style={{display:'flex',gap:8,marginBottom:10,flexWrap:'wrap'}}>
      <Chip v="All categories" active={!catF} onClick={()=>setCatF('')}/>
      {cats.map(c=><Chip key={c} v={c} active={catF===c} onClick={()=>setCatF(catF===c?'':c)}/>)}
    </div>
    <div style={{background:C.surf,borderRadius:7,border:`1px solid ${C.bdr}`,padding:'7px 11px',marginBottom:12}}>
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search items…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <datalist id="subhead-suggestions">{existingSubHeads.map(s=><option key={s} value={s}/>)}</datalist>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Category','Item','Stock','Sub-Category'].map((h,i)=><th key={i} style={{padding:'9px 12px',textAlign:i===2?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`,whiteSpace:'nowrap'}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {sorted.length===0&&<tr><td colSpan={4} style={{padding:'40px',textAlign:'center',color:C.muted}}>No items match</td></tr>}
          {sorted.map((it,i)=>{
            const prevSubHead=i>0?sorted[i-1].subHead:undefined;
            const showHeader=normSubHeadDisplay(it.subHead)!==normSubHeadDisplay(prevSubHead);
            return <Fragment key={it.id}>
              {showHeader&&<tr><td colSpan={4} style={{padding:'6px 12px',background:C.amberSoft,fontSize:11,fontWeight:800,color:C.amberBright,borderLeft:`3px solid ${C.amber}`,textTransform:'uppercase',letterSpacing:.5}}>{it.subHead||'Ungrouped'}</td></tr>}
              <tr style={{borderBottom:`1px solid ${C.bdr}`}}>
                <td style={{padding:'6px 12px',color:C.sub,whiteSpace:'nowrap'}}>{it.cat||'Other'}</td>
                <td style={{padding:'6px 12px',fontWeight:600,color:C.txt}}>{it.internal||it.name}</td>
                <td style={{padding:'6px 12px',textAlign:'right',color:C.sub}}>{it.stock||0}</td>
                <td style={{padding:'4px 6px'}}>
                  <input defaultValue={it.subHead||''} list="subhead-suggestions" placeholder="— none —"
                    onBlur={e=>{if(e.target.value!==(it.subHead||''))applySubHead(it,e.target.value);}}
                    onKeyDown={e=>{if(e.key==='Enter')e.target.blur();}}
                    style={{width:'100%',minWidth:160,padding:'6px 8px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12.5,outline:'none',fontFamily:'inherit'}}
                    onFocus={e=>e.target.style.borderColor=C.blue}/>
                </td>
              </tr>
            </Fragment>;
          })}
        </tbody>
      </table>
    </div>
  </div>;
}

function ItemDetail({item,onClose}){
  const{toast,TC}=useToast();
  const mobile=useIsMobile();
  const role=useRole();
  const[search,setSearch]=useState('');
  const[typeF,setTypeF]=useState('all');
  const[page,setPage]=useState(0);
  const[damaged,setDamaged]=useState(item.damaged||0);
  const[repaired,setRepaired]=useState(item.repaired||0);
  const[repairQty,setRepairQty]=useState('');
  const[dmgQty,setDmgQty]=useState('');
  const[fixQty,setFixQty]=useState('');
  const[stock,setStock]=useState(item.stock||0);
  // Drill-down (request #97): clicking a ledger row opens the full sale/
  // purchase, same pattern PartyLedger already uses.
  const[viewSale,setViewSale]=useState(null);
  const[viewPurchase,setViewPurchase]=useState(null);
  const PAGE=20;
  const metrics=useMemo(()=>getItemMetrics(item),[item.id,state.sales.length,state.purchases.length,state.items.length]);
  const grandRevenue=useMemo(()=>getAllItemMetrics().reduce((s,m)=>s+m.totalRevenue,0),[state.sales.length,state.purchases.length]);
  const shareOfBusiness=grandRevenue>0?Math.round(metrics.totalRevenue/grandRevenue*1000)/10:0;
  const peti=item.peti||1;
  const petiCount=Math.floor(stock/peti);
  const looseCount=stock-petiCount*peti;
  // FIFO-costed value/avg rate (see getFifoStockMap in store.js) instead of
  // the flat item.purch×stock estimate — item.purch only updates when the
  // offline seed script re-runs, so it drifts stale as soon as an in-app
  // purchase lands at a different rate.
  const fifo=useMemo(()=>getFifoStockMap()[item.id],[item.id,state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  const stockValue=fifo?fifo.value:(stock*(item.purch||0));
  const fifoAvgRate=fifo?Math.round(fifo.avgRate*100)/100:(item.purch||0);
  const expectedQty=useMemo(()=>state.purchases.filter(p=>!p.receivedDate).reduce((s,p)=>{
    const l=(p.items||[]).find(x=>x.itemId===item.id);
    return s+(l?l.qty:0);
  },0),[item.id,state.purchases.length]);
  // "To Go Out" (request #96): qty already committed to open Sales Orders
  // for this item — see getReservedStockMap in store.js.
  const reservedQty=useMemo(()=>getReservedStockMap()[item.id]||0,[item.id,state.orders.length]);
  // Per-sale FIFO cost/margin (see getFifoSaleCosts in store.js) — keyed by
  // saleId, only populated for in-app sales (same documented FIFO-costing
  // restriction as getFifoStockMap/getFifoSaleMarginMap: historical,
  // pre-app sale rows have no dated layer to cost against).
  const fifoSaleCosts=useMemo(()=>getFifoSaleCosts(item.id),[item.id,state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  // Landing cost of the stock still sitting on the shelf — base FIFO rate +
  // a value-weighted share of that purchase's transport/loading/packing
  // extra charges + the 1%/month interest burden accrued from the time we
  // paid the supplier for it up to today (it hasn't sold yet, so the
  // interest clock on that money is still running). See getItemLandingCost
  // in store.js for the full replay logic. Owner-only, same gating as every
  // other cost/margin figure in this component.
  const landing=useMemo(()=>role==='owner'?getItemLandingCost(item.id):null,[item.id,role,state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  // Item-to-item stock adjustments (moveItemStock/MoveStockModal, logged to
  // state.stockAdjustments with a required reason — see that function's
  // comment) touch this item's stock exactly like a sale or purchase does,
  // but previously never showed up in the item ledger at all, making a
  // transfer invisible here even though it changed the stock number. Each
  // adjustment that names this item as source or target becomes its own
  // ledger row, dir 'transfer_out'/'transfer_in' so it's clearly distinct
  // from a sale/purchase but still flows through the same running-balance
  // walk below.
  const transferRows=useMemo(()=>state.stockAdjustments
    .filter(a=>a.fromItemId===item.id||a.toItemId===item.id||a.itemId===item.id)
    .map(a=>{
      if(a.fromItemId===item.id)return{d:a.date,item:item.internal,qty:a.qty,rate:0,amount:0,dir:'transfer_out',party:'→ '+(a.toItemName||'?')+(a.reason?' · '+a.reason:''),isTransfer:true,adjId:a.id};
      if(a.toItemId===item.id)return{d:a.date,item:item.internal,qty:a.qty,rate:0,amount:0,dir:'transfer_in',party:'← '+(a.fromItemName||'?')+(a.reason?' · '+a.reason:''),isTransfer:true,adjId:a.id};
      // Single-item adjustment (damaged/repaired/correction, logged by
      // logStockAdjustment — see that function's comment) — qty there is
      // already signed: negative left sellable stock, positive returned to
      // it, so it plugs into rowDelta below exactly like a transfer does.
      const q=Number(a.qty||0);
      const label=a.type==='toDamaged'?'Moved to damaged':a.type==='shiftToFresh'?'Repaired stock promoted to fresh':a.type==='correction'?'Corrected back to stock':'Stock adjustment';
      return{d:a.date,item:item.internal,qty:Math.abs(q),rate:0,amount:0,dir:q>=0?'transfer_in':'transfer_out',party:label+(a.reason?' · '+a.reason:''),isTransfer:true,adjId:a.id};
    }),
    [item.id,item.internal,state.stockAdjustments.length]);
  // Physical-count reconciliations (reconcileItemStock/state.stockReconciliations
  // — see that function's comment) are ground truth: the user counted the
  // shelf and the book qty was overwritten to match. Each becomes its own
  // ledger row carrying the absolute physicalQty it reset to (plus the
  // bookQty it corrected from), used below to anchor/reset the running
  // balance instead of just flowing through as another delta.
  const reconcileRows=useMemo(()=>state.stockReconciliations
    .filter(a=>a.itemId===item.id)
    .map(a=>({d:a.date,item:item.internal,qty:Math.abs(a.diff||0),rate:0,amount:0,dir:(a.diff||0)>=0?'in':'out',party:'Physical count: book '+a.bookQty+' → counted '+a.physicalQty+(a.notes?' · '+a.notes:''),isReconcile:true,bookQty:a.bookQty,physicalQty:a.physicalQty,recId:a.id})),
    [item.id,item.internal,state.stockReconciliations.length]);
  // Running balance: walk every row (sales/returns/purchases/transfers/
  // reconciliations) for this item chronologically, computing each row's
  // stock balance AFTER it.
  const rowDelta=r=>r.dir==='in'||r.dir==='transfer_in'?Number(r.qty||0):-Number(r.qty||0);
  const allRowsWithBalance=useMemo(()=>{
    const combined=[...metrics.rows,...transferRows,...reconcileRows].sort((a,b)=>a.d.localeCompare(b.d));
    const firstRecIdx=combined.findIndex(r=>r.isReconcile);
    let out;
    if(firstRecIdx===-1){
      // No physical count ever recorded for this item — fall back to
      // anchoring on current stock (mirroring the obGap reconciliation
      // PartyLedger uses for party.ob), since it's the one known-accurate
      // point we have. Any stock-affecting event with no logged row (a
      // damaged/repair/correction move made before logStockAdjustment
      // started tracking these) has no date to sit on, so its effect is
      // unavoidably smeared across the whole history below — there's no
      // ground-truth checkpoint here to detect or isolate it against. Doing
      // a physical count (Inventory → Reconcile Stock) is what turns this
      // into the exact, honest math in the branch below.
      const net=combined.reduce((s,r)=>s+rowDelta(r),0);
      let bal=stock-net;
      out=combined.map(r=>{ bal+=rowDelta(r); return{...r,balance:bal}; });
    } else {
      // At least one physical count exists — treat it (and every later one)
      // as an absolute reset rather than a delta, so a reconciliation
      // actually fixes the ledger, not just item.stock in isolation.
      const before=combined.slice(0,firstRecIdx);
      const from=combined.slice(firstRecIdx);
      const firstRec=combined[firstRecIdx];
      // Backward segment: walk from the first reconciliation's recorded
      // bookQty (the balance the system believed right before that count)
      // back through every earlier row.
      const beforeWithBalance=new Array(before.length);
      let runningAfter=firstRec.bookQty;
      for(let i=before.length-1;i>=0;i--){
        beforeWithBalance[i]={...before[i],balance:runningAfter};
        runningAfter-=rowDelta(before[i]);
      }
      // Forward segment: start at the first reconciliation's physicalQty and
      // walk forward by delta, re-snapping to physicalQty (not delta) at
      // every later reconciliation encountered along the way.
      const fromWithBalance=[];
      let bal=null;
      for(const r of from){
        if(r.isReconcile){ bal=r.physicalQty; fromWithBalance.push({...r,balance:bal}); }
        else { bal+=rowDelta(r); fromWithBalance.push({...r,balance:bal}); }
      }
      out=[...beforeWithBalance,...fromWithBalance];
      // If the final computed balance still doesn't match current stock,
      // something moved item.stock after the last reconciliation with no
      // matching dated row (again, a pre-logStockAdjustment damaged/repair/
      // correction move) — surface it honestly as its own row instead of
      // hiding the gap or corrupting earlier balances to paper over it.
      const residual=stock-bal;
      if(residual!==0){
        out.push({d:today(),item:item.internal,qty:Math.abs(residual),rate:0,amount:0,
          dir:residual>=0?'transfer_in':'transfer_out',
          party:'Unexplained stock change since last count — no matching record found',
          isResidual:true,balance:stock});
      }
    }
    return out;
  },[metrics,transferRows,reconcileRows,stock]);
  const rows=useMemo(()=>allRowsWithBalance
    .filter(r=>!search||(r.party||'').toLowerCase().includes(search.toLowerCase()))
    .filter(r=>typeF==='all'||(typeF==='sale'?r.dir==='out':typeF==='purch'?r.dir==='in':(r.dir==='transfer_out'||r.dir==='transfer_in'||r.isReconcile||r.isResidual)))
    .sort((a,b)=>b.d.localeCompare(a.d)),[allRowsWithBalance,search,typeF]);
  const pageRows=rows.slice(page*PAGE,(page+1)*PAGE);
  const totalPages=Math.ceil(rows.length/PAGE);
  const doRepair=()=>{
    const q=Number(repairQty)||0;
    if(q<=0||q>damaged)return toast('Enter a valid qty (≤ damaged)','error');
    repairStock(item.id,q);
    setDamaged(d=>d-q); setRepaired(r=>r+q); setRepairQty('');
    toast('Moved '+q+' pcs to repaired stock ✓');
  };
  const doMoveDamaged=()=>{
    const q=Number(dmgQty)||0;
    if(q<=0||q>stock)return toast('Enter a valid qty (≤ stock)','error');
    moveToDamaged(item.id,q);
    setStock(s=>s-q); setDamaged(d=>d+q); setDmgQty('');
    toast('Moved '+q+' pcs to damaged');
  };
  // Not a repair — for units that were never actually damaged (e.g. a
  // purchase mis-routed into the damaged bucket by a since-fixed bug), this
  // corrects them straight back to plain stock without touching repaired.
  const doCorrect=()=>{
    const q=Number(fixQty)||0;
    if(q<=0||q>damaged)return toast('Enter a valid qty (≤ damaged)','error');
    correctDamagedToStock(item.id,q);
    setDamaged(d=>d-q); setStock(s=>s+q); setFixQty('');
    toast('Corrected '+q+' pcs back to stock ✓');
  };
  const Card=({label,value,color})=>(
    <div style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`}}>
      <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>{label}</div>
      <div style={{fontSize:14,fontWeight:800,color:color||C.txt}}>{value}</div>
    </div>
  );
  return <Modal title={(item.internal||item.name)+' — Item Detail'} onClose={onClose} width={680}>
    <TC/>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:16}}>
      <div>
        <div style={{fontSize:11,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>Current Stock</div>
        <div style={{fontSize:26,fontWeight:800,color:stock<=0?C.red:C.txt,fontVariantNumeric:'tabular-nums'}}>{petiCount} peti + {looseCount} pcs</div>
        <div style={{fontSize:11,color:C.sub,marginTop:2}}>{stock} pcs total · {fmt(stockValue)} value</div>
      </div>
      <div style={{textAlign:'right'}}>
        <Badge v={item.cat||'Other'} color="blue"/>
        <div style={{fontSize:11,color:C.sub,marginTop:6}}>Sale ₹{item.sale}{role==='owner'&&<> · Purch ₹{item.purch}{fifo&&Math.abs(fifoAvgRate-(item.purch||0))>0.01?<span style={{color:C.blue}}> · FIFO avg ₹{fifoAvgRate}</span>:null}</>}</div>
      </div>
    </div>
    <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(4,1fr)',gap:8,marginBottom:16}}>
      <Card label="Total Sold" value={metrics.totalSoldQty+' pcs'}/>
      <Card label="Total Purchased" value={metrics.totalPurchQty+' pcs'}/>
      {role==='owner'&&<Card label="Profit Earned" value={fmt(metrics.profit)} color={metrics.profit>=0?C.blue:C.red}/>}
      {role==='owner'&&<Card label="Avg Profit %" value={metrics.avgProfitPct+'%'}/>}
      <Card label="Total Revenue" value={fmt(metrics.totalRevenue)}/>
      <Card label="Share of Business" value={shareOfBusiness+'%'}/>
      <div style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Damaged Stock</div>
        <div style={{fontSize:14,fontWeight:800,color:damaged>0?C.amber:C.txt}}>{damaged} pcs</div>
        {stock>0&&<div style={{display:'flex',gap:4,alignItems:'center',marginTop:4}}>
          <input type="number" value={dmgQty} onChange={e=>setDmgQty(e.target.value)} placeholder="qty"
            onKeyDown={e=>{if(e.key==='Enter')doMoveDamaged();}}
            style={{width:50,padding:'2px 5px',borderRadius:4,border:`1px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit'}}/>
          <button onClick={doMoveDamaged} style={{border:'none',background:'none',color:C.amber,cursor:'pointer',fontSize:11,fontWeight:700}}>← Move here</button>
        </div>}
        {damaged>0&&<div style={{display:'flex',gap:4,alignItems:'center',marginTop:4}}>
          <input type="number" value={fixQty} onChange={e=>setFixQty(e.target.value)} placeholder="qty"
            onKeyDown={e=>{if(e.key==='Enter')doCorrect();}}
            style={{width:50,padding:'2px 5px',borderRadius:4,border:`1px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit'}}/>
          <button onClick={doCorrect} title="For units that were never actually damaged — e.g. a purchase wrongly landed here"
            style={{border:'none',background:'none',color:C.muted,cursor:'pointer',fontSize:11,fontWeight:700,textDecoration:'underline'}}>Not damaged, → stock</button>
        </div>}
      </div>
      <div style={{background:'#F9FAFB',borderRadius:7,padding:'8px 10px',border:`1px solid ${C.bdr}`}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Repaired Stock</div>
        <div style={{fontSize:14,fontWeight:800,color:repaired>0?C.green:C.txt}}>{repaired} pcs</div>
        {damaged>0&&<div style={{display:'flex',gap:4,alignItems:'center',marginTop:4}}>
          <input type="number" value={repairQty} onChange={e=>setRepairQty(e.target.value)} placeholder="qty"
            onKeyDown={e=>{if(e.key==='Enter')doRepair();}}
            style={{width:50,padding:'2px 5px',borderRadius:4,border:`1px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit'}}/>
          <button onClick={doRepair} style={{border:'none',background:'none',color:C.blue,cursor:'pointer',fontSize:11,fontWeight:700}}>Repair</button>
        </div>}
      </div>
      <Card label="Stock Value" value={fmt(stockValue)}/>
      <Card label="Expected (Incoming)" value={expectedQty+' pcs'} color={expectedQty>0?C.amber:C.txt}/>
      <Card label="To Go Out" value={reservedQty+' pcs'} color={reservedQty>0?C.blue:C.txt}/>
      <Card label="Available to Sell" value={Math.max(0,stock-reservedQty)+' pcs'} color={(stock-reservedQty)<=0?C.red:C.txt}/>
    </div>
    {((item.photos||[]).length>0||(item.specs||[]).length>0||item.dimensions)&&
      <div style={{background:'#F9FAFB',borderRadius:8,border:`1px solid ${C.bdr}`,padding:'10px 12px',marginBottom:16}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4,marginBottom:8}}>Catalogue</div>
        {(item.photos||[]).length>0&&<div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:(item.specs||[]).length||item.dimensions?10:0}}>
          {item.photos.map(url=><img key={url} src={url} alt="" style={{width:56,height:56,objectFit:'cover',borderRadius:6,border:`1px solid ${C.bdr}`}}/>)}
        </div>}
        <div style={{display:'flex',gap:10,flexWrap:'wrap'}}>
          {item.dimensions&&<span style={{fontSize:11,color:C.sub}}><b style={{color:C.txt}}>Dimensions:</b> {item.dimensions}</span>}
          {(item.specs||[]).filter(s=>s.label||s.value).map((s,i)=><span key={i} style={{fontSize:11,color:C.sub}}><b style={{color:C.txt}}>{s.label}:</b> {s.value}</span>)}
        </div>
      </div>}
    {role==='owner'&&landing&&landing.qty>0&&
      <div style={{background:'#F9FAFB',borderRadius:8,border:`1px solid ${C.bdr}`,padding:'10px 12px',marginBottom:16}}>
        <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4,marginBottom:8}}>Landing Cost of Stock on Hand — per piece{landing.hasUntraceable?' (approx.)':''}</div>
        <div style={{display:'grid',gridTemplateColumns:mobile?'repeat(2,1fr)':'repeat(4,1fr)',gap:8}}>
          <Card label="Base Rate" value={fmt(landing.baseRate)}/>
          <Card label="Transport/pc" value={fmt(landing.transportPerPc)}/>
          <Card label="Interest/pc" value={fmt(landing.interestPerPc)} color={C.amber}/>
          <Card label="Landing Cost/pc" value={fmt(landing.landingCostPerPc)} color={C.blue}/>
        </div>
        {landing.hasUntraceable&&<div style={{fontSize:10,color:C.muted,marginTop:8}}>Some of the stock on hand couldn't be traced to a specific purchase (pre-app opening stock) — transport/interest shown is computed only over the traceable portion and spread across all {landing.qty} pcs.</div>}
      </div>}
    <div style={{display:'flex',gap:8,marginBottom:10,flexWrap:'wrap'}}>
      <Chip v="All" active={typeF==='all'} onClick={()=>{setTypeF('all');setPage(0);}}/>
      <Chip v="Sales only" active={typeF==='sale'} onClick={()=>{setTypeF('sale');setPage(0);}}/>
      <Chip v="Purchases only" active={typeF==='purch'} onClick={()=>{setTypeF('purch');setPage(0);}}/>
      <Chip v="Adjustments only" active={typeF==='transfer'} onClick={()=>{setTypeF('transfer');setPage(0);}}/>
    </div>
    <div style={{background:C.surf,borderRadius:7,border:`1px solid ${C.bdr}`,padding:'7px 11px',marginBottom:12}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search by party…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{border:mobile?'none':`1px solid ${C.bdr}`,borderRadius:8,overflowX:'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} keyFn={(r,i)=>i} rows={pageRows} emptyLabel="No purchase/sale entries for this item"
        onRowClick={r=>{
          if(r.saleId){const found=state.sales.find(x=>x.id===r.saleId);if(found)setViewSale(found);}
          else if(r.purchaseId){const found=state.purchases.find(x=>x.id===r.purchaseId);if(found)setViewPurchase(found);}
        }}
        columns={[
          {key:'date',label:'Date',render:r=><span style={{whiteSpace:'nowrap',color:C.sub}}>{fmtD(r.d)}</span>},
          {key:'party',label:'Party',render:r=>{
            const clickable=!!(r.saleId||r.purchaseId);
            return <span style={{fontWeight:500,color:clickable?C.blue:C.txt,textDecoration:clickable?'underline':'none',textDecorationStyle:'dotted'}}>{r.party||'—'}</span>;
          }},
          {key:'qty',label:'Qty',align:'right',render:r=>Math.abs(r.qty||0)},
          {key:'rate',label:'Rate',align:'right',render:r=>r.isTransfer||r.isReconcile||r.isResidual?<span style={{color:C.muted}}>—</span>:<span style={{color:C.sub}}>{fmt(r.rate)}</span>},
          {key:'amount',label:'Amount',align:'right',render:r=>r.isTransfer||r.isReconcile||r.isResidual?<span style={{color:C.muted}}>—</span>:<span style={{fontWeight:700,color:C.blue}}>{fmt(Math.abs(r.amount||0))}</span>},
          {key:'margin',label:'Margin',align:'right',render:r=>{
            if(r.dir!=='out'||r.isReturn||r.isReconcile||r.isResidual)return<span style={{color:C.muted}}>—</span>;
            const m=r.saleId&&fifoSaleCosts[r.saleId];
            if(!m)return<span style={{color:C.muted}} title="No FIFO cost data — historical sale predating in-app tracking">—</span>;
            return<span title="FIFO-costed margin at the time of this sale">
              <Badge v={m.marginPct+'%'} color={m.marginPct>25?'green':m.marginPct>15?'amber':'red'}/>
              <span style={{fontSize:11,color:C.sub,marginLeft:4}}>{fmt(m.marginPerPc)}/pc</span>
            </span>;
          }},
          {key:'type',label:'Type',align:'center',render:r=>
            r.isResidual?<Badge v="Unreconciled" color="red"/>
            :r.isReconcile?<Badge v="Physical Count" color="blue"/>
            :r.dir==='transfer_out'?<Badge v="Transferred Out" color="amber"/>
            :r.dir==='transfer_in'?<Badge v="Transferred In" color="green"/>
            :<Badge v={r.isReturn?'Return':r.dir==='in'?'Purchased':'Sold'} color={r.isReturn?'amber':r.dir==='in'?'green':'blue'}/>},
          {key:'balance',label:'Balance',align:'right',render:r=><span style={{fontWeight:700,color:r.balance<=0?C.red:C.txt,fontVariantNumeric:'tabular-nums'}}>{r.balance}</span>},
        ].filter(c=>role==='owner'||c.key!=='margin')}/>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:12}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages} · {rows.length} entries</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
    {viewSale&&<SaleBillModal sale={viewSale} onClose={()=>setViewSale(null)}/>}
    {viewPurchase&&<PurchaseViewModal purchase={viewPurchase} onClose={()=>setViewPurchase(null)}/>}
  </Modal>;
}

// Mobile Inventory: a real category-wise table of just name+qty (not the
// generic CardTable card-per-row — the user explicitly asked for a table
// here, unlike every other mobile view in this app). Tapping a row expands
// it in place into a detail card (rates, margin, damaged/expected, actions);
// tapping the item name — only live once expanded, since collapsed the
// whole row's job is "tap to expand" — opens the full item ledger
// (ItemDetail), mirroring "clicking the item can expand... clicking further
// on the item name can show the item ledger" from the request verbatim.
// Stock display: petis+pcs for items that actually sell by the peti, plain
// pcs for items that don't. qty/peti===1 normally means "this item is sold
// in pcs, not petis" (a peti breakdown would just repeat the pcs count) —
// except Lighter-category items, where a peti size of 1 is still a real
// peti, not a "no peti" marker (same cat==='Lighter' special-case already
// used for the Home/Lighter BI split in store.js).
function formatStockQty(stock,item){
  const n=stock||0;
  const peti=item.peti||1;
  const usesPeti=item.cat==='Lighter'||peti>1;
  if(!usesPeti)return n+' pc'+(n===1?'':'s');
  const petis=Math.floor(n/peti),pcs=n%peti;
  const parts=[];
  if(petis>0)parts.push(petis+' peti'+(petis===1?'':'s'));
  if(pcs>0||petis===0)parts.push(pcs+' pc'+(pcs===1?'':'s'));
  return parts.join(' ')+' ('+n+' pcs)';
}
function MobileInventoryList({items,catF,saleOf,purchOf,marginOf,expectedMap,reservedMap,onOpenLedger,onMove,onMerge,onEdit,onShare,onSell,role}){
  const[expandedId,setExpandedId]=useState(null);
  if(!items.length)return <div style={{padding:'30px 10px',textAlign:'center',color:C.sub,fontSize:13}}>No items match</div>;
  return <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
    <tbody>
      {items.map((it,i)=>{
        const prev=i>0?items[i-1]:null;
        const showCat=!catF&&(it.cat||'Other')!==(prev?(prev.cat||'Other'):null);
        const showSub=it.subHead&&normSubHeadDisplay(it.subHead)!==normSubHeadDisplay(prev?prev.subHead:undefined);
        const expanded=expandedId===it.id;
        const sale=saleOf(it),purch=purchOf(it),{pct:marginPct,perPc:marginPerPc,isReal}=marginOf(it);
        const stock=it.stock||0,expected=expectedMap[it.id]||0,reserved=(reservedMap||{})[it.id]||0,damaged=it.damaged||0,repaired=it.repaired||0;
        return <Fragment key={it.id}>
          {showCat&&<tr><td colSpan={2} style={{padding:'10px 12px',background:C.blueSoft,fontSize:13,fontWeight:800,color:C.blue,borderTop:prev?`2px solid ${C.blue}`:'none'}}>{it.cat||'Other'}</td></tr>}
          {showSub&&<tr><td colSpan={2} style={{padding:'6px 12px',background:C.amberSoft,fontSize:11,fontWeight:800,color:C.amberBright,borderLeft:`3px solid ${C.amber}`,textTransform:'uppercase',letterSpacing:.5}}>{it.subHead}</td></tr>}
          <tr onClick={()=>setExpandedId(expanded?null:it.id)} style={{borderBottom:expanded?'none':`1px solid ${C.bdr}`,cursor:'pointer',background:expanded?'#F9FAFB':'transparent'}}>
            <td style={{padding:'10px 12px',fontWeight:600,color:C.txt}}>{it.dispatchName||it.internal||it.name}</td>
            <td style={{padding:'10px 12px',textAlign:'right'}}><Badge v={formatStockQty(stock,it)} color={stock<=0?'red':'gray'}/></td>
          </tr>
          {expanded&&<tr style={{borderBottom:`1px solid ${C.bdr}`}}><td colSpan={2} style={{padding:'4px 12px 12px'}}>
            <div style={{background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:9,padding:12,display:'flex',flexDirection:'column',gap:8}} onClick={e=>e.stopPropagation()}>
              <span onClick={()=>onOpenLedger(it)} style={{fontWeight:700,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted',fontSize:14}}>{it.dispatchName||it.internal||it.name} — View Ledger →</span>
              <Row label="Category" value={<Badge v={it.cat||'Other'} color="blue"/>}/>
              <Row label="Peti Size" value={it.peti+' pcs'}/>
              <Row label="Selling Rate" value={fmt(sale)}/>
              {role==='owner'&&<Row label="Landed Cost" value={fmt(purch)}/>}
              {role==='owner'&&<Row label="Avg Margin" value={<span>
                <Badge v={marginPct+'%'} color={marginPct>25?'green':marginPct>15?'amber':'red'}/>
                <span style={{fontSize:11,color:C.sub,marginLeft:4}}>{fmt(marginPerPc)}/pc{!isReal?' (est.)':''}</span>
              </span>}/>}
              {damaged>0&&<Row label="Damaged" value={<Badge v={damaged+' pcs'} color="amber"/>}/>}
              {repaired>0&&<Row label="Repaired" value={<Badge v={repaired+' pcs'} color="green"/>}/>}
              {expected>0&&<Row label="Expected" value={<span style={{color:C.amber,fontWeight:700}}>+{expected}</span>}/>}
              {reserved>0&&<Row label="To Go Out" value={<span style={{color:C.blue,fontWeight:700}}>−{reserved}</span>}/>}
              <div style={{display:'flex',justifyContent:'flex-end',marginTop:4}}>
                <RowActionsMenu items={[
                  {label:'Sell off stock',icon:'💸',onClick:()=>onSell(it),
                    show:(it.active===false||damaged>0||repaired>0)&&(stock+damaged+repaired)>0},
                  {label:'Share',icon:'📤',onClick:()=>onShare(it)},
                  {label:'Move stock',icon:'🔀',onClick:()=>onMove(it)},
                  {label:'Merge',icon:'🔗',onClick:()=>onMerge(it)},
                  {label:'Edit',icon:'✏️',onClick:()=>onEdit(it)},
                ]}/>
              </div>
            </div>
          </td></tr>}
        </Fragment>;
      })}
    </tbody>
  </table>;
}
function Row({label,value}){
  return <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:10}}>
    <span style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>{label}</span>
    <span style={{fontSize:13,color:C.txt,textAlign:'right'}}>{value}</span>
  </div>;
}

function ItemMasters(){
  // One-shot filter hint from a Dashboard "View all"/StatCard link (see
  // pendingItemsFilter above) — read once on mount, then cleared immediately
  // so navigating here again normally (nav menu, etc.) doesn't re-apply it.
  const[quickFilter,setQuickFilter]=useState(()=>{const f=pendingItemsFilter;pendingItemsFilter=null;return f;});
  const[items,setItems]=useState(state.items);
  // search/catF/statusF/discInStockOnly/view below seed from, and write
  // back into, itemMastersUIState (see its declaration above) rather than
  // a plain literal default — so a liveTick remount triggered by ANY save
  // (including this screen's own) restores exactly where the user was
  // instead of resetting to Item List/All categories (request #131), AND
  // (request #130) a real browser refresh restores the same, since
  // itemMastersUIState itself is sessionStorage-backed.
  const[search,setSearchRaw]=useState(()=>itemMastersUIState.search);
  const setSearch=v=>{itemMastersUIState.search=v;persistItemMastersUIState();setSearchRaw(v);};
  const[catF,setCatFRaw]=useState(()=>itemMastersUIState.catF);
  const setCatF=v=>{itemMastersUIState.catF=v;persistItemMastersUIState();setCatFRaw(v);};
  const[statusF,setStatusFRaw]=useState(()=>itemMastersUIState.statusF);
  const setStatusF=v=>{itemMastersUIState.statusF=v;persistItemMastersUIState();setStatusFRaw(v);};
  const[discInStockOnly,setDiscInStockOnlyRaw]=useState(()=>itemMastersUIState.discInStockOnly); // Discontinued view: only items with any fresh/damaged/repaired stock left to sell off
  const setDiscInStockOnly=v=>{itemMastersUIState.discInStockOnly=v;persistItemMastersUIState();setDiscInStockOnlyRaw(v);};
  const[page,setPage]=useState(0);
  const[modal,setModal]=useState(null);
  const[form,setForm]=useState({});
  const[view,setViewRaw]=useState(()=>itemMastersUIState.view);
  const setView=v=>{itemMastersUIState.view=v;persistItemMastersUIState();setViewRaw(v);};
  // Seeded from pendingDetailItemId (see its declaration above) rather than
  // a plain null default, and always looked up fresh from state.items (not
  // carried as a stale object snapshot) — so a liveTick remount triggered
  // by an action taken INSIDE this very modal (move to damaged/repair/
  // correct) restores it open with the just-updated numbers instead of
  // silently closing it with no visible confirmation (request #132).
  const[detailItem,setDetailItemRaw]=useState(()=>pendingDetailItemId?(state.items.find(i=>i.id===pendingDetailItemId)||null):null);
  const setDetailItem=v=>{pendingDetailItemId=v?v.id:null;setDetailItemRaw(v?(state.items.find(i=>i.id===v.id)||v):null);};
  const[mergeSrc,setMergeSrc]=useState(null);
  const[moveSrc,setMoveSrc]=useState(null);
  const[reconcileSrc,setReconcileSrc]=useState(null); // null=closed, true=blank picker, or an item object
  const[shareItem,setShareItem]=useState(null);
  const[shareCatalogue,setShareCatalogue]=useState(false);
  const[sellItem,setSellItem]=useState(null);
  const[editSaleId,setEditSaleId]=useState(null);
  const[editSaleVal,setEditSaleVal]=useState('');
  const{toast,TC}=useToast();
  const mobile=useIsMobile();
  const role=useRole();
  const PAGE=50;
  const cats=useMemo(()=>[...new Set(state.items.map(i=>i.cat))].sort(),[]);
  const catOptions=useMemo(()=>[...new Set([...cats,'Other'])].sort(),[cats]);
  const expectedMap=useMemo(()=>getExpectedStockMap(),[state.purchases.length]);
  const reservedMap=useMemo(()=>getReservedStockMap(),[state.orders.length]);
  const reorderIds=useMemo(()=>new Set(getReorderItems().map(it=>it.id)),[state.items.length,state.purchases.length,state.orders.length]);
  // Purch ₹ column: FIFO avg cost of the item's current balance (see
  // getFifoStockMap in store.js) instead of the flat item.purch field, which
  // only ever changes when someone hand-edits it — it drifts stale the
  // moment an in-app purchase lands at a different rate.
  const fifoMap=useMemo(()=>getFifoStockMap(),[state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  const purchOf=it=>{ const f=fifoMap[it.id]; return f&&f.qty>0?Math.round(f.avgRate*100)/100:(it.purch||0); };
  // Sale ₹ column: item.sale when someone has actually set it, else the mode
  // of the item's recent in-app sale rates ("what we're actually charging
  // lately") — auto-suggested until manually overridden inline in this table.
  const saleOf=it=>(it.sale>0?it.sale:(getRecentModeSaleRate(it.id)??0));
  // Avg margin % / ₹ per pc — real, FIFO-costed margin from actual in-app
  // sales when the item has any (getFifoSaleMarginMap in store.js); falls
  // back to the theoretical current-sale-rate-vs-current-cost estimate for
  // an item that hasn't been sold in-app yet, same spirit as the sale-rate
  // auto-suggest above. `isReal` flags which one a render is looking at.
  const fifoMarginMap=useMemo(()=>getFifoSaleMarginMap(),[state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  const marginOf=it=>{
    const m=fifoMarginMap[it.id];
    if(m&&m.soldQty>0)return{pct:m.marginPct,perPc:m.marginPerPc,isReal:true};
    const saleDisp=saleOf(it),purchDisp=purchOf(it);
    return{pct:saleDisp>0?Math.round((saleDisp-purchDisp)/saleDisp*1000)/10:0,perPc:Math.round((saleDisp-purchDisp)*100)/100,isReal:false};
  };
  const commitSale=(it,raw)=>{
    const v=Math.max(0,Number(raw)||0);
    state.items=state.items.map(x=>x.id===it.id?{...x,sale:v}:x);
    save.items();
    setItems([...state.items]);
    setEditSaleId(null);
  };
  const filtered=items.filter(it=>
    (statusF==='active'?it.active!==false:it.active===false)&&
    (statusF!=='discontinued'||!discInStockOnly||(it.stock||0)+(it.damaged||0)+(it.repaired||0)>0)&&
    (!catF||it.cat===catF)&&
    (!search||(it.customer||it.internal||'').toLowerCase().includes(search.toLowerCase()))&&
    // Dashboard "View all" hand-off (see quickFilter above) — 'oos' mirrors
    // Dashboard's own Out of Stock definition exactly (zero stock AND no
    // incoming PO already covering it), 'reorder' mirrors getReorderItems()
    // itself (available-after-reservations vs reorder level, also excluding
    // items already on an open PO) so the two never drift apart.
    (quickFilter!=='oos'||((it.stock||0)<=0&&!(expectedMap[it.id]>0)))&&
    (quickFilter!=='reorder'||reorderIds.has(it.id))
  ).sort((a,b)=>(a.cat||'').localeCompare(b.cat||'')||(a.sortOrder??Infinity)-(b.sortOrder??Infinity)||(a.internal||'').localeCompare(b.internal||''));
  const pageData=filtered.slice(page*PAGE,(page+1)*PAGE);
  const totalPages=Math.ceil(filtered.length/PAGE);
  const openEdit=it=>{ setForm({photos:[],specs:[],dimensions:'',...it}); setModal('edit'); };
  const doSave=()=>{
    if(!form.internal?.trim())return toast('Name required','error');
    if(modal==='add')state.items=[...state.items,{...form,stock:Number(form.stock)||0,damaged:Number(form.damaged)||0,repaired:Number(form.repaired)||0,active:true,id:form.id||uid('ITM')}];
    else state.items=state.items.map(x=>x.id===form.id?{...form,stock:Number(form.stock)||0,damaged:Number(form.damaged)||0,repaired:Number(form.repaired)||0}:x);
    save.items();
    setItems([...state.items]); toast(modal==='add'?'Item added':'Updated'); setModal(null);
  };
  // ── Catalogue: specs (generic label/value rows) + photos (Feature #2) ──
  const addSpecRow=()=>setForm(f=>({...f,specs:[...(f.specs||[]),{label:'',value:''}]}));
  const updateSpecRow=(i,key,v)=>setForm(f=>({...f,specs:(f.specs||[]).map((r,idx)=>idx===i?{...r,[key]:v}:r)}));
  const removeSpecRow=i=>setForm(f=>({...f,specs:(f.specs||[]).filter((_,idx)=>idx!==i)}));
  const [uploadingPhoto,setUploadingPhoto]=useState(false);
  const handlePhotoUpload=async(e)=>{
    const file=e.target.files?.[0];
    e.target.value='';
    if(!file)return;
    setUploadingPhoto(true);
    try{
      const url=await DB.uploadPhoto(file,form.id);
      setForm(f=>({...f,photos:[...(f.photos||[]),url]}));
      toast('Photo uploaded ✓');
    }catch(err){
      toast(err?.message||'Photo upload failed — is the item-photos Storage bucket set up?','error');
    }finally{
      setUploadingPhoto(false);
    }
  };
  const removePhoto=(url)=>{
    setForm(f=>({...f,photos:(f.photos||[]).filter(u=>u!==url)}));
    DB.deletePhoto(url); // best-effort — don't block the UI on storage cleanup
  };
  const csvCell=v=>{
    const s=String(v??'');
    return /[",\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
  };
  const downloadReport=()=>{
    const header=['Internal Name','Customer Name','Category','Peti Size','Sale Rate','Purchase Rate','Margin %','Margin ₹/pc','Stock (pcs)','Damaged (pcs)','Repaired (pcs)','Expected Incoming (pcs)','Stock Value (₹)','Status'];
    const rows=filtered.map(it=>{
      const sale=saleOf(it), purch=purchOf(it);
      const{pct:margin,perPc:marginPerPc}=marginOf(it);
      const stock=it.stock||0;
      const value=fifoMap[it.id]&&fifoMap[it.id].qty>0?fifoMap[it.id].value:stock*purch;
      return [it.internal||it.name||'',it.customer||'',it.cat||'Other',it.peti||0,sale,purch,margin,marginPerPc,stock,it.damaged||0,it.repaired||0,expectedMap[it.id]||0,value,it.active!==false?'Active':'Discontinued'];
    });
    const csv=[header,...rows].map(r=>r.map(csvCell).join(',')).join('\n');
    const blob=new Blob([csv],{type:'text/csv'});
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a');
    a.href=url; a.download='inventory-report-'+today()+'.csv';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast(rows.length+' items exported ✓');
  };
  const downloadReportPDF=()=>{
    const rows=filtered.map(it=>{
      const sale=saleOf(it), purch=purchOf(it);
      const{pct:margin,perPc:marginPerPc}=marginOf(it);
      const stock=it.stock||0;
      const value=fifoMap[it.id]&&fifoMap[it.id].qty>0?fifoMap[it.id].value:stock*purch;
      return {name:it.internal||it.name||'',cat:it.cat||'Other',peti:it.peti||0,sale,purch,margin,marginPerPc,stock,damaged:it.damaged||0,repaired:it.repaired||0,expected:expectedMap[it.id]||0,value,status:it.active!==false?'Active':'Discontinued'};
    });
    const totalValue=rows.reduce((s,r)=>s+r.value,0);
    const rs=n=>'Rs '+Number(n||0).toLocaleString('en-IN');
    const filterBits=[statusF==='active'?'Active items':'Discontinued items',catF||null,search?'Search: "'+search+'"':null].filter(Boolean).join(' - ');
    const doc=new jsPDF({orientation:'landscape',unit:'pt',format:'a4'});
    doc.setFontSize(16); doc.setFont(undefined,'bold');
    doc.text('Upkaran ERP - Inventory Report',40,40);
    doc.setFontSize(10); doc.setFont(undefined,'normal');
    doc.text('Generated '+fmtD(today())+'   '+filterBits+'   '+rows.length+' items',40,58);
    autoTable(doc,{
      startY:72,
      head:[['Item','Category','Peti','Sale Rate','Purch Rate','Margin %','Margin ₹/pc','Stock','Damaged','Repaired','Expected','Value','Status']],
      body:rows.map(r=>[r.name,r.cat,r.peti,rs(r.sale),rs(r.purch),r.margin+'%',rs(r.marginPerPc),r.stock,r.damaged||'-',r.repaired||'-',r.expected||'-',rs(r.value),r.status]),
      foot:[['','','','','','','','','','','Total',rs(totalValue),'']],
      styles:{fontSize:8,cellPadding:4},
      headStyles:{fillColor:[37,99,235],textColor:255,fontStyle:'bold'},
      footStyles:{fillColor:[243,244,246],textColor:20,fontStyle:'bold'},
      columnStyles:{2:{halign:'right'},3:{halign:'right'},4:{halign:'right'},5:{halign:'right'},6:{halign:'right'},7:{halign:'right'},8:{halign:'right'},9:{halign:'right'},10:{halign:'right'},11:{halign:'right'}},
      margin:{left:40,right:40},
    });
    doc.save('inventory-report-'+today()+'.pdf');
    toast(rows.length+' items exported ✓');
  };
  return <div>
    <TC/>
    {detailItem&&<ItemDetail item={detailItem} onClose={()=>setDetailItem(null)}/>}
    {mergeSrc&&<MergeItemModal source={mergeSrc} onClose={()=>setMergeSrc(null)} onMerged={()=>{setItems([...state.items]);setMergeSrc(null);}}/>}
    {moveSrc&&<MoveStockModal source={moveSrc} onClose={()=>setMoveSrc(null)} onMoved={()=>{setItems([...state.items]);setMoveSrc(null);}}/>}
    {reconcileSrc&&<StockReconciliationModal item={reconcileSrc===true?null:reconcileSrc} onClose={()=>setReconcileSrc(null)} onDone={()=>{setItems([...state.items]);setReconcileSrc(null);}}/>}
    {shareItem&&<ShareItemModal item={shareItem} onClose={()=>setShareItem(null)}/>}
    {shareCatalogue&&<CatalogueShareModal onClose={()=>setShareCatalogue(false)}/>}
    {sellItem&&<QuickSellModal item={sellItem} onClose={()=>setSellItem(null)} onSold={()=>setItems([...state.items])}/>}
    <SectionHead title="Inventory" sub={`${items.filter(it=>it.active!==false).length} active items`} action={view==='list'?<div style={{display:'flex',gap:8,flexWrap:'wrap'}}><Btn onClick={()=>setReconcileSrc(true)} variant="secondary" icon="🔢">Reconcile Stock</Btn><Btn onClick={()=>setShareCatalogue(true)} variant="secondary" icon="📲">Share Catalogue</Btn><Btn onClick={downloadReport} variant="secondary" icon="⬇">CSV</Btn><Btn onClick={downloadReportPDF} variant="secondary" icon="⬇">PDF</Btn><Btn onClick={()=>{setForm({cat:'Other',peti:1,sale:0,purch:0,active:true,id:uid('ITM'),photos:[],specs:[],dimensions:''});setModal('add');}}>+ Add Item</Btn></div>:null}/>
    <div style={{display:'flex',gap:8,marginBottom:16,flexWrap:'wrap'}}>
      <Chip v="Item List" active={view==='list'} onClick={()=>setView('list')}/>
      <Chip v="Category Analytics" active={view==='analytics'} onClick={()=>setView('analytics')}/>
      <Chip v="Item Log" active={view==='log'} onClick={()=>setView('log')}/>
      <Chip v="Naming Conventions" active={view==='naming'} onClick={()=>setView('naming')}/>
      <Chip v="Sub-Categories" active={view==='subheads'} onClick={()=>setView('subheads')}/>
      <Chip v="Damaged Inventory" active={view==='damaged'} onClick={()=>setView('damaged')}/>
      <Chip v="Repaired Inventory" active={view==='repaired'} onClick={()=>setView('repaired')}/>
      <Chip v="Stock Adjustments" active={view==='adjustments'} onClick={()=>setView('adjustments')}/>
      <Chip v="Stock Reconciliations" active={view==='reconciliations'} onClick={()=>setView('reconciliations')}/>
    </div>
    {view==='analytics'?<CategoryAnalytics/>:view==='log'?<ItemLog/>:view==='naming'?<ItemNamingEditor/>:view==='subheads'?<SubHeadManager/>:view==='damaged'?<DamagedInventory/>:view==='repaired'?<RepairedInventory/>:view==='adjustments'?<StockAdjustmentLog/>:view==='reconciliations'?<StockReconciliationLog/>:<>
    {modal&&<Modal title={modal==='add'?'Add Item':'Edit Item'} onClose={()=>setModal(null)}>
      <Grid2>
        <div style={{gridColumn:'1/-1'}}><Inp label="Internal Name (Sales Sheet)" value={form.internal||''} onChange={v=>setForm(f=>({...f,internal:v,name:v}))} required hint="How it appears in your Excel/bills"/></div>
        <Inp label="Customer Name" value={form.customer||''} onChange={v=>setForm(f=>({...f,customer:v}))} hint="What you tell the buyer"/>
        <Inp label="Supplier Name" value={form.supplier||''} onChange={v=>setForm(f=>({...f,supplier:v}))} hint="Vendor catalog name"/>
        <Inp label="Dispatch Name" value={form.dispatchName||''} onChange={v=>setForm(f=>({...f,dispatchName:v}))} hint="What the warehouse/dispatch team calls it"/>
        <div>
          <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Category</label>
          <select value={catOptions.includes(form.cat)?form.cat:'__new__'}
            onChange={e=>setForm(f=>({...f,cat:e.target.value==='__new__'?'':e.target.value}))}
            style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',background:C.surf,boxSizing:'border-box'}}>
            {catOptions.map(c=><option key={c} value={c}>{c}</option>)}
            <option value="__new__">+ New category…</option>
          </select>
          {!catOptions.includes(form.cat)&&<input value={form.cat||''} onChange={e=>setForm(f=>({...f,cat:e.target.value}))}
            placeholder="New category name" autoFocus
            style={{width:'100%',marginTop:6,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>}
        </div>
        <Inp label="Peti Size (pcs)" value={form.peti||1} onChange={v=>setForm(f=>({...f,peti:Number(v)}))} type="number"/>
        <Inp label="Sale Rate ₹/pc" value={form.sale||0} onChange={v=>setForm(f=>({...f,sale:Number(v)}))} type="number"/>
        <Inp label="Purchase Rate ₹/pc" value={form.purch||0} onChange={v=>setForm(f=>({...f,purch:Number(v)}))} type="number"/>
        {modal==='add'
          ? <Inp label="Stock on Hand (pcs)" value={form.stock||0} onChange={v=>setForm(f=>({...f,stock:Number(v)}))} type="number" hint="Current qty available"/>
          // Editing an EXISTING item: stock must only move through a dated,
          // ledger-visible event (sale/purchase/transfer/reconciliation) —
          // typing a new number straight into this form silently overwrites
          // item.stock with no row to explain the change, which is exactly
          // what produced the "implied opening stock"/negative-balance bugs
          // this whole reconciliation effort just fixed. Locked read-only
          // post-creation; "Reconcile Stock" is the one legitimate, logged
          // path for correcting it.
          : <StockFieldLocked label="Stock on Hand (pcs)" value={form.stock||0} hint="Use “Reconcile Stock” (Inventory toolbar) to correct this — keeps the ledger honest"/>}
        {modal==='add'
          ? <Inp label="Damaged Stock (pcs)" value={form.damaged||0} onChange={v=>setForm(f=>({...f,damaged:Number(v)}))} type="number" hint="Unsellable / spoiled qty"/>
          : <StockFieldLocked label="Damaged Stock (pcs)" value={form.damaged||0} hint="Use the Damaged Inventory tab (Repair / Correct / Sell) to change this"/>}
        {modal==='add'
          ? <Inp label="Repaired Stock (pcs)" value={form.repaired||0} onChange={v=>setForm(f=>({...f,repaired:Number(v)}))} type="number" hint="Fixed from damaged, tracked separately"/>
          : <StockFieldLocked label="Repaired Stock (pcs)" value={form.repaired||0} hint="Use the Repaired Inventory tab to change this"/>}
        <Inp label="Dimensions" value={form.dimensions||''} onChange={v=>setForm(f=>({...f,dimensions:v}))} placeholder="e.g. 30x30x12 cm"/>
      </Grid2>
      <label style={{display:'flex',alignItems:'center',gap:8,marginTop:16,fontSize:13,color:C.txt,cursor:'pointer',fontWeight:600}}>
        <input type="checkbox" checked={form.active!==false} onChange={e=>setForm(f=>({...f,active:e.target.checked}))}/>
        Active {form.active===false&&<span style={{color:C.muted,fontWeight:400}}>— hidden from sale/purchase search and inventory reorder alerts</span>}
      </label>

      <div style={{marginTop:20,paddingTop:16,borderTop:`1px solid ${C.bdr}`}}>
        <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Catalogue Photos</div>
        <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:8}}>
          {(form.photos||[]).map(url=><div key={url} style={{position:'relative',width:72,height:72}}>
            <img src={url} alt="" style={{width:72,height:72,objectFit:'cover',borderRadius:7,border:`1px solid ${C.bdr}`}}/>
            <button onClick={()=>removePhoto(url)} title="Remove photo"
              style={{position:'absolute',top:-6,right:-6,width:20,height:20,borderRadius:'50%',background:C.red,color:'#fff',
                border:'none',cursor:'pointer',fontSize:12,lineHeight:1,fontFamily:'inherit'}}>×</button>
          </div>)}
          <label style={{width:72,height:72,borderRadius:7,border:`1.5px dashed ${C.bdr}`,display:'flex',alignItems:'center',
            justifyContent:'center',cursor:uploadingPhoto?'wait':'pointer',fontSize:11,color:C.sub,textAlign:'center',flexDirection:'column',gap:2}}>
            {uploadingPhoto?'Uploading…':<>＋<span>Add photo</span></>}
            <input type="file" accept="image/*" onChange={handlePhotoUpload} disabled={uploadingPhoto} style={{display:'none'}}/>
          </label>
        </div>
        <div style={{fontSize:11,color:C.muted}}>Photos sync to the cloud and can be shared over WhatsApp from the item list.</div>
      </div>

      <div style={{marginTop:20,paddingTop:16,borderTop:`1px solid ${C.bdr}`}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:8}}>
          <div style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>Specs (e.g. Burner, Pan Support, Net Weight…)</div>
          <Btn onClick={addSpecRow} variant="ghost" size="sm">+ Add spec</Btn>
        </div>
        {(form.specs||[]).length===0&&<div style={{fontSize:12,color:C.muted,marginBottom:6}}>No specs yet — add label/value rows as needed for this item.</div>}
        {(form.specs||[]).map((row,i)=><div key={i} style={{display:'flex',gap:8,marginBottom:6,alignItems:'center'}}>
          <input value={row.label} onChange={e=>updateSpecRow(i,'label',e.target.value)} placeholder="Label (e.g. Burner)"
            style={{flex:1,padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
          <input value={row.value} onChange={e=>updateSpecRow(i,'value',e.target.value)} placeholder="Value (e.g. Plating Top)"
            style={{flex:1,padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
          <button onClick={()=>removeSpecRow(i)} title="Remove row"
            style={{background:'none',border:'none',color:C.red,cursor:'pointer',fontSize:16,fontFamily:'inherit',padding:'0 4px'}}>×</button>
        </div>)}
      </div>
      <div style={{display:'flex',justifyContent:'flex-end',gap:10,marginTop:20}}>
        <Btn onClick={()=>setModal(null)} variant="secondary">Cancel</Btn>
        <Btn onClick={doSave}>{modal==='add'?'Add Item':'Save Changes'}</Btn>
      </div>
    </Modal>}
    {quickFilter&&<div style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 14px',borderRadius:7,background:C.blueSoft,border:`1px solid ${C.blue}30`,marginBottom:10,fontSize:12}}>
      <span style={{color:C.blue,fontWeight:600}}>{quickFilter==='oos'?'🚫 Showing Out of Stock items only (from Dashboard)':'🔁 Showing items at/below reorder level only (from Dashboard)'}</span>
      <button onClick={()=>setQuickFilter(null)} style={{background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:12,fontWeight:600,textDecoration:'underline',fontFamily:'inherit'}}>Clear</button>
    </div>}
    <div style={{display:'flex',gap:8,marginBottom:10,flexWrap:'wrap',alignItems:'center'}}>
      <Chip v="Active" active={statusF==='active'} onClick={()=>{setStatusF('active');setPage(0);}}/>
      <Chip v="Discontinued" active={statusF==='discontinued'} onClick={()=>{setStatusF('discontinued');setPage(0);}}/>
      {statusF==='discontinued'&&<label style={{display:'flex',alignItems:'center',gap:6,fontSize:12,color:C.sub,cursor:'pointer',marginLeft:4}}>
        <input type="checkbox" checked={discInStockOnly} onChange={e=>{setDiscInStockOnly(e.target.checked);setPage(0);}}/>
        Only items with stock left (fresh, damaged or repaired)
      </label>}
    </div>
    <div style={{display:'flex',gap:8,marginBottom:14,flexWrap:'wrap'}}>
      <Chip v="All" active={!catF} onClick={()=>{setCatF('');setPage(0);}}/>
      {cats.map(c=><Chip key={c} v={c} active={catF===c} onClick={()=>{setCatF(catF===c?'':c);setPage(0);}}/>)}
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'8px 12px',marginBottom:12}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search items…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      {mobile?<MobileInventoryList items={pageData} catF={catF} saleOf={saleOf} purchOf={purchOf} marginOf={marginOf} expectedMap={expectedMap} reservedMap={reservedMap}
        onOpenLedger={setDetailItem} onMove={setMoveSrc} onMerge={setMergeSrc} onEdit={openEdit} onShare={setShareItem} onSell={setSellItem} role={role}/>:
      <CardTable mobile={mobile} rows={pageData} keyFn={(it,i)=>it.id||i} emptyLabel="No items match"
        groupHeader={(it,prev)=>{
          const prevCat=prev?prev.cat:(page>0?'__prevpage__':null);
          const showCatHeader=!catF&&(it.cat||'Other')!==(prevCat||'Other');
          const prevSubHead=prev?prev.subHead:(page>0?'__prevpage__':null);
          // Normalized (trim+case-insensitive) comparison — a stray casing/
          // whitespace difference between adjacent same-group items must not
          // print a duplicate mini-header mid-group (see setItemSubHead above).
          const showSubHead=it.subHead&&normSubHeadDisplay(it.subHead)!==normSubHeadDisplay(prevSubHead);
          if(!showCatHeader&&!showSubHead)return null;
          return <>
            {showCatHeader&&<div style={{padding:'10px 12px',background:C.blueSoft,fontSize:13,fontWeight:800,color:C.blue,
              borderTop:prev?`2px solid ${C.blue}`:'none',borderRadius:mobile?7:0,marginTop:mobile&&prev?10:0}}>{it.cat||'Other'}</div>}
            {showSubHead&&<div style={{padding:'6px 12px',background:C.amberSoft,fontSize:11,fontWeight:800,color:C.amberBright,borderLeft:`3px solid ${C.amber}`,
              textTransform:'uppercase',letterSpacing:.5,borderRadius:mobile?7:0,marginTop:mobile?6:0}}>{it.subHead}</div>}
          </>;
        }}
        columns={[
          {key:'internal',label:'Item Name',render:it=><span onClick={()=>setDetailItem(it)}
            style={{fontWeight:600,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}}>{it.dispatchName||it.internal||it.name}</span>},
          {key:'cat',label:'Category',render:it=><Badge v={it.cat||'Other'} color="blue"/>},
          {key:'peti',label:'Peti',align:'right',render:it=><span style={{color:C.sub}}>{it.peti}</span>},
          {key:'sale',label:'Sale ₹',align:'right',render:it=>{
            const saleDisp=saleOf(it);
            return editSaleId===it.id?
              <input autoFocus type="number" value={editSaleVal}
                onChange={e=>setEditSaleVal(e.target.value)}
                onBlur={()=>commitSale(it,editSaleVal)}
                onKeyDown={e=>{if(e.key==='Enter')commitSale(it,editSaleVal); if(e.key==='Escape')setEditSaleId(null);}}
                style={{width:80,padding:'3px 6px',borderRadius:5,border:`1.5px solid ${C.blue}`,fontSize:13,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>
              :<span onClick={()=>{setEditSaleId(it.id);setEditSaleVal(String(saleDisp||''));}}
                title={it.sale>0?'Click to edit':'Auto-suggested from recent sales · click to set manually'}
                style={{fontWeight:600,color:C.blue,cursor:'pointer',fontStyle:it.sale>0?'normal':'italic',borderBottom:'1px dotted currentColor'}}>{fmt(saleDisp)}</span>;
          }},
          {key:'purch',label:'Purch ₹',align:'right',render:it=><span style={{color:C.sub}} title="FIFO avg cost of current balance">{fmt(purchOf(it))}</span>},
          {key:'margin',label:'Margin %',align:'right',render:it=>{
            const{pct,isReal}=marginOf(it);
            return <span title={isReal?'FIFO-costed margin from actual sales':'Estimated — no in-app sales yet'}>
              <Badge v={pct+'%'} color={pct>25?'green':pct>15?'amber':'red'}/>
              {!isReal&&<span style={{fontSize:10,color:C.muted,marginLeft:4,fontStyle:'italic'}}>est.</span>}
            </span>;
          }},
          {key:'marginPerPc',label:'Margin ₹/pc',align:'right',render:it=>{
            const{perPc,isReal}=marginOf(it);
            return <span style={{color:perPc>=0?C.sub:C.red,fontWeight:600}} title={isReal?'FIFO-costed margin from actual sales':'Estimated — no in-app sales yet'}>{fmt(perPc)}</span>;
          }},
          {key:'stock',label:'Stock',align:'right',render:it=>{
            const stock=it.stock||0;
            return <Badge v={formatStockQty(stock,it)} color={stock<=0?'red':'gray'}/>;
          }},
          {key:'damaged',label:'Damaged',align:'right',render:it=>(it.damaged||0)>0?<Badge v={it.damaged+' pc'+(it.damaged===1?'':'s')} color="amber"/>:<span style={{color:C.muted}}>—</span>},
          {key:'repaired',label:'Repaired',align:'right',render:it=>(it.repaired||0)>0?<Badge v={it.repaired+' pc'+(it.repaired===1?'':'s')} color="green"/>:<span style={{color:C.muted}}>—</span>},
          {key:'expected',label:'Expected',align:'right',render:it=>{
            const expected=expectedMap[it.id]||0;
            return <span style={{color:expected>0?C.amber:C.muted,fontWeight:expected>0?700:400}}>{expected>0?'+'+expected:'—'}</span>;
          }},
          {key:'toGoOut',label:'To Go Out',align:'right',render:it=>{
            const reserved=reservedMap[it.id]||0;
            return <span style={{color:reserved>0?C.blue:C.muted,fontWeight:reserved>0?700:400}} title="Qty already committed to pending Sales Orders">{reserved>0?'−'+reserved:'—'}</span>;
          }},
          {key:'actions',label:'',cardLabel:'Actions',render:it=>
            <div style={{display:'flex',justifyContent:'flex-end'}}>
              <RowActionsMenu items={[
                {label:'Sell off stock',icon:'💸',onClick:()=>setSellItem(it),
                  show:(it.active===false||(it.damaged||0)>0||(it.repaired||0)>0)&&((it.stock||0)+(it.damaged||0)+(it.repaired||0))>0},
                {label:'Share',icon:'📤',onClick:()=>setShareItem(it)},
                {label:'Move stock',icon:'🔀',onClick:()=>setMoveSrc(it)},
                {label:'Reconcile stock',icon:'🔢',onClick:()=>setReconcileSrc(it)},
                {label:'Merge',icon:'🔗',onClick:()=>setMergeSrc(it)},
                {label:'Edit',icon:'✏️',onClick:()=>openEdit(it)},
              ]}/>
            </div>},
        ].filter(c=>role==='owner'||!['purch','margin','marginPerPc'].includes(c.key))}/>}
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:14}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages} · {filtered.length} items</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
    </>}
  </div>;
}

function MergePartyModal({source,onClose,onMerged}){
  const[pq,setPq]=useState('');
  const[targetId,setTargetId]=useState('');
  const mobile=useIsMobile();
  const{toast,TC}=useToast();
  const candidates=useMemo(()=>state.parties.filter(p=>p.type===source.type&&p.id!==source.id&&(!pq||p.name.toLowerCase().includes(pq.toLowerCase()))).slice(0,8),[pq,source.id,source.type]);
  const target=state.parties.find(p=>p.id===targetId);
  const doMerge=()=>{
    if(!targetId)return toast('Pick a party to merge into','error');
    mergeParties(source.id,targetId);
    toast('Merged "'+source.name+'" into "'+target.name+'" ✓');
    onMerged?.();
  };
  return <Modal title={'Merge "'+source.name+'" into…'} onClose={onClose} width={440}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>All sales, payments and follow-ups move to the target party, opening balances add up, and "{source.name}" is then removed. This can't be undone.</div>
    {!target
      ?<>
        <input value={pq} onChange={e=>setPq(e.target.value)} placeholder="Search party to merge into…" autoFocus
          style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginBottom:8,boxSizing:'border-box'}}/>
        {pq.length>0&&candidates.map(p=><div key={p.id} onClick={()=>setTargetId(p.id)} style={{padding:'8px 12px',borderRadius:7,cursor:'pointer',border:`1px solid ${C.bdr}`,marginBottom:6}}
          {...(mobile?{}:{onMouseEnter:e=>e.currentTarget.style.background='#F6F8FA',onMouseLeave:e=>e.currentTarget.style.background='transparent'})}>
          <div style={{fontWeight:600,color:C.txt,fontSize:13}}>{p.name}</div>
          <div style={{fontSize:11,color:C.sub}}>{p.city||'—'}</div>
        </div>)}
      </>
      :<div style={{padding:'10px 14px',borderRadius:8,border:`1.5px solid ${C.blue}`,background:C.blueSoft,marginBottom:14}}>
        <div style={{fontSize:11,color:C.sub}}>Merging into</div>
        <div style={{fontWeight:700,color:C.txt,fontSize:14}}>{target.name}</div>
        <button onClick={()=>setTargetId('')} style={{marginTop:4,background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
      </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:10}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doMerge} disabled={!targetId} variant="danger">Merge</Btn>
    </div>
  </Modal>;
}

function MergeItemModal({source,onClose,onMerged}){
  const[pq,setPq]=useState('');
  const[targetId,setTargetId]=useState('');
  const mobile=useIsMobile();
  const{toast,TC}=useToast();
  // No active!==false filter here on purpose — unlike MoveStockModal, merge
  // is exactly the tool for folding a discontinued/0-stock duplicate (very
  // often how a name/case duplicate ends up with 0 stock in the first
  // place) into its live counterpart, so a discontinued item must stay
  // pickable on EITHER side of the merge, not just as the source.
  const candidates=useMemo(()=>state.items.filter(it=>it.id!==source.id&&(!pq||(it.internal||it.name||'').toLowerCase().includes(pq.toLowerCase()))).slice(0,8),[pq,source.id]);
  const target=state.items.find(it=>it.id===targetId);
  const doMerge=()=>{
    if(!targetId)return toast('Pick an item to merge into','error');
    mergeItems(source.id,targetId);
    toast('Merged "'+(source.internal||source.name)+'" into "'+(target.internal||target.name)+'" ✓');
    onMerged?.();
  };
  return <Modal title={'Merge "'+(source.internal||source.name)+'" into…'} onClose={onClose} width={440}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Stock, damaged and repaired quantities add to the target item, every sale/purchase line moves with them, and "{source.internal||source.name}" is then removed. This can't be undone.</div>
    {!target
      ?<>
        <input value={pq} onChange={e=>setPq(e.target.value)} placeholder="Search item to merge into…" autoFocus
          style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginBottom:8,boxSizing:'border-box'}}/>
        {pq.length>0&&candidates.map(it=><div key={it.id} onClick={()=>setTargetId(it.id)} style={{padding:'8px 12px',borderRadius:7,cursor:'pointer',border:`1px solid ${C.bdr}`,marginBottom:6}}
          {...(mobile?{}:{onMouseEnter:e=>e.currentTarget.style.background='#F6F8FA',onMouseLeave:e=>e.currentTarget.style.background='transparent'})}>
          <div style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.internal||it.name}{it.active===false&&<span style={{marginLeft:6,fontSize:10,fontWeight:400,color:C.muted}}>(discontinued)</span>}</div>
          <div style={{fontSize:11,color:C.sub}}>{it.cat||'—'} · {it.stock||0} pcs in stock</div>
        </div>)}
      </>
      :<div style={{padding:'10px 14px',borderRadius:8,border:`1.5px solid ${C.blue}`,background:C.blueSoft,marginBottom:14}}>
        <div style={{fontSize:11,color:C.sub}}>Merging into</div>
        <div style={{fontWeight:700,color:C.txt,fontSize:14}}>{target.internal||target.name}{target.active===false&&<span style={{marginLeft:6,fontSize:10,fontWeight:400,color:C.muted}}>(discontinued)</span>}</div>
        <div style={{fontSize:11,color:C.sub,marginTop:2}}>{target.stock||0} pcs → {(target.stock||0)+(source.stock||0)} pcs after merge</div>
        <button onClick={()=>setTargetId('')} style={{marginTop:4,background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
      </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:10}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doMerge} disabled={!targetId} variant="danger">Merge</Btn>
    </div>
  </Modal>;
}

// Inline party search box shared by both share modals below — same
// candidate-list pattern as MergePartyModal/MergeItemModal above (no
// dedicated PartyPicker component exists elsewhere in the app, so this
// mirrors that established inline-search shape rather than inventing a new
// one just for these two modals).
function PartyPickBox({value,onPick}){
  const[pq,setPq]=useState('');
  const mobile=useIsMobile();
  const candidates=useMemo(()=>state.parties.filter(p=>!pq||p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,8),[pq]);
  if(value)return <div style={{padding:'10px 14px',borderRadius:8,border:`1.5px solid ${C.blue}`,background:C.blueSoft,marginBottom:14}}>
    <div style={{fontSize:11,color:C.sub}}>Sharing with</div>
    <div style={{fontWeight:700,color:C.txt,fontSize:14}}>{value.name}</div>
    <div style={{fontSize:11,color:C.sub,marginTop:2}}>{value.phone?'+91 '+value.phone:'No phone on file'}</div>
    <button onClick={()=>onPick(null)} style={{marginTop:4,background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
  </div>;
  return <>
    <input value={pq} onChange={e=>setPq(e.target.value)} placeholder="Search party to share with…" autoFocus
      style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginBottom:8,boxSizing:'border-box'}}/>
    {pq.length>0&&candidates.map(p=><div key={p.id} onClick={()=>onPick(p)} style={{padding:'8px 12px',borderRadius:7,cursor:'pointer',border:`1px solid ${C.bdr}`,marginBottom:6}}
      {...(mobile?{}:{onMouseEnter:e=>e.currentTarget.style.background='#F6F8FA',onMouseLeave:e=>e.currentTarget.style.background='transparent'})}>
      <div style={{fontWeight:600,color:C.txt,fontSize:13}}>{p.name}</div>
      <div style={{fontSize:11,color:C.sub}}>{p.phone?'+91 '+p.phone:'No phone on file'}</div>
    </div>)}
  </>;
}

// Saved WhatsApp GROUP invite links (state.waGroups: {id,name,link}) picker,
// parallel to PartyPickBox above. wa.me's ?text= prefill only works for an
// individual contact — a group chat has no equivalent deep link — so the
// workaround is: save each group's chat.whatsapp.com invite link once here,
// then on every share just copy the message text to the clipboard and open
// the saved link, with a toast reminding the user to paste it in. `toast` is
// passed down from the parent modal rather than calling useToast() again
// here, so there's only ever one toast container per modal.
function WaGroupPickBox({value,onPick,toast}){
  const[adding,setAdding]=useState(false);
  const[name,setName]=useState('');
  const[link,setLink]=useState('');
  const groups=state.waGroups||[];
  const addGroup=()=>{
    if(!name.trim())return toast('Enter a group name','error');
    if(!/^https:\/\/chat\.whatsapp\.com\//.test(link.trim()))return toast('Paste a valid chat.whatsapp.com invite link','error');
    const g={id:'wag_'+Date.now(),name:name.trim(),link:link.trim()};
    state.waGroups=[...groups,g];
    save.waGroups();
    setName('');setLink('');setAdding(false);
    onPick(g);
  };
  const removeGroup=(e,id)=>{
    e.stopPropagation();
    state.waGroups=groups.filter(x=>x.id!==id);
    save.waGroups();
  };
  if(value)return <div style={{padding:'10px 14px',borderRadius:8,border:`1.5px solid ${C.green}`,background:C.greenSoft,marginBottom:14}}>
    <div style={{fontSize:11,color:C.sub}}>Sharing to group</div>
    <div style={{fontWeight:700,color:C.txt,fontSize:14}}>{value.name}</div>
    <button onClick={()=>onPick(null)} style={{marginTop:4,background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
  </div>;
  return <div style={{marginBottom:14}}>
    {groups.length>0&&!adding&&<div style={{marginBottom:8}}>
      {groups.map(g=><div key={g.id} onClick={()=>onPick(g)} style={{padding:'8px 12px',borderRadius:7,cursor:'pointer',border:`1px solid ${C.bdr}`,marginBottom:6,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
        <span style={{fontWeight:600,color:C.txt,fontSize:13}}>👥 {g.name}</span>
        <button onClick={e=>removeGroup(e,g.id)} style={{background:'none',border:'none',color:C.red,cursor:'pointer',fontSize:11,fontFamily:'inherit'}}>Remove</button>
      </div>)}
    </div>}
    {!adding?<button onClick={()=>setAdding(true)} style={{background:'none',border:`1px dashed ${C.bdr}`,borderRadius:7,padding:'8px 12px',width:'100%',cursor:'pointer',color:C.blue,fontSize:12,fontFamily:'inherit'}}>+ Save a new group link</button>:
      <div style={{border:`1px solid ${C.bdr}`,borderRadius:7,padding:10}}>
        <input value={name} onChange={e=>setName(e.target.value)} placeholder="Group name (e.g. Raipur Dealers)" autoFocus
          style={{width:'100%',padding:'7px 10px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',marginBottom:6,boxSizing:'border-box'}}/>
        <input value={link} onChange={e=>setLink(e.target.value)} placeholder="Paste chat.whatsapp.com invite link"
          style={{width:'100%',padding:'7px 10px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,outline:'none',fontFamily:'inherit',marginBottom:8,boxSizing:'border-box'}}/>
        <div style={{display:'flex',gap:8,justifyContent:'flex-end'}}>
          <Btn onClick={()=>setAdding(false)} variant="secondary" size="sm">Cancel</Btn>
          <Btn onClick={addGroup} size="sm">Save</Btn>
        </div>
        <div style={{fontSize:10,color:C.muted,marginTop:6}}>In WhatsApp: open the group → group name → Invite via link → Copy link, then paste it here. One-time setup per group.</div>
      </div>}
  </div>;
}

// Builds the WhatsApp text block for one item: customer-facing name,
// dimensions, and every spec row — same free-form specs the catalogue
// editor in ItemMasters writes to item.specs.
function buildItemShareText(item){
  const lines=[('*'+(item.customer||item.internal||item.name)+'*')];
  if(item.dimensions)lines.push('Dimensions: '+item.dimensions);
  (item.specs||[]).filter(s=>s.label||s.value).forEach(s=>lines.push(s.label+': '+s.value));
  return lines.join('\n');
}

// Single-item WhatsApp share (Feature #3). Text always sends via the wa.me
// link; the photo (if any) has to go over as a *separate* clipboard-paste
// step — wa.me can only carry text, and the Web Share API isn't reliably
// wired to WhatsApp as a target on desktop (see InvoiceModal's copyImage
// above for the identical constraint/workaround). Multiple photos are
// handled by looping copy→paste with an explicit "Next" step rather than
// anything automatic, since only one image can sit on the clipboard at a time.
function ShareItemModal({item,onClose}){
  const{toast,TC}=useToast();
  const[shareMode,setShareMode]=useState('contact');
  const[party,setParty]=useState(null);
  const[group,setGroup]=useState(null);
  const[photoIdx,setPhotoIdx]=useState(0);
  const[copying,setCopying]=useState(false);
  const photos=item.photos||[];
  const text=buildItemShareText(item);
  const sendText=()=>{
    const ph=party?.phone;
    window.open(ph?('https://wa.me/91'+ph+'?text='+encodeURIComponent(text)):('https://wa.me/?text='+encodeURIComponent(text)),'_blank');
  };
  const sendToGroup=async()=>{
    if(!group)return toast('Pick or save a group first','error');
    try{
      await navigator.clipboard.writeText(text);
      toast('Text copied — paste it in the group chat that just opened');
    }catch(e){
      toast('Could not copy text — copy it manually from the box above','error');
    }
    window.open(group.link,'_blank');
  };
  const copyPhoto=async()=>{
    const url=photos[photoIdx];
    if(!url)return;
    setCopying(true);
    try{
      const resp=await fetch(url);
      const raw=await resp.blob();
      const png=await blobToPngBlob(raw);
      await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
      toast(photos.length>1?'Image '+(photoIdx+1)+' of '+photos.length+' copied — paste it, then click Next':'Image copied — paste it in WhatsApp');
    }catch(e){
      toast('Could not copy this image — try again or open it directly','error');
    }finally{
      setCopying(false);
    }
  };
  return <Modal title={'Share "'+(item.customer||item.internal||item.name)+'"'} onClose={onClose} width={460}>
    <TC/>
    <div style={{display:'flex',gap:6,marginBottom:10}}>
      <button onClick={()=>setShareMode('contact')} style={{flex:1,padding:'6px 10px',borderRadius:7,border:`1.5px solid ${shareMode==='contact'?C.blue:C.bdr}`,background:shareMode==='contact'?C.blueSoft:'transparent',color:shareMode==='contact'?C.blue:C.sub,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>👤 Contact</button>
      <button onClick={()=>setShareMode('group')} style={{flex:1,padding:'6px 10px',borderRadius:7,border:`1.5px solid ${shareMode==='group'?C.blue:C.bdr}`,background:shareMode==='group'?C.blueSoft:'transparent',color:shareMode==='group'?C.blue:C.sub,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>👥 Group</button>
    </div>
    {shareMode==='contact'?<PartyPickBox value={party} onPick={setParty}/>:<WaGroupPickBox value={group} onPick={setGroup} toast={toast}/>}
    <div style={{background:'#F6F8FA',borderRadius:9,border:`1px solid ${C.bdr}`,padding:14,marginBottom:14,
      fontFamily:'monospace',fontSize:12,lineHeight:1.9,whiteSpace:'pre-wrap',color:C.txt}}>{text}</div>
    {photos.length>0&&<div style={{marginBottom:14}}>
      <div style={{display:'flex',gap:8,alignItems:'center',marginBottom:8}}>
        <img src={photos[photoIdx]} alt="" style={{width:56,height:56,objectFit:'cover',borderRadius:7,border:`1px solid ${C.bdr}`}}/>
        {photos.length>1&&<span style={{fontSize:12,color:C.sub}}>Photo {photoIdx+1} of {photos.length}</span>}
      </div>
      <div style={{display:'flex',gap:8}}>
        <Btn onClick={copyPhoto} disabled={copying} variant="secondary" size="sm">🖼️ {copying?'Copying…':'Copy this photo'}</Btn>
        {photos.length>1&&<Btn onClick={()=>setPhotoIdx(i=>(i+1)%photos.length)} variant="ghost" size="sm">Next photo →</Btn>}
      </div>
      <div style={{fontSize:11,color:C.muted,marginTop:6}}>WhatsApp can only take one pasted image at a time — copy, paste in the chat, then come back for the next one.</div>
    </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={onClose} variant="secondary">Close</Btn>
      {shareMode==='group'?<Btn onClick={sendToGroup}>📋 Copy text & open group</Btn>:<Btn onClick={sendText}>📲 Send on WhatsApp</Btn>}
    </div>
  </Modal>;
}

// Whole-catalogue WhatsApp share (Feature #3) — a checklist of active items
// (checked by default, "uncheck a few you don't want" per the request),
// combined into ONE text message. Deliberately text-only: looping
// copy-image→paste across a whole catalogue the way ShareItemModal does for
// one item would be impractical UX for a multi-item list, so bulk share is a
// spec-sheet message for v1 — per-item photo sharing stays on ShareItemModal.
function CatalogueShareModal({onClose}){
  const{toast,TC}=useToast();
  const[shareMode,setShareMode]=useState('contact');
  const[party,setParty]=useState(null);
  const[group,setGroup]=useState(null);
  const activeItems=useMemo(()=>state.items.filter(it=>it.active!==false)
    .sort((a,b)=>(a.cat||'').localeCompare(b.cat||'')||(a.internal||'').localeCompare(b.internal||'')),[]);
  const[checked,setChecked]=useState(()=>new Set(activeItems.map(it=>it.id)));
  const toggle=id=>setChecked(s=>{const n=new Set(s); n.has(id)?n.delete(id):n.add(id); return n;});
  const selectedItems=activeItems.filter(it=>checked.has(it.id));
  const text=selectedItems.map(buildItemShareText).join('\n\n');
  const sendText=()=>{
    if(!selectedItems.length)return toast('Select at least one item','error');
    const ph=party?.phone;
    window.open(ph?('https://wa.me/91'+ph+'?text='+encodeURIComponent(text)):('https://wa.me/?text='+encodeURIComponent(text)),'_blank');
  };
  const sendToGroup=async()=>{
    if(!selectedItems.length)return toast('Select at least one item','error');
    if(!group)return toast('Pick or save a group first','error');
    try{
      await navigator.clipboard.writeText(text);
      toast('Text copied — paste it in the group chat that just opened');
    }catch(e){
      toast('Could not copy text — copy it manually from the box above','error');
    }
    window.open(group.link,'_blank');
  };
  return <Modal title="Share Catalogue" onClose={onClose} width={520}>
    <TC/>
    <div style={{display:'flex',gap:6,marginBottom:10}}>
      <button onClick={()=>setShareMode('contact')} style={{flex:1,padding:'6px 10px',borderRadius:7,border:`1.5px solid ${shareMode==='contact'?C.blue:C.bdr}`,background:shareMode==='contact'?C.blueSoft:'transparent',color:shareMode==='contact'?C.blue:C.sub,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>👤 Contact</button>
      <button onClick={()=>setShareMode('group')} style={{flex:1,padding:'6px 10px',borderRadius:7,border:`1.5px solid ${shareMode==='group'?C.blue:C.bdr}`,background:shareMode==='group'?C.blueSoft:'transparent',color:shareMode==='group'?C.blue:C.sub,fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>👥 Group</button>
    </div>
    {shareMode==='contact'?<PartyPickBox value={party} onPick={setParty}/>:<WaGroupPickBox value={group} onPick={setGroup} toast={toast}/>}
    <div style={{fontSize:12,color:C.sub,marginBottom:8}}>{selectedItems.length} of {activeItems.length} items selected — uncheck any you don't want to send. Text only (photos aren't included in a bulk share — share a single item for its photo).</div>
    <div style={{border:`1px solid ${C.bdr}`,borderRadius:8,maxHeight:260,overflowY:'auto',marginBottom:14}}>
      {activeItems.map(it=><label key={it.id} style={{display:'flex',alignItems:'center',gap:8,padding:'7px 12px',borderBottom:`1px solid ${C.bdr}`,fontSize:13,cursor:'pointer'}}>
        <input type="checkbox" checked={checked.has(it.id)} onChange={()=>toggle(it.id)}/>
        <span style={{flex:1}}>{it.customer||it.internal||it.name}</span>
        <span style={{fontSize:11,color:C.muted}}>{it.cat||'Other'}</span>
      </label>)}
    </div>
    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={onClose} variant="secondary">Close</Btn>
      {shareMode==='group'?<Btn onClick={sendToGroup} disabled={!selectedItems.length}>📋 Copy text & open group</Btn>:<Btn onClick={sendText} disabled={!selectedItems.length}>📲 Send on WhatsApp</Btn>}
    </div>
  </Modal>;
}

// Non-destructive counterpart to MergeItemModal: relocates a chosen quantity
// of stock to another item and leaves both items — and all their history —
// otherwise untouched. Used when two entries are genuinely distinct SKUs and
// only a stock count needs to move, not their identities.
function MoveStockModal({source,onClose,onMoved}){
  const[pq,setPq]=useState('');
  const[targetId,setTargetId]=useState('');
  const[qty,setQty]=useState(String(source.stock||0));
  const[reason,setReason]=useState('');
  const mobile=useIsMobile();
  const{toast,TC}=useToast();
  const candidates=useMemo(()=>state.items.filter(it=>it.id!==source.id&&it.active!==false&&(!pq||(it.internal||it.name||'').toLowerCase().includes(pq.toLowerCase()))).slice(0,8),[pq,source.id]);
  const target=state.items.find(it=>it.id===targetId);
  const q=Number(qty)||0;
  const doMove=()=>{
    if(!targetId)return toast('Pick an item to move stock into','error');
    if(q<=0||q>(source.stock||0))return toast('Enter a valid qty (≤ '+(source.stock||0)+')','error');
    if(!reason.trim())return toast('Enter a reason for this adjustment','error');
    moveItemStock(source.id,targetId,q,reason);
    toast('Moved '+q+' pcs from "'+(source.internal||source.name)+'" to "'+(target.internal||target.name)+'" ✓');
    onMoved?.();
  };
  return <Modal title={'Move stock from "'+(source.internal||source.name)+'"…'} onClose={onClose} width={440}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Only the chosen quantity moves — both items stay, and no sale/purchase history is reassigned.</div>
    {!target
      ?<>
        <input value={pq} onChange={e=>setPq(e.target.value)} placeholder="Search item to move stock into…" autoFocus
          style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginBottom:8,boxSizing:'border-box'}}/>
        {pq.length>0&&candidates.map(it=><div key={it.id} onClick={()=>setTargetId(it.id)} style={{padding:'8px 12px',borderRadius:7,cursor:'pointer',border:`1px solid ${C.bdr}`,marginBottom:6}}
          {...(mobile?{}:{onMouseEnter:e=>e.currentTarget.style.background='#F6F8FA',onMouseLeave:e=>e.currentTarget.style.background='transparent'})}>
          <div style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.internal||it.name}</div>
          <div style={{fontSize:11,color:C.sub}}>{it.cat||'—'} · {it.stock||0} pcs in stock</div>
        </div>)}
      </>
      :<div style={{padding:'10px 14px',borderRadius:8,border:`1.5px solid ${C.blue}`,background:C.blueSoft,marginBottom:14}}>
        <div style={{fontSize:11,color:C.sub}}>Moving into</div>
        <div style={{fontWeight:700,color:C.txt,fontSize:14}}>{target.internal||target.name}</div>
        <div style={{fontSize:11,color:C.sub,marginTop:2}}>{target.stock||0} pcs → {(target.stock||0)+q} pcs after move</div>
        <button onClick={()=>setTargetId('')} style={{marginTop:4,background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>
      </div>}
    {target&&<div style={{marginTop:4}}>
      <label style={{fontSize:11,color:C.sub,fontWeight:600}}>Quantity to move (of {source.stock||0} pcs)</label>
      <input type="number" value={qty} onChange={e=>setQty(e.target.value)}
        style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginTop:4,boxSizing:'border-box'}}/>
    </div>}
    {target&&<div style={{marginTop:12}}>
      <label style={{fontSize:11,color:C.sub,fontWeight:600}}>Reason for adjustment (required)</label>
      <input value={reason} onChange={e=>setReason(e.target.value)} placeholder="e.g. Wrong delivery, data entry error"
        style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginTop:4,boxSizing:'border-box'}}/>
    </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:10}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doMove} disabled={!targetId||q<=0||!reason.trim()} variant="primary">Move</Btn>
    </div>
  </Modal>;
}

// Physical stock count vs book qty — see reconcileItemStock() above. Can be
// opened either pre-scoped to one item (from Inventory's row actions) or
// blank (item picker shown first, mirrors MoveStockModal's own search-first
// pattern) so a general "Reconcile Stock" entry point works too.
function StockReconciliationModal({item:preItem,onClose,onDone}){
  const[pq,setPq]=useState('');
  const[itemId,setItemId]=useState(preItem?.id||'');
  const[physQty,setPhysQty]=useState('');
  const[notes,setNotes]=useState('');
  const mobile=useIsMobile();
  const{toast,TC}=useToast();
  const candidates=useMemo(()=>state.items.filter(it=>it.active!==false&&(!pq||(it.internal||it.name||'').toLowerCase().includes(pq.toLowerCase()))).slice(0,8),[pq]);
  const item=state.items.find(it=>it.id===itemId);
  const bookQty=item?.stock||0;
  const pqNum=physQty===''?null:Number(physQty);
  const diff=pqNum==null?0:pqNum-bookQty;
  const rate=item?.purchRaw??item?.purch??0;
  const value=Math.round(diff*rate);
  const doSave=()=>{
    if(!item)return toast('Pick an item to reconcile','error');
    if(pqNum==null||pqNum<0)return toast('Enter the physical count','error');
    reconcileItemStock(item.id,pqNum,notes);
    toast(diff===0?'Confirmed — count matches book qty, logged ✓':(diff>0?'Excess of '+diff:'Shortfall of '+(-diff))+' pcs logged for "'+(item.internal||item.name)+'" ✓');
    onDone?.();
  };
  return <Modal title="Reconcile Stock" onClose={onClose} width={440}>
    <TC/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Enter the physically counted quantity for an item. Any mismatch against the book qty is logged as an adjustment — a shortfall posts as a loss, an excess as a profit.</div>
    {!item
      ?<>
        <input value={pq} onChange={e=>setPq(e.target.value)} placeholder="Search item to reconcile…" autoFocus
          style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginBottom:8,boxSizing:'border-box'}}/>
        {pq.length>0&&candidates.map(it=><div key={it.id} onClick={()=>setItemId(it.id)} style={{padding:'8px 12px',borderRadius:7,cursor:'pointer',border:`1px solid ${C.bdr}`,marginBottom:6}}
          {...(mobile?{}:{onMouseEnter:e=>e.currentTarget.style.background='#F6F8FA',onMouseLeave:e=>e.currentTarget.style.background='transparent'})}>
          <div style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.internal||it.name}</div>
          <div style={{fontSize:11,color:C.sub}}>{it.cat||'—'} · {it.stock||0} pcs (book)</div>
        </div>)}
      </>
      :<div style={{padding:'10px 14px',borderRadius:8,border:`1.5px solid ${C.blue}`,background:C.blueSoft,marginBottom:14}}>
        <div style={{fontSize:11,color:C.sub}}>Reconciling</div>
        <div style={{fontWeight:700,color:C.txt,fontSize:14}}>{item.internal||item.name}</div>
        <div style={{fontSize:11,color:C.sub,marginTop:2}}>Book qty: {bookQty} pcs</div>
        {!preItem&&<button onClick={()=>{setItemId('');setPq('');}} style={{marginTop:4,background:'none',border:'none',color:C.blue,cursor:'pointer',fontSize:11,textDecoration:'underline',fontFamily:'inherit'}}>Change</button>}
      </div>}
    {item&&<div style={{marginTop:4}}>
      <label style={{fontSize:11,color:C.sub,fontWeight:600}}>Physical count (actual pcs on shelf)</label>
      <input type="number" value={physQty} onChange={e=>setPhysQty(e.target.value)} placeholder={String(bookQty)}
        style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginTop:4,boxSizing:'border-box'}}/>
    </div>}
    {item&&pqNum!=null&&diff!==0&&<div style={{marginTop:10,padding:'8px 12px',borderRadius:7,background:diff>0?C.greenSoft:C.redSoft}}>
      <div style={{fontSize:12,fontWeight:700,color:diff>0?C.green:C.red}}>{diff>0?'Excess':'Shortfall'} of {Math.abs(diff)} pcs → {diff>0?'profit':'loss'} of {fmt(Math.abs(value))}</div>
    </div>}
    {item&&<div style={{marginTop:12}}>
      <label style={{fontSize:11,color:C.sub,fontWeight:600}}>Notes (optional)</label>
      <input value={notes} onChange={e=>setNotes(e.target.value)} placeholder="e.g. Annual stock count, Diwali count"
        style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',marginTop:4,boxSizing:'border-box'}}/>
    </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:10}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doSave} disabled={!item||pqNum==null} variant="primary">Log Reconciliation</Btn>
    </div>
  </Modal>;
}

// Read-only audit trail of every reconcileItemStock() physical count — see
// StockReconciliationModal above. Mirrors StockAdjustmentLog's structure.
function StockReconciliationLog(){
  const mobile=useIsMobile();
  const rows=[...state.stockReconciliations].sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||''));
  const totalValue=rows.reduce((s,r)=>s+(r.value||0),0);
  const columns=[
    {key:'date',label:'Date',render:r=>fmtD(r.date)},
    {key:'item',label:'Item',render:r=><span style={{fontWeight:600,color:C.txt}}>{r.itemName||'—'}</span>},
    {key:'book',label:'Book Qty',align:'right',render:r=><span style={{color:C.sub}}>{r.bookQty}</span>},
    {key:'phys',label:'Physical Qty',align:'right',render:r=><span style={{color:C.sub}}>{r.physicalQty}</span>},
    {key:'diff',label:'Diff',align:'right',render:r=><span style={{fontWeight:700,color:r.diff>0?C.green:C.red}}>{r.diff>0?'+':''}{r.diff}</span>},
    {key:'value',label:'P&L Impact',align:'right',render:r=><span style={{fontWeight:700,color:r.value>=0?C.green:C.red}}>{r.value>=0?'+':''}{fmt(r.value)}</span>},
    {key:'notes',label:'Notes',render:r=><span style={{color:C.sub}}>{r.notes||'—'}</span>},
  ];
  return <div>
    <SectionHead title="Stock Reconciliations" sub={`${rows.length} count${rows.length===1?'':'s'} logged · net ${totalValue>=0?'profit':'loss'} ${fmt(Math.abs(totalValue))}`}/>
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Every physical stock count reconciled against book qty (via "Reconcile Stock" in Inventory) is logged here — a shortfall posts as a loss, an excess as a profit, both folded into Net Profit.</div>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={rows} keyFn={r=>r.id} emptyLabel="No stock reconciliations yet"/>
    </div>
  </div>;
}

// ── PARTY MASTERS ─────────────────────────────────────────────────────────────
function PartyMasters(){
  const mobile=useIsMobile();
  const[parties,setParties]=useState(state.parties);
  const[search,setSearch]=useState('');
  const[routeF,setRouteF]=useState('');
  const[typeF,setTypeF]=useState('customer');
  const[modal,setModal]=useState(null);
  const[form,setForm]=useState({});
  const[editPhId,setEditPhId]=useState(null);
  const[editPhVal,setEditPhVal]=useState('');
  const[ledgerParty,setLedgerParty]=useState(null);
  const[mergeSrc,setMergeSrc]=useState(null);
  const{toast,TC}=useToast();
  // A 'both' party (buy from AND sell to) gets its OWN "Both" chip and is
  // excluded from the plain Customers/Suppliers lists — it has one merged
  // ledger/identity (see MergedPartyLedger), so it should appear in exactly
  // one place in this list too, not show up twice under two role filters.
  const filtered=parties.filter(p=>(typeF==='customer'?p.type==='customer':typeF==='supplier'?p.type==='supplier':p.type===typeF)&&(!routeF||p.route===routeF)&&(!search||p.name.toLowerCase().includes(search.toLowerCase())||p.city?.toLowerCase().includes(search.toLowerCase())));
  const openEdit=p=>{setForm({...p});setModal('edit');};
  const doSave=()=>{
    if(!form.name?.trim())return toast('Name required','error');
    const p={...form,id:form.id||uid('PTY'),credit:Number(form.credit)||30,ob:Number(form.ob)||0};
    if(modal==='add')state.parties=[...state.parties,p]; else state.parties=state.parties.map(x=>x.id===p.id?p:x);
    state.phoneEdits[p.id]=p.phone||''; save.phoneEdits(); save.parties();
    setParties([...state.parties]); toast(modal==='add'?'Party added':'Updated'); setModal(null);
  };
  return <div>
    <TC/>
    <SectionHead title="Party Masters" sub={`${parties.filter(isCustomerParty).length} customers`} action={<Btn onClick={()=>{setForm({type:'customer',credit:30,ob:0,active:true});setModal('add');}}>+ Add Party</Btn>}/>
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    {mergeSrc&&<MergePartyModal source={mergeSrc} onClose={()=>setMergeSrc(null)} onMerged={()=>{setParties([...state.parties]);setMergeSrc(null);}}/>}
    {modal&&<Modal title={modal==='add'?'Add Party':'Edit Party'} onClose={()=>setModal(null)}>
      <Grid2>
        <div style={{gridColumn:'1/-1'}}><Inp label="Name" value={form.name||''} onChange={v=>setForm(f=>({...f,name:v}))} required/></div>
        <Sel label="Type" value={form.type||'customer'} onChange={v=>setForm(f=>({...f,type:v}))} options={[{value:'customer',label:'Customer'},{value:'supplier',label:'Supplier'},{value:'both',label:'Both (Customer + Supplier)'},{value:'transporter',label:'Transporter'}]}/>
        <Sel label="Route" value={form.route||''} onChange={v=>setForm(f=>({...f,route:v}))} placeholder="Select route" options={[...ROUTES,'Other']}/>
        <Inp label="City" value={form.city||''} onChange={v=>setForm(f=>({...f,city:v}))}/>
        <Inp label="Phone" value={form.phone||''} onChange={v=>setForm(f=>({...f,phone:v}))} hint="WhatsApp number"/>
        <Inp label="Other WhatsApp numbers" value={form.phone2||''} onChange={v=>setForm(f=>({...f,phone2:v}))} hint="Reminders and messages go to these too. Separate with a comma"/>
        <Inp label="Credit Days" value={form.credit||30} onChange={v=>setForm(f=>({...f,credit:Number(v)}))} type="number"/>
        <Inp label="Opening Balance ₹" value={form.ob||0} onChange={v=>setForm(f=>({...f,ob:Number(v)}))} type="number"/>
        <Inp label="GSTIN" value={form.gstin||''} onChange={v=>setForm(f=>({...f,gstin:v}))}/>
      </Grid2>
      <div style={{display:'flex',justifyContent:'flex-end',gap:10,marginTop:20}}>
        <Btn onClick={()=>setModal(null)} variant="secondary">Cancel</Btn>
        <Btn onClick={doSave}>{modal==='add'?'Add Party':'Save Changes'}</Btn>
      </div>
    </Modal>}
    <div style={{display:'flex',gap:8,marginBottom:12,flexWrap:'wrap'}}>
      <Chip v="Customers" active={typeF==='customer'} onClick={()=>setTypeF('customer')}/>
      <Chip v="Suppliers" active={typeF==='supplier'} onClick={()=>setTypeF('supplier')}/>
      <Chip v="🟣 Both" active={typeF==='both'} onClick={()=>setTypeF('both')}/>
      <Chip v="Transporters" active={typeF==='transporter'} onClick={()=>setTypeF('transporter')}/>
      {typeF==='customer'&&ROUTES.map(r=><Chip key={r} v={r} active={routeF===r} onClick={()=>setRouteF(routeF===r?'':r)}/>)}
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'8px 12px',marginBottom:12}}>
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search parties…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{background:mobile?'transparent':C.surf,borderRadius:8,border:mobile?'none':`1px solid ${C.bdr}`,overflowX:mobile?'visible':'auto',overflowY:'hidden'}}>
      <CardTable mobile={mobile} rows={filtered.slice(0,100)} keyFn={(p,i)=>p.id||i}
        columns={[
          {key:'name',label:'Name',render:p=><span onClick={()=>setLedgerParty(p)} style={{fontWeight:600,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}}>{p.name}{p.type==='both'&&<span style={{marginLeft:6,fontSize:10,fontWeight:700,color:C.purple,background:C.purple+'15',padding:'2px 6px',borderRadius:4,textDecoration:'none',display:'inline-block'}}>BOTH</span>}</span>},
          {key:'city',label:'City',render:p=><span style={{color:C.sub,fontSize:12}}>{p.city||'—'}</span>},
          {key:'route',label:'Route',render:p=><Badge v={p.route||'—'} color={p.route==='CG North'?'blue':p.route==='CG South'?'green':p.route==='Odisha'?'amber':'gray'}/>},
          {key:'od',label:typeF==='both'?'Net ₹':(typeF==='supplier'||typeF==='transporter')?'Payable ₹':'OD ₹',align:'right',render:p=>{
            // 'both'-type parties (buy from AND sell to) get ONE netted balance
            // here too, per the single-ledger redesign — receivable minus
            // payable, regardless of which type-filter chip is active.
            const od=p.type==='both'?getPartyNetBal(p.id):(typeF==='supplier'||typeF==='transporter')?getSupplierBal(p.id):getCustomerBal(p.id);
            return <span style={{fontWeight:od!==0?700:400,color:od>0?C.red:od<0?C.green:C.muted}}>{od!==0?(od<0?'−':'')+fmt(Math.abs(od)):'—'}</span>;
          }},
          {key:'phone',label:'Phone',render:p=>
            editPhId===p.id
              ?<div style={{display:'flex',gap:4,alignItems:'center'}}>
                <input value={editPhVal} onChange={e=>setEditPhVal(e.target.value)} placeholder="10-digit" autoFocus autoComplete="off"
                  onKeyDown={e=>{if(e.key==='Enter'){updatePartyPhone(p.id,editPhVal);setParties([...state.parties]);setEditPhId(null);toast('Saved ✓');}if(e.key==='Escape')setEditPhId(null);}}
                  style={{width:130,padding:'4px 8px',borderRadius:6,border:`1.5px solid ${C.blue}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
                <button onClick={()=>{updatePartyPhone(p.id,editPhVal);setParties([...state.parties]);setEditPhId(null);toast('Saved ✓');}} style={{padding:'4px 10px',borderRadius:6,background:C.blue,color:'#fff',border:'none',cursor:'pointer',fontSize:12,fontFamily:'inherit',fontWeight:600}}>✓</button>
                <button onClick={()=>setEditPhId(null)} style={{padding:'4px 8px',borderRadius:6,background:'none',color:C.muted,border:`1px solid ${C.bdr}`,cursor:'pointer',fontSize:12}}>✕</button>
              </div>
              :<button onClick={()=>{setEditPhId(p.id);setEditPhVal(p.phone||'');}} style={{padding:'4px 10px',borderRadius:6,border:`1px solid ${C.bdr}`,background:p.phone?C.greenSoft:C.amberSoft,color:p.phone?C.green:C.amber,fontSize:11,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>
                {p.phone?'📞 '+p.phone:'+ Add phone'}
              </button>},
          {key:'actions',label:'',cardLabel:'Actions',align:'right',render:p=>
            <div style={{display:'flex',gap:6,justifyContent:'flex-end',flexWrap:'wrap'}}>
              <Btn onClick={()=>setMergeSrc(p)} variant="ghost" size="sm">Merge</Btn>
              <Btn onClick={()=>openEdit(p)} variant="ghost" size="sm">Edit</Btn>
            </div>},
        ]}/>
    </div>
  </div>;
}

// ── SETTINGS ──────────────────────────────────────────────────────────────────
function SalesLog() {
  const[search,setSearch]=useState('');
  const[dateFrom,setDateFrom]=useState('');
  const[dateTo,setDateTo]=useState('');
  const[page,setPage]=useState(0);
  const[editSale,setEditSale]=useState(null);
  const[retSale,setRetSale]=useState(false);
  const[viewSale,setViewSale]=useState(null);
  const[ledgerParty,setLedgerParty]=useState(null);
  const[_fvSL,_setFvSL]=useState(0); const forceUpdate=()=>_setFvSL(v=>v+1);
  const {toast,TC} = useToast();
  const PAGE=50;

  // Build from PARTY_HISTORY — no extra data needed
  const allSales = useMemo(()=>{
    const rows=[];
    for(const[party,hist] of Object.entries(PARTY_HISTORY)){
      for(const s of (hist.s||[])){
        for(const seg of splitPosNegItems(s[1],s[2]))rows.push({d:s[0],party,total:seg.total,items:seg.items,isReturn:seg.isReturn});
      }
    }
    // Also include new ERP sales
    for(const s of state.sales){
      rows.push({d:s.date,party:s.partyName,total:s.total,items:s.items?.map(x=>([x.customerName||x.itemName,x.qty,x.rate]))||[],isNew:true,isReturn:s.type==='return'});
    }
    return rows.sort((a,b)=>b.d.localeCompare(a.d));
  },[state.sales.length,_fvSL]);

  const filtered=useMemo(()=>allSales.filter(s=>
    (!search||s.party.toLowerCase().includes(search.toLowerCase())||s.items.some(x=>(x[0]||x).toLowerCase?.().includes(search.toLowerCase())))&&
    (!dateFrom||s.d>=dateFrom)&&(!dateTo||s.d<=dateTo)
  ),[allSales,search,dateFrom,dateTo]);

  const pageData=filtered.slice(page*PAGE,(page+1)*PAGE);
  const totalAmt=filtered.reduce((s,r)=>s+r.total,0);
  const totalPages=Math.ceil(filtered.length/PAGE);

  return <div>
    <TC/>
    {editSale&&(editSale.type==='return'
      ?<EditReturnModal sale={editSale} onClose={()=>setEditSale(null)} onSaved={()=>forceUpdate(n=>n+1)}/>
      :<EditSaleModal sale={editSale} onClose={()=>setEditSale(null)} onSaved={()=>forceUpdate(n=>n+1)}/>)}
    {viewSale&&<SaleBillModal sale={viewSale} onClose={()=>setViewSale(null)}/>}
    {retSale!==false&&<SalesReturnModal sale={retSale||null} onClose={()=>setRetSale(false)} onSaved={()=>forceUpdate(n=>n+1)}/>}
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    <SectionHead title="Sales Log" sub={`${filtered.filter(s=>!s.isReturn).length} invoices · ${fmtL(filtered.filter(s=>!s.isReturn).reduce((s,r)=>s+r.total,0))} · ${filtered.filter(s=>s.isReturn).length>0?filtered.filter(s=>s.isReturn).length+' returns −'+fmtL(Math.abs(filtered.filter(s=>s.isReturn).reduce((s,r)=>s+r.total,0))):''}`} action={<Btn onClick={()=>setRetSale(null)} variant='danger' size='sm'>+ New Return</Btn>}/>
    <div style={{display:'flex',gap:10,marginBottom:14,flexWrap:'wrap'}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search party or item…"
        style={{flex:1,minWidth:200,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}
        onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
      <input type="date" value={dateFrom} onChange={e=>{setDateFrom(e.target.value);setPage(0);}}
        style={{padding:'8px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      <input type="date" value={dateTo} onChange={e=>{setDateTo(e.target.value);setPage(0);}}
        style={{padding:'8px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      {(search||dateFrom||dateTo)&&<Btn onClick={()=>{setSearch('');setDateFrom('');setDateTo('');setPage(0);}} variant="secondary" size="sm">Clear</Btn>}
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Date','Party','Items','Amount',''].map((h,i)=><th key={i} style={{padding:'9px 14px',textAlign:i===3?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {pageData.length===0&&<tr><td colSpan={4} style={{padding:'40px',textAlign:'center',color:C.muted}}>No entries match</td></tr>}
          {pageData.map((s,i)=>{
            const viewSaleForRow=()=>{
              if(s.isNew){
                const found=state.sales.find(x=>x.date===s.d&&x.partyName===s.party&&Math.abs(x.total-s.total)<1);
                if(found)setViewSale(found);
              }else{
                const p=state.parties.find(pp=>pp.name===s.party);
                setViewSale({id:null,date:s.d,partyId:p?.id,partyName:s.party,total:Math.abs(s.total),creditDays:p?.credit||30,
                  items:(s.items||[]).map(x=>Array.isArray(x)?{itemId:null,itemName:x[0],customerName:x[0],qty:x[1],rate:x[2],amount:x[1]*x[2]}:x)});
              }
            };
            return <tr key={i} onClick={viewSaleForRow} style={{borderBottom:`1px solid ${C.bdr}`,background:s.isReturn?C.redSoft:s.isNew?C.blueSoft:'transparent',cursor:'pointer'}}
            onMouseEnter={e=>e.currentTarget.style.background=s.isReturn?C.redSoft:s.isNew?C.blueSoft:'#F9FAFB'}
            onMouseLeave={e=>e.currentTarget.style.background=s.isReturn?C.redSoft:s.isNew?C.blueSoft:'transparent'}>
            <td style={{padding:'9px 14px',whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums',color:C.sub}}>{fmtD(s.d)}{s.isNew&&<span style={{fontSize:10,color:C.blue,fontWeight:700,marginLeft:5}}>NEW</span>}</td>
            <td style={{padding:'9px 14px',fontWeight:600,color:C.txt,maxWidth:200,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
              <span onClick={e=>{e.stopPropagation();const p=state.parties.find(pp=>pp.name===s.party);if(p)setLedgerParty(p);}}
                style={{cursor:'pointer',color:C.blue,textDecoration:'underline',textDecorationStyle:'dotted'}}>{s.party}</span>
            </td>
            <td style={{padding:'9px 14px',fontSize:12,color:C.sub}}>
              {s.items.length>0?s.items.slice(0,2).map((x,j)=><span key={j} style={{display:'block'}}>{Array.isArray(x)?`${x[0]} ×${x[1]} @₹${x[2]}`:(x.customerName||x.itemName)}</span>):'—'}
              {s.items.length>2&&<span style={{color:C.muted,fontSize:11}}>+{s.items.length-2} more</span>}
            </td>
            <td style={{padding:'9px 14px',textAlign:'right',fontWeight:700,color:s.isReturn?C.red:C.blue,fontVariantNumeric:'tabular-nums'}}>{s.isReturn&&'−'}{fmt(Math.abs(s.total))}</td>
            <td style={{padding:'9px 14px',textAlign:'center'}}>
              <div style={{display:'flex',gap:5,justifyContent:'center'}}>
                <IconBtn title="View invoice" color={C.blue} bg={C.blueSoft}
                  onClick={e=>{e.stopPropagation();viewSaleForRow();}}>👁</IconBtn>
                {s.isNew&&<IconBtn title="Edit" color={C.sub} bg={C.surf}
                  onClick={e=>{e.stopPropagation();if(!requireOwner(toast))return;setEditSale(state.sales.find(x=>x.date===s.d&&x.partyName===s.party&&x.total===s.total)||null);}}>✎</IconBtn>}
                {!s.isReturn&&<IconBtn title="Record return" color={C.red} bg={C.redSoft}
                  onClick={e=>{e.stopPropagation();
                    if(s.isNew){const found=state.sales.find(x=>x.date===s.d&&x.partyName===s.party&&x.total===s.total);setRetSale(found||null);}
                    else setRetSale({partyName:s.party,partyId:state.parties.find(p=>p.name===s.party)?.id||'',date:s.d,total:s.total,items:s.items||[]});
                  }}>↩</IconBtn>}
                {s.isNew&&<IconBtn title="Delete" color={C.red} bg={C.redSoft}
                  onClick={e=>{e.stopPropagation();
                    if(!requireOwner(toast))return;
                    if(!window.confirm('Delete this sale?'))return;
                    const found=state.sales.find(x=>x.date===s.d&&x.partyName===s.party&&x.total===s.total);
                    if(found){state.sales=state.sales.filter(x=>x.id!==found.id);save.sales();(found.items||[]).forEach(l=>adjustStock(l.itemId,l.qty));forceUpdate();}
                  }}>🗑</IconBtn>}
              </div>
            </td>
          </tr>;})}
        </tbody>
      </table>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:14}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages}</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
  </div>;
}

// ── DELIVERIES ────────────────────────────────────────────────────────────────
function DeliveriesModule(){
  const[search,setSearch]=useState('');
  const[ledgerParty,setLedgerParty]=useState(null);
  const[_fv,_setFv]=useState(0); const forceUpdate=()=>_setFv(v=>v+1);
  const{toast,TC}=useToast();

  const pending=useMemo(()=>state.sales
    .filter(s=>s.type!=='return'&&!s.delivered)
    .sort((a,b)=>a.date.localeCompare(b.date)),
    [state.sales.length,_fv]);

  const filtered=useMemo(()=>pending.filter(s=>!search||s.partyName.toLowerCase().includes(search.toLowerCase())),[pending,search]);

  const setLR=(id,val)=>{
    state.sales=state.sales.map(s=>s.id===id?{...s,bilty:val}:s);
    save.sales();
  };
  const markDelivered=id=>{
    state.sales=state.sales.map(s=>s.id===id?{...s,delivered:true,deliveredDate:today()}:s);
    save.sales();
    forceUpdate();
    toast('Marked delivered ✓');
  };
  const sendConfirmation=sale=>{
    const party=state.parties.find(p=>p.id===sale.partyId);
    if(!party?.phone){toast('No phone on file for this party','error');return;}
    const itemsText=(sale.items||[]).map(l=>'• '+(l.customerName||l.itemName)+' x '+l.qty+' pcs').join('\n');
    const text=applyTemplate('delivery',{partyName:sale.partyName,items:itemsText,lr:sale.bilty?'LR: '+sale.bilty:''});
    window.open('https://wa.me/91'+party.phone+'?text='+encodeURIComponent(text),'_blank');
  };

  return <div>
    <TC/>
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    <SectionHead title="Deliveries" sub={`${filtered.length} pending delivery confirmation`}/>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'8px 12px',marginBottom:14}}>
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search party…" style={{width:'100%',border:'none',outline:'none',fontSize:13,color:C.txt,fontFamily:'inherit',background:'transparent'}}/>
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Date','Party','Items','Amount','LR Number','Actions'].map((h,i)=><th key={i} style={{padding:'9px 14px',textAlign:i===3?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {filtered.length===0&&<tr><td colSpan={6} style={{padding:'40px',textAlign:'center',color:C.muted}}>No pending deliveries ✓</td></tr>}
          {filtered.map(s=>{
            const party=state.parties.find(p=>p.id===s.partyId);
            return <tr key={s.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
              <td style={{padding:'9px 14px',whiteSpace:'nowrap',color:C.sub}}>{fmtD(s.date)}</td>
              <td style={{padding:'9px 14px',fontWeight:600,color:C.txt,maxWidth:180,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                <span onClick={()=>party&&setLedgerParty(party)} style={{cursor:'pointer',color:C.blue,textDecoration:'underline',textDecorationStyle:'dotted'}}>{s.partyName}</span>
              </td>
              <td style={{padding:'9px 14px',fontSize:12,color:C.sub}}>
                {(s.items||[]).slice(0,2).map((x,j)=><span key={j} style={{display:'block'}}>{(x.customerName||x.itemName)} ×{x.qty}</span>)}
                {(s.items||[]).length>2&&<span style={{color:C.muted,fontSize:11}}>+{s.items.length-2} more</span>}
              </td>
              <td style={{padding:'9px 14px',textAlign:'right',fontWeight:700,color:C.blue}}>{fmt(s.total)}</td>
              <td style={{padding:'9px 14px'}}>
                <input defaultValue={s.bilty||''} placeholder="LR number" onBlur={e=>setLR(s.id,e.target.value)}
                  style={{width:100,padding:'4px 8px',borderRadius:5,border:`1px solid ${s.bilty?C.bdr:C.amber}`,fontSize:12,outline:'none',fontFamily:'inherit'}}/>
              </td>
              <td style={{padding:'9px 14px',textAlign:'center'}}>
                <div style={{display:'flex',gap:6,justifyContent:'center'}}>
                  <IconBtn title={party?.phone?'Send WhatsApp confirmation':'No phone on file'} color="#25D366" bg="#F0FDF4" onClick={()=>sendConfirmation(s)}>📲</IconBtn>
                  <IconBtn title="Mark delivered" color={C.green} bg={C.greenSoft} onClick={()=>markDelivered(s.id)}>✓</IconBtn>
                </div>
              </td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </div>;
}

// ── PURCHASE LOG ──────────────────────────────────────────────────────────────
function PurchaseEntry({onSaved}){
  const[date,setDate]=useState(today());
  const[receivedDate,setReceivedDate]=useState(today());
  // Restoring a purchase record that was lost: the stock it added is already in the item, so only the record itself is re-created.
  const[restoreOnly,setRestoreOnly]=useState(false);
  const live=useLiveVersion();   // refresh item stock in the suggestions when another tab saves
  const[partyId,setPartyId]=useState('');
  const[lines,setLines]=useState([]);
  useUnsavedGuard(lines.length>0||!!partyId);     // a half-entered purchase must survive another tab's saves
  const[input,setInput]=useState('');
  const[si,setSi]=useState(0);
  const[step,setStep]=useState('item');
  const[addPartyName,setAddPartyName]=useState(null);
  const[draft,setDraft]=useState({itemId:'',iName:'',cName:'',sName:'',peti:1,qty:'',rate:'',freightPerPeti:''});
  const[pq,setPq]=useState('');
  const[pIdx,setPIdx]=useState(0);
  const[paidNow,setPaidNow]=useState(false);
  const[paidAccount,setPaidAccount]=useState('cash');
  const[transporterId,setTransporterId]=useState('');
  const[pqTr,setPqTr]=useState('');
  const[pIdxTr,setPIdxTr]=useState(0);
  const[addTransporterName,setAddTransporterName]=useState(null);
  const[bilty,setBilty]=useState('');
  const[freightPerPeti,setFreightPerPeti]=useState('');
  const[extraCharges,setExtraCharges]=useState([]);
  const[saving,setSaving]=useState(false);
  const{toast,TC}=useToast();
  const stepInputId='purch-step-input';

  // Request #5 (Dashboard Reorder List "Place Order"): one-shot consume of
  // pendingPurchasePrefill set by the Dashboard just before navigating here
  // — prefills the supplier (if a past purchase gave us one) and drops the
  // reorder item straight into `lines` so the user lands on a form that's
  // already ready to save, rather than re-typing the item/qty/rate wizard.
  useEffect(()=>{
    if(!pendingPurchasePrefill)return;
    const pf=pendingPurchasePrefill;
    pendingPurchasePrefill=null;
    if(pf.partyId)setPartyId(pf.partyId);
    setLines(p=>[...p,...pf.items.map(l=>({id:uid('L'),itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,supplierName:l.supplierName,peti:l.peti||1,qty:l.qty,rate:l.rate,freightPerPeti:0}))]);
  },[]);

  // Named extra charges on the purchase itself (loading, packing, octroi, GST,
  // etc.) — owed to the SAME supplier, unlike freight which goes to a separate
  // transporter, so these roll straight into the purchase's own total below.
  const addExtraCharge=()=>setExtraCharges(p=>[...p,{id:uid('EC'),name:'',amount:''}]);
  const editExtraCharge=(i,k,v)=>setExtraCharges(p=>p.map((c,j)=>j!==i?c:{...c,[k]:v}));
  const removeExtraCharge=i=>setExtraCharges(p=>p.filter((_,j)=>j!==i));
  const extraChargesTotal=useMemo(()=>extraCharges.reduce((s,c)=>s+(Number(c.amount)||0),0),[extraCharges]);
  // Names typed before, across every past purchase, so "Loading"/"Octroi"/
  // "Packing" etc. can be picked instead of retyped every time.
  const extraChargeNames=useMemo(()=>{
    const seen=new Map();
    for(const p of state.purchases) for(const c of (p.extraCharges||[])) if(c.name) seen.set(c.name.toLowerCase(),c.name);
    return [...seen.values()];
  },[state.purchases.length]);

  useEffect(()=>{
    if(step!=='item'){setTimeout(()=>{const el=document.getElementById(stepInputId);if(el)el.focus();},30);}
  },[step,draft.iName]);

  const supps=useMemo(()=>state.parties.filter(isSupplierParty).sort((a,b)=>a.name.localeCompare(b.name)),[state.parties.length]);
  const sel=useMemo(()=>supps.find(p=>p.id===partyId),[supps,partyId]);
  const psugg=useMemo(()=>pq.length<1?[]:supps.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())||p.city?.toLowerCase().includes(pq.toLowerCase())).slice(0,8),[supps,pq]);
  const total=useMemo(()=>lines.reduce((s,l)=>s+(l.qty*l.rate),0),[lines]);

  const transporters=useMemo(()=>state.parties.filter(p=>p.type==='transporter').sort((a,b)=>a.name.localeCompare(b.name)),[state.parties.length]);
  const selTr=useMemo(()=>transporters.find(p=>p.id===transporterId),[transporters,transporterId]);
  const psuggTr=useMemo(()=>pqTr.length<1?[]:transporters.filter(p=>p.name.toLowerCase().includes(pqTr.toLowerCase())||p.city?.toLowerCase().includes(pqTr.toLowerCase())).slice(0,8),[transporters,pqTr]);
  const totalPetis=useMemo(()=>lines.reduce((s,l)=>s+(l.qty/(l.peti||1)),0),[lines]);
  const freightAmount=useMemo(()=>Math.round(lines.reduce((s,l)=>s+(l.qty/(l.peti||1))*(Number(l.freightPerPeti)||0),0)),[lines]);
  const grandTotal=total+extraChargesTotal+freightAmount;

  useEffect(()=>{
    if(sel){setTimeout(()=>{const el=document.getElementById('purch-item-search-input');if(el)el.focus();},50);}
  },[sel]);

  const isugg=useMemo(()=>{
    const q=input.trim().toLowerCase();if(!q||step!=='item')return[];
    const words=q.split(/[\s,]+/).filter(Boolean);
    return state.items.filter(it=>it.active!==false).map(it=>{
      const cn=(it.customer||it.internal||it.name||'').toLowerCase();
      const intn=(it.internal||it.name||'').toLowerCase();
      const hay=[cn,intn,(it.cat||'').toLowerCase(),(it.supplier||'').toLowerCase()].join(' ');
      let score=0;
      for(const w of words){if(cn.includes(w))score+=10;if(intn.includes(w))score+=8;if(hay.includes(w))score+=4;if(cn.startsWith(w))score+=10;}
      if(cn.includes(q))score+=15;
      return{it,score};
    }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,10).map(x=>x.it);
  },[input,step,live]);

  const pickItem=it=>{
    const rate=sel?getBestPurchRate(sel.name,it.id,it.purch):it.purch;
    setDraft({itemId:it.id,iName:it.internal||it.name||'',cName:it.customer||it.internal||'',sName:it.supplier||it.internal||'',peti:it.peti,qty:'',rate,freightPerPeti:freightPerPeti});
    setStep('qty');setInput('');setSi(0);
  };

  const commit=()=>{
    const qty=parseQty(draft.qty,draft.peti);
    if(isNaN(qty)||qty<=0)return toast('Invalid qty','error');
    setLines(p=>[...p,{id:uid('L'),itemId:draft.itemId,itemName:draft.iName,customerName:draft.cName,supplierName:draft.sName,peti:draft.peti,qty,rate:Number(draft.rate)||0,freightPerPeti:Number(draft.freightPerPeti)||0}]);
    setDraft({itemId:'',iName:'',cName:'',sName:'',peti:1,qty:'',rate:'',freightPerPeti:''});setStep('item');setInput('');setSi(0);
    setTimeout(()=>document.getElementById('purch-item-search-input')?.focus(),30);
  };

  const onKey=e=>{
    if(step==='item'){
      if(e.key==='ArrowDown'){e.preventDefault();setSi(i=>Math.min(i+1,(isugg.length||1)-1));}
      if(e.key==='ArrowUp')  {e.preventDefault();setSi(i=>Math.max(i-1,0));}
      if(e.key==='Enter'&&isugg.length){e.preventDefault();pickItem(isugg[si]||isugg[0]);}
      else if(e.key==='Enter'&&!input.trim()){e.preventDefault();document.getElementById('purch-transport-search-input')?.focus();}
      if(e.key==='Escape'){setInput('');setSi(0);}
    }else if(step==='qty'){
      if(e.key==='Enter'){e.preventDefault();if(!draft.qty)return;const q=parseQty(draft.qty,draft.peti);if(isNaN(q))return toast('Invalid qty','error');setDraft(d=>({...d,qty:String(q)}));setStep('rate');}
      if(e.key==='Escape'){setStep('item');setInput('');}
    }else if(step==='rate'){
      if(e.key==='Enter'){e.preventDefault();commit();}
      if(e.key==='Escape'){setStep('qty');}
    }
  };

  const editLine=(i,k,v)=>setLines(p=>p.map((l,j)=>j!==i?l:{...l,[k]:Number(v)||0}));

  const doSave=()=>{
    if(!partyId)return toast('Select a supplier','error');
    if(!lines.length)return toast('Add at least one item','error');
    if(!date)return toast('Enter the date','error');
    if(restoreOnly&&!requireOwner(toast))return;
    setSaving(true);
    const id=uid('PUR');
    const allItems=lines.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,supplierName:l.supplierName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,peti:l.peti||1,
      freightPerPeti:Number(l.freightPerPeti)||0,freightAmount:(l.qty/(l.peti||1))*(Number(l.freightPerPeti)||0)}));
    const extraChargesClean=extraCharges.filter(c=>c.name.trim()&&Number(c.amount)>0).map(c=>({id:c.id,name:c.name.trim(),amount:Number(c.amount)||0}));
    const extraChargesTotalSaved=extraChargesClean.reduce((s,c)=>s+c.amount,0);
    const supplierTotal=total+extraChargesTotalSaved;
    const purchase={id,date,bookedDate:date,receivedDate:receivedDate||null,status:receivedDate?'received':'ordered',expectedDate:null,partyId,partyName:sel?.name||'',items:allItems,total,bilty,
      extraCharges:extraChargesClean,extraChargesTotal:extraChargesTotalSaved,
      transporterId:selTr?.id||undefined,transporterName:selTr?.name||undefined,
      totalPetis,freightAmount,
      createdAt:new Date().toISOString()};
    state.purchases=[purchase,...state.purchases];save.purchases();
    if(receivedDate&&!restoreOnly)lines.forEach(l=>adjustStock(l.itemId,l.qty));
    if(paidNow&&supplierTotal>0&&!restoreOnly){
      const t={id:uid('TXN'),date,type:'payment',account:paidAccount,amount:supplierTotal,payee:sel?.name||'',partyId,partyName:sel?.name||'',category:'vendor',notes:'Purchase '+id,purchaseId:id,createdAt:new Date().toISOString()};
      state.txns=[t,...state.txns];save.txns();
      const sp={id:uid('SPMT'),txnId:t.id,date,partyId,partyName:sel?.name||'',amount:supplierTotal,account:paidAccount,notes:'Purchase '+id,purchaseId:id};
      state.supplierPayments=[sp,...state.supplierPayments];save.supplierPayments();
    }
    if(selTr&&freightAmount>0&&!restoreOnly){
      const frt={id:uid('FRT'),date,transporterId:selTr.id,transporterName:selTr.name,purchaseId:id,
        totalPetis,ratePerPeti:totalPetis>0?freightAmount/totalPetis:0,amount:freightAmount,notes:'Freight for purchase '+id+(bilty?' · LR '+bilty:''),createdAt:new Date().toISOString()};
      state.freightCharges=[frt,...state.freightCharges];save.freightCharges();
    }
    setSaving(false);
    toast(restoreOnly?'Purchase record restored ✓ '+fmt(grandTotal)+' — stock, payments and freight left untouched':'Purchase recorded ✓ '+fmt(grandTotal));
    setRestoreOnly(false);
    setPartyId('');setPq('');setLines([]);setStep('item');setInput('');setPaidNow(false);
    setTransporterId('');setPqTr('');setBilty('');setFreightPerPeti('');setExtraCharges([]);
    setDate(today());setReceivedDate(today());
    onSaved?.();
  };

  const SC={item:C.blue,qty:C.green,rate:C.amber};
  const SL={item:'Type anything — name, category, model…',qty:'Qty, "1 peti" or "1p" = '+draft.peti+'pc',rate:'Rate Rs/pc — Enter to add'};

  return <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:16,marginBottom:18}}>
    <TC/>
    {addPartyName!==null&&<QuickAddPartyModal defaultName={addPartyName} type="supplier" onClose={()=>setAddPartyName(null)} onAdded={p=>{setPartyId(p.id);setPq('');setAddPartyName(null);}}/>}
    <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:12}}>+ New Purchase</div>

    <div style={{display:'flex',gap:10,marginBottom:4,alignItems:'flex-start'}}>
      <div style={{flex:'0 0 155px'}}><Inp label="Booked Date" value={date} onChange={setDate} type="date" required/></div>
      <div style={{flex:'0 0 155px'}}><Inp label="Received Date" value={receivedDate} onChange={setReceivedDate} type="date" hint="Blank = not received yet"/></div>
    </div>
    {!receivedDate&&<div style={{fontSize:11,color:C.amber,fontWeight:600,marginBottom:10}}>⏳ Stock won't update until received</div>}
    <label style={{display:'flex',alignItems:'flex-start',gap:6,fontSize:11,color:restoreOnly?C.red:C.sub,fontWeight:restoreOnly?700:500,marginBottom:10,cursor:'pointer'}}>
      <input type="checkbox" checked={restoreOnly} onChange={e=>setRestoreOnly(e.target.checked)} style={{marginTop:2}}/>
      <span>Restoring a lost entry (owner only) — only re-creates this purchase record. Stock, payments and freight records are NOT touched again, because they were already saved the first time.</span>
    </label>

    {/* Supplier */}
    <div style={{marginBottom:10}}>
      <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Supplier <span style={{color:C.red}}>*</span></label>
      {sel
        ?<div style={{display:'flex',alignItems:'center',gap:10,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
          <div style={{flex:1}}>
            <span style={{fontWeight:700,color:C.txt}}>{sel.name}</span>
            <span style={{fontSize:11,color:C.sub,marginLeft:8}}>{sel.city}</span>
          </div>
          <Btn onClick={()=>{setPartyId('');setPq('');}} variant="ghost" size="sm">Change</Btn>
        </div>
        :<div style={{position:'relative'}}>
          <input id="purch-supplier-search-input" autoFocus value={pq} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck="false"
            onChange={e=>{setPq(e.target.value);setPIdx(0);}}
            onKeyDown={e=>{
              if(e.key==='ArrowDown'){e.preventDefault();setPIdx(i=>Math.min(i+1,(psugg.length||1)-1));}
              if(e.key==='ArrowUp')  {e.preventDefault();setPIdx(i=>Math.max(i-1,0));}
              if(e.key==='Enter'&&psugg.length){e.preventDefault();setPartyId(psugg[pIdx]?.id||psugg[0].id);setPq('');}
              else if(e.key==='Enter'&&pq.length>=2){e.preventDefault();setAddPartyName(pq);}
              if(e.key==='Escape'){setPq('');setPIdx(0);}
            }}
            placeholder="Start typing supplier name or city…"
            style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
            onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
          {(psugg.length>0||pq.length>=2)&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
            {psugg.map((p,pi)=><div key={p.id} onMouseDown={()=>{setPartyId(p.id);setPq('');}} onMouseEnter={()=>setPIdx(pi)}
              style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`,background:pi===pIdx?C.blueSoft:'transparent'}}>
              <span style={{fontWeight:600,color:C.txt}}>{p.name}</span>
              <span style={{fontSize:11,color:C.sub,marginLeft:8}}>{p.city}</span>
            </div>)}
            {pq.length>=2&&psugg.length===0&&<div onMouseDown={()=>setAddPartyName(pq)}
              style={{padding:'9px 14px',cursor:'pointer',color:C.blue,fontWeight:600,fontSize:13,background:C.blueSoft}}>
              + Add "{pq}" as new supplier
            </div>}
          </div>}
        </div>}
    </div>

    {/* Item entry + lines */}
    <div style={{background:'#FAFBFC',borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:10}}>
      <div style={{padding:'10px 14px',background:step==='item'?C.blueSoft:step==='qty'?C.greenSoft:C.amberSoft,borderBottom:`1px solid ${C.bdr}`,position:'relative'}}>
        <div style={{display:'flex',gap:8,alignItems:'center'}}>
          {step!=='item'&&<span style={{fontSize:12,fontWeight:600,color:C.txt,whiteSpace:'nowrap',maxWidth:140,overflow:'hidden',textOverflow:'ellipsis'}}>
            {step==='rate'?`${draft.sName||draft.iName} × ${draft.qty}pc`:draft.sName||draft.iName}
          </span>}
          <input id={step==='item'?'purch-item-search-input':stepInputId} key={step+draft.iName}
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck="false"
            value={step==='item'?input:step==='qty'?draft.qty:String(draft.rate||'')}
            onChange={e=>{const v=e.target.value;if(step==='item'){setInput(v);setSi(0);}else if(step==='qty')setDraft(d=>({...d,qty:v}));else setDraft(d=>({...d,rate:v}));}}
            onKeyDown={onKey} placeholder={SL[step]}
            style={{flex:1,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${SC[step]}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',fontWeight:500}}/>
          {step!=='item'&&<><Btn onClick={commit} size="sm" variant="success">Add</Btn><Btn onClick={()=>{setStep('item');setInput('');}} size="sm" variant="ghost">✕</Btn></>}
        </div>
        {step==='item'&&isugg.length>0&&<div style={{position:'absolute',top:'calc(100% - 2px)',left:14,right:14,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,display:'flex',flexDirection:'column'}}>
          <div style={{overflowY:'auto',flex:1}}>
            {isugg.map((it,i)=>{
              const r=sel?getBestPurchRate(sel.name,it.id,it.purch):it.purch;
              return <div key={it.id} id={'psugg-item-'+i} onMouseDown={()=>{setSi(i);pickItem(it);}} onMouseEnter={()=>setSi(i)}
                style={{display:'flex',alignItems:'center',padding:'8px 14px',cursor:'pointer',background:i===si?C.blueSoft:'transparent',borderBottom:i<isugg.length-1?`1px solid ${C.bdr}`:'none'}}>
                <div style={{flex:1}}>
                  <span style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.supplier||it.internal}</span>
                  {it.internal&&it.internal!==(it.supplier||it.internal)&&<span style={{fontSize:10,color:C.muted,marginLeft:6}}>{it.internal}</span>}
                  <span style={{fontSize:11,color:C.sub,marginLeft:6}}>{it.cat} · {it.peti}pc/peti · stock {it.stock||0}</span>
                </div>
                <div style={{textAlign:'right',flexShrink:0}}>
                  <span style={{fontSize:13,fontWeight:700,color:r!==it.purch?C.amber:C.blue}}>₹{r}/pc</span>
                  {r!==it.purch&&<div style={{fontSize:10,color:C.muted}}>std ₹{it.purch}</div>}
                </div>
              </div>;
            })}
          </div>
          <div style={{padding:'4px 14px',fontSize:10,color:C.muted,background:'#F6F8FA',flexShrink:0}}>↑↓ · Enter select · Esc cancel</div>
        </div>}
        {step==='qty'&&draft.qty&&!isNaN(parseQty(draft.qty,draft.peti))&&<div style={{marginTop:4,fontSize:11,color:C.green}}>→ {parseQty(draft.qty,draft.peti)} pcs</div>}
      </div>

      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['#','Item','Qty','Rate ₹','Freight ₹/peti','Amount',''].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>1&&i<6?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {!lines.length&&<tr><td colSpan={7} style={{padding:'20px',textAlign:'center',color:C.muted,fontSize:12}}>{sel?'Type item or model above':'Select a supplier first'}</td></tr>}
          {lines.map((l,i)=><tr key={l.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'7px 12px',color:C.muted,fontSize:11}}>{i+1}</td>
            <td style={{padding:'7px 12px'}}>
              <div style={{fontWeight:600,color:C.txt}}>{l.supplierName||l.itemName}</div>
              {l.itemName&&l.itemName!==(l.supplierName||l.itemName)&&<div style={{fontSize:10,color:C.muted}}>{l.itemName}</div>}
            </td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.qty} onChange={e=>editLine(i,'qty',e.target.value)} type="number" style={{width:60,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.rate} onChange={e=>editLine(i,'rate',e.target.value)} type="number" style={{width:75,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right'}}>
              <input value={l.freightPerPeti||''} onChange={e=>editLine(i,'freightPerPeti',e.target.value)} type="number" placeholder="0" style={{width:70,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/>
              {Number(l.freightPerPeti)>0&&<div style={{fontSize:10,color:C.muted,marginTop:2}}>{fmt(Math.round((l.qty/(l.peti||1))*Number(l.freightPerPeti)))}</div>}
            </td>
            <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(l.qty*l.rate)}</td>
            <td style={{padding:'7px 12px',textAlign:'center'}}><button onClick={()=>setLines(p=>p.filter((_,j)=>j!==i))} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:15}}>×</button></td>
          </tr>)}
        </tbody>
        {lines.length>0&&<tfoot><tr style={{background:'#F6F8FA'}}>
          <td colSpan={5} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>TOTAL</td>
          <td style={{padding:'9px 12px',textAlign:'right',fontSize:16,fontWeight:800,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(total)}</td>
          <td/>
        </tr></tfoot>}
      </table>
    </div>

    {/* Transporter + Freight */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'12px 16px',marginBottom:10}}>
      <Grid2>
        <div style={{position:'relative'}}>
          <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:4}}>Transporter</label>
          {addTransporterName!==null&&<QuickAddPartyModal defaultName={addTransporterName} type="transporter" onClose={()=>setAddTransporterName(null)} onAdded={p=>{setTransporterId(p.id);setPqTr('');setAddTransporterName(null);}}/>}
          {selTr
            ?<div style={{display:'flex',alignItems:'center',gap:10,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
              <div style={{flex:1}}><span style={{fontWeight:700,color:C.txt}}>{selTr.name}</span></div>
              <Btn onClick={()=>{setTransporterId('');setPqTr('');}} variant="ghost" size="sm">Change</Btn>
            </div>
            :<div style={{position:'relative'}}>
              <input id="purch-transport-search-input" value={pqTr} autoComplete="off" autoCorrect="off"
                onChange={e=>{setPqTr(e.target.value);setPIdxTr(0);}}
                onKeyDown={e=>{
                  if(e.key==='ArrowDown'){e.preventDefault();setPIdxTr(i=>Math.min(i+1,(psuggTr.length||1)-1));}
                  if(e.key==='ArrowUp')  {e.preventDefault();setPIdxTr(i=>Math.max(i-1,0));}
                  if(e.key==='Enter'&&psuggTr.length){e.preventDefault();setTransporterId(psuggTr[pIdxTr]?.id||psuggTr[0].id);setPqTr('');}
                  else if(e.key==='Enter'&&pqTr.length>=2){e.preventDefault();setAddTransporterName(pqTr);}
                }}
                placeholder="Type transporter name…"
                style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
                onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
              {(psuggTr.length>0||pqTr.length>=2)&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
                {psuggTr.map((p,pi)=><div key={p.id} onMouseDown={()=>{setTransporterId(p.id);setPqTr('');}} onMouseEnter={()=>setPIdxTr(pi)}
                  style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`,background:pi===pIdxTr?C.blueSoft:'transparent'}}>
                  <span style={{fontWeight:600,color:C.txt}}>{p.name}</span>
                </div>)}
                {pqTr.length>=2&&psuggTr.length===0&&<div onMouseDown={()=>setAddTransporterName(pqTr)}
                  style={{padding:'9px 14px',cursor:'pointer',color:C.blue,fontWeight:600,fontSize:13,background:C.blueSoft}}>
                  + Add "{pqTr}" as new transporter
                </div>}
              </div>}
            </div>}
        </div>
        <Inp label="Bilty / LR No." value={bilty} onChange={setBilty} placeholder="LR number" autoComplete="off"/>
      </Grid2>
      <div style={{marginTop:10,display:'flex',alignItems:'flex-end',gap:10,flexWrap:'wrap'}}>
        <div style={{flex:'0 0 200px'}}><Inp label="Default Freight ₹/peti" value={freightPerPeti} onChange={setFreightPerPeti} type="number" placeholder="0" hint="Applied to items added from now on — each line's rate stays editable"/></div>
        {freightAmount>0&&<span style={{fontSize:12,color:C.sub,paddingBottom:8}}>
          {totalPetis.toFixed(2)} petis total · freight <b style={{color:C.txt}}>{fmt(Math.round(freightAmount))}</b>
        </span>}
      </div>
    </div>

    {/* Extra charges */}
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'12px 16px',marginBottom:10}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:extraCharges.length?8:0}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>Extra Charges <span style={{fontWeight:500,color:C.muted,textTransform:'none'}}>(loading, octroi, packing…)</span></label>
        <Btn onClick={addExtraCharge} variant="ghost" size="sm">+ Add Charge</Btn>
      </div>
      {extraCharges.map((c,i)=><div key={c.id} style={{display:'flex',gap:8,alignItems:'center',marginBottom:6,position:'relative'}}>
        <input value={c.name} onChange={e=>editExtraCharge(i,'name',e.target.value)} list="extra-charge-names" placeholder="Charge name — e.g. Loading"
          style={{flex:1,padding:'7px 10px',borderRadius:7,border:`1px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit'}}/>
        <input value={c.amount} onChange={e=>editExtraCharge(i,'amount',e.target.value)} type="number" placeholder="Amount"
          style={{width:110,padding:'7px 10px',borderRadius:7,border:`1px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',textAlign:'right'}}/>
        <button onClick={()=>removeExtraCharge(i)} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:16}}>×</button>
      </div>)}
      <datalist id="extra-charge-names">{extraChargeNames.map(n=><option key={n} value={n}/>)}</datalist>
      {extraChargesTotal>0&&<div style={{fontSize:12,color:C.sub,textAlign:'right'}}>Extra charges total: <b style={{color:C.txt}}>{fmt(extraChargesTotal)}</b></div>}
    </div>

    {/* Paid now */}
    <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:14,flexWrap:'wrap'}}>
      <label style={{display:'flex',alignItems:'center',gap:6,fontSize:13,color:C.txt,cursor:'pointer',fontWeight:600}}>
        <input type="checkbox" checked={paidNow} onChange={e=>setPaidNow(e.target.checked)}/>Paid now
      </label>
      {paidNow&&<select value={paidAccount} onChange={e=>setPaidAccount(e.target.value)} style={{padding:'6px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit',color:C.txt}}>
        {ACCOUNTS.map(a=><option key={a.id} value={a.id}>{a.icon} {a.short}</option>)}
      </select>}
      {paidNow&&<span style={{fontSize:11,color:C.sub}}>Debits {fmt(total+extraChargesTotal)} on save, settles the supplier payable immediately{freightAmount>0?' (freight is tracked separately against the transporter)':''}</span>}
    </div>

    {(freightAmount>0||extraChargesTotal>0)&&<div style={{fontSize:12,color:C.sub,marginBottom:10,textAlign:'right'}}>Goods {fmt(total)}{extraChargesTotal>0?' + Charges '+fmt(extraChargesTotal):''}{freightAmount>0?' + Freight '+fmt(freightAmount):''} = <b style={{color:C.txt}}>{fmt(grandTotal)}</b></div>}

    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={()=>{setPartyId('');setPq('');setLines([]);setStep('item');setInput('');setPaidNow(false);setTransporterId('');setPqTr('');setBilty('');setFreightPerPeti('');setExtraCharges([]);setDate(today());setReceivedDate(today());}} variant="secondary" size="sm">Clear</Btn>
      <Btn onClick={doSave} disabled={saving||!partyId||!lines.length} size="md" icon="💾">{saving?'Saving…':'Save Purchase · '+fmt(grandTotal)}</Btn>
    </div>
  </div>;
}

// ── VIEW PURCHASE ─────────────────────────────────────────────────────────────
function PurchaseViewModal({purchase,onClose}){
  const items=purchase.items||[];
  const freightTotal=purchase.freightAmount||0;
  const extraChargesTotal=purchase.extraChargesTotal||0;
  const grandTotal=(purchase.total||0)+extraChargesTotal+freightTotal;
  return <Modal title={'Purchase — '+(purchase.partyName||'?')} onClose={onClose} width={600}>
    <div style={{display:'flex',gap:16,flexWrap:'wrap',marginBottom:14,fontSize:12,color:C.sub}}>
      <div><b style={{color:C.txt}}>Booked:</b> {fmtD(purchase.bookedDate||purchase.date)}</div>
      <div><b style={{color:C.txt}}>Received:</b> {purchase.receivedDate?fmtD(purchase.receivedDate):<span style={{color:C.amber}}>Pending</span>}</div>
      {purchase.transporterName&&<div><b style={{color:C.txt}}>Transporter:</b> {purchase.transporterName}</div>}
      {purchase.bilty&&<div><b style={{color:C.txt}}>LR:</b> {purchase.bilty}</div>}
    </div>
    <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,marginBottom:14}}>
      <thead><tr style={{background:'#F6F8FA'}}>
        {['Item','Qty','Rate ₹','Freight ₹/p','Amount'].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>0?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
      </tr></thead>
      <tbody>
        {items.map((l,i)=><tr key={i} style={{borderBottom:`1px solid ${C.bdr}`}}>
          <td style={{padding:'7px 12px',fontWeight:600,color:C.txt}}>{l.supplierName||l.customerName||l.itemName}</td>
          <td style={{padding:'7px 12px',textAlign:'right'}}>{l.qty}</td>
          <td style={{padding:'7px 12px',textAlign:'right'}}>{fmt(l.rate)}</td>
          <td style={{padding:'7px 12px',textAlign:'right',color:C.sub}}>{l.freightPerPeti>0?fmt(l.freightPerPeti):'—'}</td>
          <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue}}>{fmt(l.qty*l.rate)}</td>
        </tr>)}
      </tbody>
      <tfoot>
        <tr style={{background:'#F6F8FA'}}><td colSpan={4} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>Goods Total</td><td style={{padding:'9px 12px',textAlign:'right',fontWeight:700,color:C.blue}}>{fmt(purchase.total)}</td></tr>
        {(purchase.extraCharges||[]).map(c=><tr key={c.id} style={{background:'#F6F8FA'}}><td colSpan={4} style={{padding:'9px 12px',fontWeight:600,textAlign:'right',color:C.sub}}>{c.name}</td><td style={{padding:'9px 12px',textAlign:'right',fontWeight:700,color:C.purple}}>{fmt(c.amount)}</td></tr>)}
        {freightTotal>0&&<tr style={{background:'#F6F8FA'}}><td colSpan={4} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>Freight</td><td style={{padding:'9px 12px',textAlign:'right',fontWeight:700,color:C.amber}}>{fmt(freightTotal)}</td></tr>}
        {(freightTotal>0||extraChargesTotal>0)&&<tr style={{background:'#F6F8FA'}}><td colSpan={4} style={{padding:'9px 12px',fontWeight:800,textAlign:'right',color:C.txt}}>Grand Total</td><td style={{padding:'9px 12px',textAlign:'right',fontSize:15,fontWeight:800,color:C.blue}}>{fmt(grandTotal)}</td></tr>}
      </tfoot>
    </table>
    <div style={{display:'flex',justifyContent:'flex-end'}}>
      <Btn onClick={onClose} variant="secondary">Close</Btn>
    </div>
  </Modal>;
}

// ── EDIT PURCHASE ──────────────────────────────────────────────────────────────
function EditPurchaseModal({purchase,onClose,onSaved}){
  const[bookedDate,setBookedDate]=useState(purchase.bookedDate||purchase.date||today());
  const[receivedDate,setReceivedDate]=useState(purchase.receivedDate||'');
  const[partyId,setPartyId]=useState(purchase.partyId||'');
  const[pq,setPq]=useState('');
  const[transporterId,setTransporterId]=useState(purchase.transporterId||'');
  const[pqTr,setPqTr]=useState('');
  const[bilty,setBilty]=useState(purchase.bilty||'');
  const[lines,setLines]=useState((purchase.items||[]).map((it,i)=>({id:'EL'+i,itemId:it.itemId||'',itemName:it.itemName||'',supplierName:it.supplierName||it.itemName||'',customerName:it.customerName||it.itemName||'',qty:it.qty||0,rate:it.rate||0,freightPerPeti:it.freightPerPeti||0,peti:it.peti||1})));
  const[extraCharges,setExtraCharges]=useState((purchase.extraCharges||[]).map(c=>({...c})));
  const addExtraCharge=()=>setExtraCharges(p=>[...p,{id:uid('EC'),name:'',amount:''}]);
  const editExtraCharge=(i,k,v)=>setExtraCharges(p=>p.map((c,j)=>j!==i?c:{...c,[k]:v}));
  const removeExtraCharge=i=>setExtraCharges(p=>p.filter((_,j)=>j!==i));
  const extraChargesTotal=useMemo(()=>extraCharges.reduce((s,c)=>s+(Number(c.amount)||0),0),[extraCharges]);
  const extraChargeNames=useMemo(()=>{
    const seen=new Map();
    for(const p of state.purchases) for(const c of (p.extraCharges||[])) if(c.name) seen.set(c.name.toLowerCase(),c.name);
    return [...seen.values()];
  },[state.purchases.length]);
  const[step,setStep]=useState('item');
  const[input,setInput]=useState('');
  const[si,setSi]=useState(0);
  const[draft,setDraft]=useState({itemId:'',iName:'',sName:'',peti:1,qty:'',rate:'',freightPerPeti:''});
  const{toast,TC}=useToast();
  const supps=useMemo(()=>state.parties.filter(isSupplierParty),[state.parties.length]);
  const selParty=useMemo(()=>supps.find(p=>p.id===partyId),[supps,partyId]);
  const psugg=useMemo(()=>pq.length<1?[]:supps.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,6),[supps,pq]);
  const transporters=useMemo(()=>state.parties.filter(p=>p.type==='transporter'),[state.parties.length]);
  const selTr=useMemo(()=>transporters.find(p=>p.id===transporterId),[transporters,transporterId]);
  const psuggTr=useMemo(()=>pqTr.length<1?[]:transporters.filter(p=>p.name.toLowerCase().includes(pqTr.toLowerCase())).slice(0,6),[transporters,pqTr]);
  const total=useMemo(()=>lines.reduce((s,l)=>s+(Number(l.qty)||0)*(Number(l.rate)||0),0),[lines]);
  const freightAmount=useMemo(()=>Math.round(lines.reduce((s,l)=>s+((Number(l.qty)||0)/(l.peti||1))*(Number(l.freightPerPeti)||0),0)),[lines]);
  const totalPetis=useMemo(()=>lines.reduce((s,l)=>s+((Number(l.qty)||0)/(l.peti||1)),0),[lines]);
  useEffect(()=>{if(step!=='item'){setTimeout(()=>{const el=document.getElementById('edit-purch-step-input');if(el)el.focus();},30);}else{setTimeout(()=>{const el=document.getElementById('edit-purch-item-search');if(el)el.focus();},30);}},[step,draft.iName]);
  const isugg=useMemo(()=>{const q=input.trim().toLowerCase();if(!q||step!=='item')return[];const words=q.split(/[\s,]+/).filter(Boolean);return state.items.filter(it=>it.active!==false).map(it=>{const sn=(it.supplier||it.internal||'').toLowerCase();const hay=[sn,(it.internal||'').toLowerCase(),(it.cat||'').toLowerCase()].join(' ');let sc=0;for(const w of words){if(sn.includes(w))sc+=10;if(hay.includes(w))sc+=4;if(sn.startsWith(w))sc+=10;}if(sn.includes(q))sc+=15;return{it,sc};}).filter(x=>x.sc>0).sort((a,b)=>b.sc-a.sc).slice(0,8).map(x=>x.it);},[input,step]);
  const pickItem=it=>{const rate=selParty?getBestPurchRate(selParty.name,it.id,it.purch):it.purch;setDraft({itemId:it.id,iName:it.internal||it.name||'',sName:it.supplier||it.internal||'',peti:it.peti,qty:'',rate,freightPerPeti:''});setStep('qty');setInput('');setSi(0);};
  const commit=()=>{const qty=parseQty(draft.qty,draft.peti);if(isNaN(qty)||qty<=0)return toast('Invalid qty','error');setLines(p=>[...p,{id:uid('EL'),itemId:draft.itemId,itemName:draft.iName,supplierName:draft.sName,customerName:draft.sName,qty,rate:Number(draft.rate)||0,freightPerPeti:Number(draft.freightPerPeti)||0,peti:draft.peti}]);setDraft({itemId:'',iName:'',sName:'',peti:1,qty:'',rate:'',freightPerPeti:''});setStep('item');setInput('');setSi(0);setTimeout(()=>document.getElementById('edit-purch-item-search')?.focus(),30);};
  const onKey=e=>{if(step==='item'){if(e.key==='ArrowDown'){e.preventDefault();setSi(i=>Math.min(i+1,(isugg.length||1)-1));}if(e.key==='ArrowUp'){e.preventDefault();setSi(i=>Math.max(i-1,0));}if(e.key==='Enter'&&isugg.length){e.preventDefault();pickItem(isugg[si]||isugg[0]);}if(e.key==='Escape'){setInput('');setSi(0);}}else if(step==='qty'){if(e.key==='Enter'){e.preventDefault();if(!draft.qty)return;const q=parseQty(draft.qty,draft.peti);if(isNaN(q))return toast('Invalid qty','error');setDraft(d=>({...d,qty:String(q)}));setStep('rate');}if(e.key==='Escape'){setStep('item');setInput('');}}else if(step==='rate'){if(e.key==='Enter'){e.preventDefault();commit();}if(e.key==='Escape'){setStep('qty');}}};
  const editLine=(i,k,v)=>setLines(p=>p.map((l,j)=>j!==i?l:{...l,[k]:Number(v)||0}));
  const doSave=()=>{
    if(!lines.length)return toast('Add at least one item','error');
    const allItems=lines.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.customerName,supplierName:l.supplierName,qty:l.qty,rate:l.rate,amount:l.qty*l.rate,peti:l.peti||1,freightPerPeti:Number(l.freightPerPeti)||0,freightAmount:(l.qty/(l.peti||1))*(Number(l.freightPerPeti)||0)}));
    const extraChargesClean=extraCharges.filter(c=>c.name.trim()&&Number(c.amount)>0).map(c=>({id:c.id,name:c.name.trim(),amount:Number(c.amount)||0}));
    const extraChargesTotalSaved=extraChargesClean.reduce((s,c)=>s+c.amount,0);
    const updated={...purchase,bookedDate,date:bookedDate,receivedDate:receivedDate||null,partyId,partyName:selParty?.name||purchase.partyName,
      transporterId:selTr?.id||undefined,transporterName:selTr?.name||undefined,bilty,
      extraCharges:extraChargesClean,extraChargesTotal:extraChargesTotalSaved,
      items:allItems,total,freightAmount,totalPetis,updatedAt:new Date().toISOString()};
    state.purchases=state.purchases.map(p=>p.id===purchase.id?updated:p);save.purchases();

    const wasReceived=!!purchase.receivedDate, willBeReceived=!!receivedDate;
    if(wasReceived&&willBeReceived){
      const oldQty={},newQty={};
      (purchase.items||[]).forEach(l=>{oldQty[l.itemId]=(oldQty[l.itemId]||0)+l.qty;});
      lines.forEach(l=>{newQty[l.itemId]=(newQty[l.itemId]||0)+l.qty;});
      const ids=new Set([...Object.keys(oldQty),...Object.keys(newQty)]);
      ids.forEach(id=>{const delta=(newQty[id]||0)-(oldQty[id]||0); if(delta)adjustStock(id,delta);});
    }else if(!wasReceived&&willBeReceived){
      lines.forEach(l=>adjustStock(l.itemId,l.qty));
    }else if(wasReceived&&!willBeReceived){
      (purchase.items||[]).forEach(l=>adjustStock(l.itemId,-l.qty));
    }

    // Freight charge record against the transporter is derived state — drop the
    // old one and recreate from scratch rather than trying to patch it in place.
    state.freightCharges=state.freightCharges.filter(f=>f.purchaseId!==purchase.id);
    if(selTr&&freightAmount>0){
      const frt={id:uid('FRT'),date:bookedDate,transporterId:selTr.id,transporterName:selTr.name,purchaseId:purchase.id,
        totalPetis,ratePerPeti:totalPetis>0?freightAmount/totalPetis:0,amount:freightAmount,notes:'Freight for purchase '+purchase.id+(bilty?' · LR '+bilty:''),createdAt:new Date().toISOString()};
      state.freightCharges=[frt,...state.freightCharges];
    }
    save.freightCharges();

    toast('Purchase updated ✓');onSaved?.();onClose();
  };
  const SC={item:C.blue,qty:C.green,rate:C.amber};const SL={item:'Type item name to add…',qty:'Qty or "1 peti"',rate:'Rate ₹/pc'};
  return <Modal title={'Edit Purchase — '+(purchase.partyName||'?')} onClose={onClose} width={700}>
    <TC/>
    <Grid2>
      <Inp label="Booked Date" value={bookedDate} onChange={setBookedDate} type="date" required/>
      <Inp label="Received Date" value={receivedDate} onChange={setReceivedDate} type="date" hint="Blank = not received yet"/>
      <div style={{gridColumn:'1/-1'}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Supplier</label>
        {selParty
          ?<div style={{display:'flex',alignItems:'center',gap:10,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,color:C.txt}}>{selParty.name}</span>
            <Btn onClick={()=>{setPartyId('');setPq('');}} variant="ghost" size="sm">Change</Btn>
          </div>
          :<div style={{position:'relative'}}>
            <input value={pq} autoComplete="off" onChange={e=>setPq(e.target.value)} placeholder="Type supplier name…"
              style={{width:'100%',padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {psugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
              {psugg.map(p=><div key={p.id} onMouseDown={()=>{setPartyId(p.id);setPq('');}} style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}} onMouseEnter={e=>e.currentTarget.style.background='#F9FAFB'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                <span style={{fontWeight:600,color:C.txt}}>{p.name}</span></div>)}
            </div>}
          </div>}
      </div>
      <div style={{position:'relative'}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Transporter</label>
        {selTr
          ?<div style={{display:'flex',alignItems:'center',gap:8,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,color:C.txt,fontSize:13}}>{selTr.name}</span>
            <Btn onClick={()=>{setTransporterId('');setPqTr('');}} variant="ghost" size="sm">Change</Btn>
          </div>
          :<div style={{position:'relative'}}>
            <input value={pqTr} autoComplete="off" onChange={e=>setPqTr(e.target.value)} placeholder="Type transporter…"
              style={{width:'100%',padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {psuggTr.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
              {psuggTr.map(p=><div key={p.id} onMouseDown={()=>{setTransporterId(p.id);setPqTr('');}} style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}}><span style={{fontWeight:600,color:C.txt}}>{p.name}</span></div>)}
            </div>}
          </div>}
      </div>
      <Inp label="Bilty / LR" value={bilty} onChange={setBilty} placeholder="LR number" autoComplete="off"/>
    </Grid2>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',margin:'14px 0'}}>
      <div style={{padding:'10px 14px',background:SC[step]+'18',borderBottom:`1px solid ${C.bdr}`,position:'relative'}}>
        <div style={{display:'flex',gap:8,alignItems:'center'}}>
          {step!=='item'&&<span style={{fontSize:12,fontWeight:600,color:C.txt,whiteSpace:'nowrap',maxWidth:130,overflow:'hidden',textOverflow:'ellipsis'}}>{step==='rate'?`${draft.sName} × ${draft.qty}pc`:draft.sName}</span>}
          <input id={step==='item'?'edit-purch-item-search':'edit-purch-step-input'} key={step+draft.iName} autoComplete="off"
            value={step==='item'?input:step==='qty'?draft.qty:String(draft.rate||'')}
            onChange={e=>{const v=e.target.value;if(step==='item'){setInput(v);setSi(0);}else if(step==='qty')setDraft(d=>({...d,qty:v}));else setDraft(d=>({...d,rate:v}));}}
            onKeyDown={onKey} placeholder={SL[step]}
            style={{flex:1,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${SC[step]}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit'}}/>
          {step!=='item'&&<><Btn onClick={commit} size="sm" variant="success">Add ↵</Btn><Btn onClick={()=>{setStep('item');setInput('');}} size="sm" variant="ghost">✕</Btn></>}
        </div>
        {step==='item'&&isugg.length>0&&<div style={{position:'absolute',top:'calc(100% - 2px)',left:14,right:14,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 9px 9px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden',maxHeight:180,display:'flex',flexDirection:'column'}}>
          <div style={{overflowY:'auto',flex:1}}>
            {isugg.map((it,i)=><div key={it.id} id={'esugg-purch-'+i} onMouseDown={()=>{setSi(i);pickItem(it);}} onMouseEnter={()=>setSi(i)}
              style={{display:'flex',alignItems:'center',padding:'8px 14px',cursor:'pointer',background:i===si?C.blueSoft:'transparent',borderBottom:i<isugg.length-1?`1px solid ${C.bdr}`:'none'}}>
              <div style={{flex:1}}><span style={{fontWeight:600,color:C.txt,fontSize:13}}>{it.supplier||it.internal}</span><span style={{fontSize:11,color:C.sub,marginLeft:6}}>{it.cat}</span></div>
              <span style={{fontSize:13,fontWeight:700,color:C.blue}}>₹{selParty?getBestPurchRate(selParty.name,it.id,it.purch):it.purch}/pc</span>
            </div>)}
          </div>
        </div>}
      </div>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>{['#','Item','Qty','Rate ₹','Freight ₹/p','Amount',''].map((h,i)=><th key={i} style={{padding:'7px 12px',textAlign:i>1&&i<6?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}</tr></thead>
        <tbody>
          {!lines.length&&<tr><td colSpan={7} style={{padding:'20px',textAlign:'center',color:C.muted}}>No items</td></tr>}
          {lines.map((l,i)=><tr key={l.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'7px 12px',color:C.muted,fontSize:11}}>{i+1}</td>
            <td style={{padding:'7px 12px',fontWeight:600,color:C.txt}}>{l.supplierName||l.itemName}</td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.qty} onChange={e=>editLine(i,'qty',e.target.value)} type="number" style={{width:60,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.rate} onChange={e=>editLine(i,'rate',e.target.value)} type="number" style={{width:75,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right'}}><input value={l.freightPerPeti||''} onChange={e=>editLine(i,'freightPerPeti',e.target.value)} type="number" placeholder="0" style={{width:70,padding:'3px 7px',borderRadius:5,border:`1px solid ${C.bdr}`,fontSize:12,textAlign:'right',outline:'none',fontFamily:'inherit'}}/></td>
            <td style={{padding:'7px 12px',textAlign:'right',fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(l.qty*l.rate)}</td>
            <td style={{padding:'7px 12px',textAlign:'center'}}><button onClick={()=>setLines(p=>p.filter((_,j)=>j!==i))} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:15}}>×</button></td>
          </tr>)}
        </tbody>
        {lines.length>0&&<tfoot><tr style={{background:'#F6F8FA'}}><td colSpan={5} style={{padding:'9px 12px',fontWeight:700,textAlign:'right',color:C.txt}}>TOTAL</td><td style={{padding:'9px 12px',textAlign:'right',fontSize:16,fontWeight:800,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(total)}</td><td/></tr></tfoot>}
      </table>
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'12px 16px',marginBottom:14}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:extraCharges.length?8:0}}>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5}}>Extra Charges <span style={{fontWeight:500,color:C.muted,textTransform:'none'}}>(loading, octroi, packing…)</span></label>
        <Btn onClick={addExtraCharge} variant="ghost" size="sm">+ Add Charge</Btn>
      </div>
      {extraCharges.map((c,i)=><div key={c.id} style={{display:'flex',gap:8,alignItems:'center',marginBottom:6}}>
        <input value={c.name} onChange={e=>editExtraCharge(i,'name',e.target.value)} list="extra-charge-names-edit" placeholder="Charge name — e.g. Loading"
          style={{flex:1,padding:'7px 10px',borderRadius:7,border:`1px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit'}}/>
        <input value={c.amount} onChange={e=>editExtraCharge(i,'amount',e.target.value)} type="number" placeholder="Amount"
          style={{width:110,padding:'7px 10px',borderRadius:7,border:`1px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',textAlign:'right'}}/>
        <button onClick={()=>removeExtraCharge(i)} style={{background:'none',border:'none',cursor:'pointer',color:C.muted,fontSize:16}}>×</button>
      </div>)}
      <datalist id="extra-charge-names-edit">{extraChargeNames.map(n=><option key={n} value={n}/>)}</datalist>
      {extraChargesTotal>0&&<div style={{fontSize:12,color:C.sub,textAlign:'right'}}>Extra charges total: <b style={{color:C.txt}}>{fmt(extraChargesTotal)}</b></div>}
    </div>
    {(freightAmount>0||extraChargesTotal>0)&&<div style={{fontSize:12,color:C.sub,marginBottom:14,textAlign:'right'}}>Goods {fmt(total)}{extraChargesTotal>0?' + Charges '+fmt(extraChargesTotal):''}{freightAmount>0?' + Freight '+fmt(freightAmount):''} = <b style={{color:C.txt}}>{fmt(total+extraChargesTotal+freightAmount)}</b></div>}
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <button onClick={()=>{if(!requireOwner(toast))return;if(window.confirm('Delete this purchase?')){
          if(purchase.receivedDate)(purchase.items||[]).forEach(l=>adjustStock(l.itemId,-l.qty));
          state.purchases=state.purchases.filter(p=>p.id!==purchase.id);save.purchases();
          state.freightCharges=state.freightCharges.filter(f=>f.purchaseId!==purchase.id);save.freightCharges();
          const linkedTxn=state.txns.find(t=>t.purchaseId===purchase.id);
          if(linkedTxn){state.txns=state.txns.filter(t=>t.id!==linkedTxn.id);save.txns();}
          state.supplierPayments=state.supplierPayments.filter(sp=>sp.purchaseId!==purchase.id);save.supplierPayments();
          onSaved?.();onClose();toast('Deleted');
        }}} style={{padding:'7px 14px',borderRadius:7,border:`1px solid ${C.red}`,background:C.redSoft,color:C.red,cursor:'pointer',fontSize:12,fontWeight:600,fontFamily:'inherit'}}>🗑 Delete</button>
      <div style={{display:'flex',gap:8}}>
        <Btn onClick={onClose} variant="secondary">Cancel</Btn>
        <Btn onClick={doSave} disabled={!lines.length} icon="💾">Save Changes</Btn>
      </div>
    </div>
  </Modal>;
}

// ── PURCHASE RETURN MODAL ──────────────────────────────────────────────────────
function PurchaseReturnModal({purchase,onClose,onSaved}){
  const normItem=(it,i)=>Array.isArray(it)
    ?{id:'RL'+i,itemId:'',itemName:it[0]||'',supplierName:it[0]||'',qty:Number(it[1])||0,rate:Number(it[2])||0,returnQty:Number(it[1])||0,returning:true}
    :{id:'RL'+i,itemId:it.itemId||'',itemName:it.supplierName||it.itemName||'',supplierName:it.supplierName||it.itemName||'',qty:Number(it.qty)||0,rate:Number(it.rate)||0,returnQty:Number(it.qty)||0,returning:true};
  const initLines=(purchase?.items||[]).map(normItem);
  const[returnLines,setReturnLines]=useState(initLines);
  const[date,setDate]=useState(today());
  const[reason,setReason]=useState('');
  const[party,setParty]=useState(state.parties.find(p=>p.id===purchase?.partyId)||null);
  const[pq,setPq]=useState('');
  const[selInv,setSelInv]=useState(null);
  const{toast,TC}=useToast();
  const supps=useMemo(()=>state.parties.filter(isSupplierParty),[state.parties.length]);
  const psugg=useMemo(()=>pq.length<1?[]:supps.filter(p=>p.name.toLowerCase().includes(pq.toLowerCase())).slice(0,6),[supps,pq]);
  const partyHistory=useMemo(()=>{if(!party)return[];const hist=SUPPLIER_HISTORY[party.name]||{};return(hist.s||[]).map((s,i)=>({idx:i,date:s[0],total:s[1],items:s[2]||[]}));},[party]);
  const loadInvoice=inv=>{setSelInv(inv);setReturnLines(inv.items.map((x,i)=>({id:'RL'+i,itemId:'',itemName:Array.isArray(x)?x[0]:x,supplierName:Array.isArray(x)?x[0]:x,qty:Array.isArray(x)?x[1]:1,rate:Array.isArray(x)?x[2]:0,returnQty:Array.isArray(x)?x[1]:1,returning:true})));};
  const selected=returnLines.filter(l=>l.returning&&Number(l.returnQty)>0);
  const returnAmt=selected.reduce((s,l)=>s+(Number(l.returnQty)||0)*(Number(l.rate)||0),0);
  const doSave=()=>{
    if(!party)return toast('Select a supplier','error');
    if(!selected.length)return toast('Select at least one item','error');
    if(!date)return toast('Enter the date','error');
    const ret={id:uid('PUR'),type:'return',date,bookedDate:date,receivedDate:date,partyId:party.id,partyName:party.name,refPurchaseId:purchase?.id||null,reason,
      items:selected.map(l=>({itemId:l.itemId,itemName:l.itemName,customerName:l.supplierName||l.itemName,supplierName:l.supplierName||l.itemName,qty:-(Number(l.returnQty)||0),rate:Number(l.rate)||0,amount:-(Number(l.returnQty)||0)*(Number(l.rate)||0)})),
      total:-returnAmt,createdAt:new Date().toISOString()};
    state.purchases=[ret,...state.purchases];save.purchases();
    selected.forEach(l=>adjustStock(l.itemId,-(Number(l.returnQty)||0)));
    toast('Return recorded — '+fmt(returnAmt)+' debited');
    onSaved?.();onClose();
  };
  return <Modal title="Record Purchase Return" onClose={onClose} width={560}>
    <TC/>
    {purchase&&<div style={{background:C.blueSoft,borderRadius:8,padding:'10px 14px',marginBottom:16,border:`1px solid ${C.blue}20`,fontSize:12}}>
      <span style={{color:C.sub}}>Returning against: </span><span style={{fontWeight:700,color:C.txt}}>{purchase.partyName}</span><span style={{color:C.sub,marginLeft:8}}>{fmtD(purchase.date)} · {fmt(purchase.total)}</span>
    </div>}
    <Grid2>
      <Inp label="Return Date" value={date} onChange={setDate} type="date" required/>
      <div>
        <label style={{fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>Supplier</label>
        {party
          ?<div style={{display:'flex',alignItems:'center',gap:8,padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.blue}`,background:C.blueSoft}}>
            <span style={{fontWeight:700,flex:1,color:C.txt,fontSize:13}}>{party.name}</span>
            <Btn onClick={()=>{setParty(null);setPq('');setReturnLines([]);}} variant="ghost" size="sm">Change</Btn>
          </div>
          :<div style={{position:'relative'}}>
            <input value={pq} autoComplete="off" onChange={e=>setPq(e.target.value)} placeholder="Type supplier…"
              style={{width:'100%',padding:'7px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,color:C.txt,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}
              onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
            {psugg.length>0&&<div style={{position:'absolute',top:'100%',left:0,right:0,background:C.surf,border:`1px solid ${C.bdr}`,borderRadius:'0 0 8px 8px',zIndex:100,boxShadow:'0 8px 24px rgba(0,0,0,0.12)',overflow:'hidden'}}>
              {psugg.map(p=><div key={p.id} onMouseDown={()=>{setParty(p);setPq('');}} style={{padding:'9px 14px',cursor:'pointer',fontSize:13,borderBottom:`1px solid ${C.bdr}`}} onMouseEnter={e=>e.currentTarget.style.background='#F9FAFB'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}><span style={{fontWeight:600,color:C.txt}}>{p.name}</span></div>)}
            </div>}
          </div>}
      </div>
      <div style={{gridColumn:'1/-1'}}><Inp label="Reason (optional)" value={reason} onChange={setReason} placeholder="e.g. Damaged, Wrong item"/></div>
    </Grid2>
    {party&&partyHistory.length>0&&!purchase&&<div style={{marginBottom:14}}>
      <div style={{fontSize:12,fontWeight:700,color:C.txt,marginBottom:8}}>Select Purchase to Return Against</div>
      <div style={{maxHeight:160,overflowY:'auto',borderRadius:8,border:`1px solid ${C.bdr}`}}>
        {partyHistory.map((inv,i)=><div key={i} onClick={()=>loadInvoice(inv)}
          style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'9px 14px',cursor:'pointer',borderBottom:i<partyHistory.length-1?`1px solid ${C.bdr}`:'none',background:selInv?.idx===inv.idx?C.blueSoft:'transparent'}}
          onMouseEnter={e=>e.currentTarget.style.background=C.blueSoft} onMouseLeave={e=>e.currentTarget.style.background=selInv?.idx===inv.idx?C.blueSoft:'transparent'}>
          <div><span style={{fontWeight:600,color:C.txt,fontSize:13}}>{fmtD(inv.date)}</span><span style={{fontSize:11,color:C.sub,marginLeft:10}}>{inv.items.slice(0,2).map(x=>Array.isArray(x)?x[0]:x).join(', ')}{inv.items.length>2?` +${inv.items.length-2} more`:''}</span></div>
          <span style={{fontWeight:700,color:C.blue,fontVariantNumeric:'tabular-nums'}}>{fmt(inv.total)}</span>
        </div>)}
      </div>
      {selInv&&<div style={{fontSize:11,color:C.green,marginTop:6,fontWeight:600}}>✓ Items loaded from {fmtD(selInv.date)} — adjust quantities below</div>}
    </div>}
    <div style={{margin:'14px 0 4px',fontSize:12,fontWeight:700,color:C.txt}}>Items to Return</div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:16}}>
      {!returnLines.length&&<div style={{padding:20,textAlign:'center',color:C.muted,fontSize:13}}>{party?'Select a purchase above to load items':'Select a supplier first'}</div>}
      {returnLines.map((l,i)=><div key={l.id} style={{display:'flex',alignItems:'center',gap:10,padding:'10px 14px',borderBottom:i<returnLines.length-1?`1px solid ${C.bdr}`:'none',opacity:l.returning?1:.6}}>
        <input type="checkbox" checked={l.returning} onChange={e=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,returning:e.target.checked}))} style={{cursor:'pointer',width:15,height:15,flexShrink:0}}/>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontWeight:600,color:C.txt,fontSize:13,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{l.supplierName||l.itemName}</div>
          <div style={{fontSize:11,color:C.sub}}>Original: {l.qty} pcs @ {fmt(l.rate)}</div>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:6,flexShrink:0}}>
          <span style={{fontSize:11,color:C.sub}}>Return qty:</span>
          <input value={l.returnQty} onChange={e=>setReturnLines(p=>p.map((x,j)=>j!==i?x:{...x,returnQty:Number(e.target.value)||0}))} type="number" disabled={!l.returning} min={0} max={l.qty}
            style={{width:65,padding:'4px 8px',borderRadius:6,border:`1.5px solid ${l.returning?C.bdr:'transparent'}`,fontSize:12,textAlign:'center',outline:'none',fontFamily:'inherit'}}/>
          <span style={{fontSize:13,fontWeight:700,color:C.red,minWidth:70,textAlign:'right',fontVariantNumeric:'tabular-nums'}}>{l.returning&&Number(l.returnQty)>0?fmt(Number(l.returnQty)*Number(l.rate)):''}</span>
        </div>
      </div>)}
    </div>
    {returnAmt>0&&<div style={{background:C.redSoft,borderRadius:8,border:`1px solid ${C.red}30`,padding:'12px 16px',marginBottom:16,display:'flex',justifyContent:'space-between',alignItems:'center'}}>
      <div><div style={{fontSize:12,color:C.sub}}>Return Amount</div><div style={{fontSize:22,fontWeight:800,color:C.red,fontVariantNumeric:'tabular-nums'}}>{fmt(returnAmt)}</div></div>
      <div style={{fontSize:12,color:C.sub,textAlign:'right'}}><div>{selected.length} items · {selected.reduce((s,l)=>s+Number(l.returnQty),0)} pcs</div><div style={{marginTop:2}}>Will reduce payable by {fmt(returnAmt)}</div></div>
    </div>}
    <div style={{display:'flex',justifyContent:'flex-end',gap:8}}>
      <Btn onClick={onClose} variant="secondary">Cancel</Btn>
      <Btn onClick={doSave} disabled={!selected.length||returnAmt===0||!party} variant="danger">Record Return · −{fmt(returnAmt)}</Btn>
    </div>
  </Modal>;
}

function PurchLog() {
  const[search,setSearch]=useState('');
  const[dateFrom,setDateFrom]=useState('');
  const[dateTo,setDateTo]=useState('');
  const[page,setPage]=useState(0);
  const[_fvPL,_setFvPL]=useState(0); const forceUpdate=()=>_setFvPL(v=>v+1);
  const{toast,TC}=useToast();
  const[ledgerParty,setLedgerParty]=useState(null);
  const[viewPurchase,setViewPurchase]=useState(null);
  const[editPurchase,setEditPurchase]=useState(null);
  const[retPurchase,setRetPurchase]=useState(false);
  const PAGE=50;

  const markReceived=id=>{
    const p=state.purchases.find(x=>x.id===id);
    if(!p||p.receivedDate)return;
    markPurchaseReceived(id);
    forceUpdate();
    toast('Marked received — stock updated ✓');
  };

  // Historical (raw Excel Purchase sheet, via SUPPLIER_HISTORY) + new ERP purchases
  const allPurchases=useMemo(()=>{
    const rows=[];
    for(const[vendor,hist] of Object.entries(SUPPLIER_HISTORY)){
      for(const s of (hist.s||[])){
        rows.push({d:s[0],receivedDate:s[0],party:vendor,total:s[1],items:s[2]||[]});
      }
    }
    for(const p of state.purchases){
      // p.extraChargesTotal (loading/packing/octroi etc. billed by the same
      // supplier) is owed to this same party just like the goods themselves —
      // same treatment as getSupplierBal — so it's rolled into the amount
      // shown here, not silently dropped.
      rows.push({d:p.bookedDate||p.date,receivedDate:p.receivedDate||null,party:p.partyName,total:p.total+(p.extraChargesTotal||0),items:(p.items||[]).map(x=>([x.supplierName||x.customerName||x.itemName,x.qty,x.rate])),isNew:true,isReturn:p.total<0,id:p.id});
    }
    return rows.sort((a,b)=>b.d.localeCompare(a.d));
  },[state.purchases.length,_fvPL]);

  const filtered=useMemo(()=>allPurchases.filter(r=>
    (!search||r.party.toLowerCase().includes(search.toLowerCase())||r.items.some(x=>(x[0]||'').toLowerCase().includes(search.toLowerCase())))&&
    (!dateFrom||r.d>=dateFrom)&&(!dateTo||r.d<=dateTo)
  ),[allPurchases,search,dateFrom,dateTo]);

  const pageData=filtered.slice(page*PAGE,(page+1)*PAGE);
  const totalAmt=filtered.reduce((s,r)=>s+r.total,0);
  const totalPages=Math.ceil(filtered.length/PAGE);

  const viewRow=r=>{
    if(r.isNew){
      const found=state.purchases.find(x=>x.id===r.id);
      if(found)setViewPurchase(found);
    }else{
      const p=state.parties.find(pp=>pp.name===r.party);
      setViewPurchase({id:null,date:r.d,bookedDate:r.d,receivedDate:r.receivedDate||null,partyId:p?.id,partyName:r.party,total:r.total,
        items:(r.items||[]).map(x=>({itemId:null,itemName:x[0],customerName:x[0],supplierName:x[0],qty:x[1],rate:x[2],amount:x[1]*x[2]})),freightAmount:0});
    }
  };

  return <div>
    <TC/>
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    {viewPurchase&&<PurchaseViewModal purchase={viewPurchase} onClose={()=>setViewPurchase(null)}/>}
    {editPurchase&&<EditPurchaseModal purchase={editPurchase} onClose={()=>setEditPurchase(null)} onSaved={forceUpdate}/>}
    {retPurchase!==false&&<PurchaseReturnModal purchase={retPurchase||null} onClose={()=>setRetPurchase(false)} onSaved={forceUpdate}/>}
    <SectionHead title="Purchases" sub={`${filtered.filter(r=>!r.isReturn).length} entries · ${fmtL(filtered.filter(r=>!r.isReturn).reduce((s,r)=>s+r.total,0))}${filtered.filter(r=>r.isReturn).length>0?' · '+filtered.filter(r=>r.isReturn).length+' returns −'+fmtL(Math.abs(filtered.filter(r=>r.isReturn).reduce((s,r)=>s+r.total,0))):''}`}
      action={<Btn onClick={()=>setRetPurchase(null)} variant='danger' size='sm'>+ New Return</Btn>}/>
    <PurchaseEntry onSaved={forceUpdate}/>
    <div style={{display:'flex',gap:10,marginBottom:14,flexWrap:'wrap'}}>
      <input value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}} placeholder="Search supplier or item…"
        style={{flex:1,minWidth:200,padding:'8px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}
        onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
      <input type="date" value={dateFrom} onChange={e=>{setDateFrom(e.target.value);setPage(0);}}
        style={{padding:'8px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      <input type="date" value={dateTo} onChange={e=>{setDateTo(e.target.value);setPage(0);}}
        style={{padding:'8px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit'}}/>
      {(search||dateFrom||dateTo)&&<Btn onClick={()=>{setSearch('');setDateFrom('');setDateTo('');setPage(0);}} variant="secondary" size="sm">Clear</Btn>}
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Booked','Received','Supplier','Item / Model','Amount',''].map((h,i)=><th key={i} style={{padding:'9px 14px',textAlign:i===4?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {pageData.length===0&&<tr><td colSpan={6} style={{padding:'40px',textAlign:'center',color:C.muted}}>No purchases recorded yet</td></tr>}
          {pageData.map((r,i)=><tr key={i} onClick={()=>viewRow(r)} style={{borderBottom:`1px solid ${C.bdr}`,cursor:'pointer',background:r.isReturn?C.redSoft:r.isNew?C.blueSoft:'transparent'}}
            onMouseEnter={e=>e.currentTarget.style.background=r.isReturn?C.redSoft:r.isNew?C.blueSoft:'#F9FAFB'}
            onMouseLeave={e=>e.currentTarget.style.background=r.isReturn?C.redSoft:r.isNew?C.blueSoft:'transparent'}>
            <td style={{padding:'9px 14px',whiteSpace:'nowrap',color:C.sub}}>{fmtD(r.d)}{r.isNew&&<span style={{fontSize:10,color:C.blue,fontWeight:700,marginLeft:5}}>NEW</span>}</td>
            <td style={{padding:'9px 14px',whiteSpace:'nowrap'}}>{r.receivedDate?<span style={{color:C.sub}}>{fmtD(r.receivedDate)}</span>:<Badge v="Pending" color="amber"/>}</td>
            <td style={{padding:'9px 14px',fontWeight:600,color:C.txt,maxWidth:200,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
              <span onClick={e=>{e.stopPropagation();const p=state.parties.find(pp=>pp.name===r.party);if(p)setLedgerParty(p);}}
                style={{cursor:'pointer',color:C.blue,textDecoration:'underline',textDecorationStyle:'dotted'}}>{r.party}</span>
            </td>
            <td style={{padding:'9px 14px',fontSize:12,color:C.sub}}>
              {r.items.length>0?r.items.slice(0,2).map((x,j)=><span key={j} style={{display:'block'}}>{x[0]} ×{x[1]} @₹{x[2]}</span>):'—'}
              {r.items.length>2&&<span style={{color:C.muted,fontSize:11}}>+{r.items.length-2} more</span>}
            </td>
            <td style={{padding:'9px 14px',textAlign:'right',fontWeight:700,color:r.isReturn?C.red:C.blue,fontVariantNumeric:'tabular-nums'}}>{r.isReturn&&'−'}{fmt(Math.abs(r.total))}</td>
            <td style={{padding:'9px 14px',textAlign:'center'}}>
              <div style={{display:'flex',gap:5,justifyContent:'center'}}>
                {r.isNew&&!r.receivedDate&&!r.isReturn&&<Btn onClick={e=>{e.stopPropagation();markReceived(r.id);}} size="sm" variant="success">Mark Received</Btn>}
                <IconBtn title="View purchase" color={C.blue} bg={C.blueSoft} onClick={e=>{e.stopPropagation();viewRow(r);}}>👁</IconBtn>
                {r.isNew&&<IconBtn title="Edit" color={C.sub} bg={C.surf}
                  onClick={e=>{e.stopPropagation();if(!requireOwner(toast))return;const found=state.purchases.find(x=>x.id===r.id);if(found)setEditPurchase(found);}}>✎</IconBtn>}
                {!r.isReturn&&<IconBtn title="Record return" color={C.red} bg={C.redSoft}
                  onClick={e=>{e.stopPropagation();
                    if(r.isNew){const found=state.purchases.find(x=>x.id===r.id);setRetPurchase(found||null);}
                    else setRetPurchase({partyName:r.party,partyId:state.parties.find(p=>p.name===r.party)?.id||'',date:r.d,total:r.total,items:r.items||[]});
                  }}>↩</IconBtn>}
                {r.isNew&&<IconBtn title="Delete" color={C.red} bg={C.redSoft}
                  onClick={e=>{e.stopPropagation();
                    if(!requireOwner(toast))return;
                    if(!window.confirm('Delete this purchase?'))return;
                    const found=state.purchases.find(x=>x.id===r.id);
                    if(found){
                      if(found.receivedDate)(found.items||[]).forEach(l=>adjustStock(l.itemId,-l.qty));
                      state.purchases=state.purchases.filter(x=>x.id!==found.id);save.purchases();
                      state.freightCharges=state.freightCharges.filter(f=>f.purchaseId!==found.id);save.freightCharges();
                      const linkedTxn=state.txns.find(t=>t.purchaseId===found.id);
                      if(linkedTxn){state.txns=state.txns.filter(t=>t.id!==linkedTxn.id);save.txns();}
                      state.supplierPayments=state.supplierPayments.filter(sp=>sp.purchaseId!==found.id);save.supplierPayments();
                      forceUpdate();toast('Deleted');
                    }
                  }}>🗑</IconBtn>}
              </div>
            </td>
          </tr>)}
        </tbody>
        <tfoot><tr style={{background:'#F6F8FA'}}>
          <td colSpan={4} style={{padding:'9px 14px',fontWeight:700,textAlign:'right',color:C.txt}}>Total</td>
          <td style={{padding:'9px 14px',textAlign:'right',fontWeight:800,color:C.blue}}>{fmt(totalAmt)}</td>
          <td/>
        </tr></tfoot>
      </table>
    </div>
    {totalPages>1&&<div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:14}}>
      <Btn onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} variant="secondary" size="sm">← Prev</Btn>
      <span style={{fontSize:12,color:C.sub}}>Page {page+1} of {totalPages}</span>
      <Btn onClick={()=>setPage(p=>Math.min(totalPages-1,p+1))} disabled={page>=totalPages-1} variant="secondary" size="sm">Next →</Btn>
    </div>}
  </div>;
}

// ── BACKUP & RESTORE ─────────────────────────────────────────────────────────
// Backs up/restores every key `save` knows how to persist, rather than a
// hand-picked list — the old hand-picked list predated most of the app's
// data model (items, purchases, supplierPayments, freightCharges, orders,
// customCategories, categoryTags, cityTransport, dispatchPhone,
// itemCustomerNames, cityOrder, repairExpenses were all added later) and
// silently left every one of them out of every backup, so restoring one
// would wipe out inventory, purchase history, custom categories and more.
// It also referenced `DB` directly without importing it, so Export crashed
// immediately with a ReferenceError before writing anything. Driving both
// backup and restore off Object.keys(save) means a future new piece of
// persisted state is automatically included without this file needing a
// matching update.
function BackupRestore() {
  const [restoring, setRestoring] = useState(false);
  const [status, setStatus]       = useState('');
  const [preview, setPreview]     = useState(null);   // parsed backup before confirming
  const { toast, TC } = useToast();
  const STATE_KEYS = Object.keys(save);

  // ── BACKUP ────────────────────────────────────────────────────────────────
  const doBackup = async () => {
    try {
      const payload = {};
      for (const k of STATE_KEYS) payload['data:'+k] = state[k];

      const backup = {
        _app:       'Upkaran ERP',
        _ver:       APP_VERSION,
        _date:      new Date().toISOString(),
        _parties:   state.parties.length,
        _items:     state.items.length,
        _sales:     state.sales.length,
        _purchases: state.purchases.length,
        _pmts:      state.payments.length,
        _fus:       state.followups.length,
        _phones:    Object.keys(state.phoneEdits).length,
        data:       payload,
      };

      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = 'upkaran-backup-' + today() + '.json';
      document.body.appendChild(a); a.click();
      document.body.removeChild(a); URL.revokeObjectURL(url);
      toast('Backup downloaded ✓');
    } catch (e) {
      toast('Backup failed: ' + e.message, 'error');
    }
  };

  // ── RESTORE ───────────────────────────────────────────────────────────────
  const onFileSelect = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        if (parsed._app !== 'Upkaran ERP') {
          toast('Not a valid Upkaran backup file', 'error');
          return;
        }
        setPreview(parsed);
      } catch {
        toast('Invalid JSON file', 'error');
      }
    };
    reader.readAsText(file);
    e.target.value = '';   // reset so same file can be re-selected
  };

  const doRestore = async () => {
    if (!preview) return;
    setRestoring(true); setStatus('Restoring…');
    try {
      const d = preview.data;
      for (const k of STATE_KEYS) {
        const key = 'data:'+k;
        if (d[key] === undefined) continue;
        state[k] = k === 'templates' ? {...DEFAULT_TEMPLATES, ...d[key]} : d[key];
        await save[k]();
      }
      if (d['data:parties'] === undefined) {
        // Old backups predate party persistence and have no parties key at
        // all — keep whatever's currently loaded and at least carry over
        // phone edits from the backup, rather than losing parties entirely.
        state.parties = state.parties.map(p => state.phoneEdits[p.id] !== undefined ? {...p, phone: state.phoneEdits[p.id]} : p);
        await save.parties();
      }
      setStatus('Restore complete ✓');
      setPreview(null);
      toast('Restored successfully — reloading…');
      setTimeout(() => window.location.reload(), 1500);
    } catch (e) {
      toast('Restore failed: ' + e.message, 'error');
      setRestoring(false); setStatus('');
    }
  };

  const fmtDate = iso => iso ? new Date(iso).toLocaleString('en-IN', {day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}) : '—';

  return (
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <TC/>
      <div style={{padding:'14px 20px',borderBottom:`1px solid ${C.bdr}`,background:'#F6F8FA'}}>
        <h3 style={{margin:0,fontSize:15,fontWeight:700,color:C.txt}}>Backup & Restore</h3>
        <p style={{margin:'4px 0 0',fontSize:12,color:C.sub}}>Export everything — parties, inventory, sales, purchases, payments, follow-ups and settings — to a JSON file. Restore from any previous backup.</p>
      </div>

      {/* Backup section */}
      <div style={{padding:'18px 20px',borderBottom:`1px solid ${C.bdr}`}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
          <div>
            <div style={{fontSize:13,fontWeight:600,color:C.txt,marginBottom:2}}>Download Backup</div>
            <div style={{fontSize:12,color:C.sub}}>
              {state.parties.length} parties · {state.items.length} items · {state.sales.length} sales · {state.purchases.length} purchases · {state.payments.length} payments · {state.followups.length} follow-ups
            </div>
          </div>
          <Btn onClick={doBackup} icon="⬇">Export JSON</Btn>
        </div>
      </div>

      {/* Restore section */}
      <div style={{padding:'18px 20px'}}>
        <div style={{fontSize:13,fontWeight:600,color:C.txt,marginBottom:8}}>Restore from Backup</div>

        {!preview
          ? <div>
              <div style={{fontSize:12,color:C.sub,marginBottom:12}}>
                Select a <code style={{background:'#F3F4F6',padding:'1px 5px',borderRadius:3,fontSize:11}}>upkaran-backup-*.json</code> file to restore. This will overwrite current data.
              </div>
              <label style={{display:'inline-flex',alignItems:'center',gap:8,padding:'8px 18px',borderRadius:7,
                border:`1.5px solid ${C.bdr}`,background:C.surf,cursor:'pointer',fontSize:13,fontWeight:600,color:C.txt}}>
                📂 Choose backup file
                <input type="file" accept=".json" onChange={onFileSelect} style={{display:'none'}}/>
              </label>
            </div>
          : <div style={{background:'#FEF9C3',borderRadius:8,border:`1.5px solid #FDE047`,padding:16}}>
              <div style={{fontWeight:700,color:'#713F12',fontSize:13,marginBottom:10}}>⚠ Review before restoring</div>
              <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:6,fontSize:12,marginBottom:14}}>
                {[
                  ['Backup date',    fmtDate(preview._date)],
                  ['App version',    preview._ver],
                  ['Parties',        (preview._parties??'—')+' records'],
                  ['Items',          (preview._items??'—')+' products'],
                  ['Sales',          preview._sales+' invoices'],
                  ['Purchases',      (preview._purchases??'—')+' records'],
                  ['Payments',       preview._pmts+' records'],
                  ['Follow-ups',     preview._fus+' entries'],
                  ['Phone edits',    preview._phones+' numbers'],
                ].map(([l,v])=><div key={l} style={{display:'flex',gap:6}}>
                  <span style={{color:'#92400E',fontWeight:500}}>{l}:</span>
                  <span style={{color:'#78350F',fontWeight:700}}>{v}</span>
                </div>)}
              </div>
              <div style={{fontSize:11,color:'#92400E',marginBottom:12}}>
                This will replace all current parties, items, sales, purchases, payments, follow-ups and settings.
              </div>
              <div style={{display:'flex',gap:8}}>
                <Btn onClick={doRestore} disabled={restoring} variant="danger">
                  {restoring ? status : 'Confirm Restore'}
                </Btn>
                <Btn onClick={()=>setPreview(null)} variant="secondary" disabled={restoring}>Cancel</Btn>
              </div>
            </div>
        }
      </div>
    </div>
  );
}

// ── Sync warning + backups ────────────────────────────────────────────────────
// Shown at the top of every screen ONLY when something needs attention: changes that
// haven't reached the cloud yet, or a save that was blocked because it would have
// deleted a big share of a list (a stale or incomplete copy). Nothing is shown
// when everything is saved.
function SyncBanner(){
  const[st,setSt]=useState(()=>DB.getSyncStatus());
  const[since,setSince]=useState(null);
  const[,tick]=useState(0);
  useEffect(()=>DB.onSyncStatus(setSt),[]);
  useEffect(()=>{const t=setInterval(()=>tick(x=>x+1),5000);return()=>clearInterval(t);},[]);
  useEffect(()=>{ if(st.pendingKeys.length||st.blocked.length){ setSince(v=>v||Date.now()); } else setSince(null); },[st]);
  if(!st.cloud)return null;
  const names=keys=>keys.map(k=>labelFor(k)).join(', ');
  const stuck=st.pendingKeys.length>0&&since&&(Date.now()-since>15000);
  if(!st.blocked.length&&!stuck)return null;
  const box=(bg,bd,fg)=>({padding:'8px 14px',background:bg,borderBottom:`1px solid ${bd}`,color:fg,fontSize:12,display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',flexShrink:0});
  return <div>
    {st.blocked.map(b=><div key={b.key} style={box(C.redSoft,C.red+'55',C.red)}>
      <span style={{flex:1,minWidth:220}}><b>⚠ Not sent — {labelFor(b.key)}:</b> {b.reason}. That usually means this screen holds an old or incomplete copy, so it was held back to protect your data.</span>
      <button onClick={()=>DB.resolveBlocked(b.key,'discard')} style={{padding:'4px 10px',borderRadius:6,border:`1px solid ${C.red}`,background:'#fff',color:C.red,cursor:'pointer',fontWeight:700,fontSize:12,fontFamily:'inherit'}}>Use the cloud copy (recommended)</button>
      <button onClick={()=>{if(window.confirm('Send this change anyway? Only do this if you really meant to delete those records.'))DB.resolveBlocked(b.key,'push');}} style={{padding:'4px 10px',borderRadius:6,border:`1px solid ${C.bdr}`,background:'#fff',color:C.sub,cursor:'pointer',fontSize:12,fontFamily:'inherit'}}>Send it anyway</button>
    </div>)}
    {stuck&&<div style={box(C.amberSoft,C.amber+'55',C.amber)}>
      <span style={{flex:1,minWidth:220}}><b>⚠ Not saved to the cloud yet:</b> {names(st.pendingKeys)}. {st.online?('Retrying'+(st.lastError?' — '+st.lastError:'')+'.'):'You appear to be offline.'} Your changes are safe on this device — keep this tab open until this message goes away.</span>
      <button onClick={()=>DB.retrySyncNow()} style={{padding:'4px 10px',borderRadius:6,border:`1px solid ${C.amber}`,background:'#fff',color:C.amber,cursor:'pointer',fontWeight:700,fontSize:12,fontFamily:'inherit'}}>Retry now</button>
    </div>}
  </div>;
}

function RestoreBackupModal({b,onClose}){
  const{toast,TC}=useToast();
  const[data,setData]=useState(null);
  const[err,setErr]=useState('');
  const[rows,setRows]=useState([]);
  const[sel,setSel]=useState({});
  const[mode,setMode]=useState('missing');
  const[busy,setBusy]=useState(false);
  useEffect(()=>{
    loadBackup(b.key).then(d=>{
      setData(d);const c=compareWithCurrent(d);setRows(c);
      const s={};c.forEach(r=>{if(r.missing>0)s[r.key]=true;});setSel(s);
    }).catch(e=>setErr(e.message||String(e)));
  },[]);
  const apply=async()=>{
    if(!requireOwner(toast))return;
    const keys=Object.keys(sel).filter(k=>sel[k]);
    if(!keys.length)return toast('Tick at least one list','error');
    if(mode==='replace'&&!window.confirm('Replace '+keys.map(labelFor).join(', ')+' with this backup? Everything entered after the backup in those lists will be DISCARDED.'))return;
    setBusy(true);
    try{
      if(mode==='missing')await restoreMissing(data,keys);else await restoreReplace(data,keys);
      toast('Restored ✓ '+keys.map(labelFor).join(', '));
      onClose(true);
    }catch(e){toast('Restore failed: '+(e.message||e),'error');}
    finally{setBusy(false);}
  };
  const when=b.when.toLocaleString('en-IN',{dateStyle:'medium',timeStyle:b.kind==='day'?undefined:'short'});
  return <Modal title={'Restore from backup — '+(b.kind==='day'?'start of ':'')+when} onClose={()=>onClose(false)} width={720}>
    <TC/>
    {err&&<div style={{color:C.red,fontSize:13}}>{err}</div>}
    {!err&&!data&&<div style={{color:C.sub,fontSize:13}}>Loading backup…</div>}
    {data&&<>
      <div style={{fontSize:12,color:C.sub,marginBottom:10}}>Pick what to bring back. <b>Add back missing records</b> keeps everything you've entered since and only adds records this backup has that the app doesn't — the safe choice after a loss. Restoring records does <b>not</b> change stock; check Stock Reconciliations afterwards.</div>
      <div style={{overflowX:'auto',marginBottom:12}}><table style={{width:'100%',borderCollapse:'collapse',fontSize:12}}>
        <thead><tr style={{background:'#F6F8FA'}}>{['','List','In backup','In app now','Missing from app'].map((h,i)=><th key={i} style={{padding:'6px 8px',textAlign:i>1?'right':'left',fontSize:10,textTransform:'uppercase',color:C.sub,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}</tr></thead>
        <tbody>{rows.map(r=><tr key={r.key} style={{borderBottom:`1px solid ${C.bdr}`,background:r.missing>0?'#FFFDF5':'transparent'}}>
          <td style={{padding:'5px 8px'}}><input type="checkbox" checked={!!sel[r.key]} onChange={e=>setSel(p=>({...p,[r.key]:e.target.checked}))}/></td>
          <td style={{padding:'5px 8px',fontWeight:600}}>{r.label}</td>
          <td style={{padding:'5px 8px',textAlign:'right'}}>{r.inBackup??'—'}</td>
          <td style={{padding:'5px 8px',textAlign:'right'}}>{r.now??'—'}</td>
          <td style={{padding:'5px 8px',textAlign:'right',fontWeight:700,color:r.missing>0?C.red:C.muted}}>{r.isList?(r.missing>0?r.missing:'—'):'n/a'}</td></tr>)}</tbody>
      </table></div>
      <div style={{display:'flex',flexDirection:'column',gap:6,fontSize:13,marginBottom:12}}>
        <label style={{display:'flex',gap:6,alignItems:'center',cursor:'pointer'}}><input type="radio" checked={mode==='missing'} onChange={()=>setMode('missing')}/> Add back missing records (keeps everything newer) <b style={{color:C.green}}>— recommended</b></label>
        <label style={{display:'flex',gap:6,alignItems:'center',cursor:'pointer'}}><input type="radio" checked={mode==='replace'} onChange={()=>setMode('replace')}/> Replace with the backup (discards everything newer in those lists)</label>
      </div>
      <div style={{display:'flex',gap:8,justifyContent:'flex-end'}}>
        <Btn onClick={()=>onClose(false)} variant="secondary">Cancel</Btn>
        <Btn onClick={apply} variant={mode==='replace'?'danger':'success'} disabled={busy}>{busy?'Restoring…':(mode==='replace'?'Replace with backup':'Add back missing records')}</Btn>
      </div>
    </>}
  </Modal>;
}

function BackupPanel(){
  const{toast,TC}=useToast();
  const[list,setList]=useState(null);
  const[err,setErr]=useState('');
  const[busy,setBusy]=useState(false);
  const[restore,setRestore]=useState(null);
  const load=()=>{listBackups().then(setList).catch(e=>setErr(e.message||String(e)));};
  useEffect(()=>{if(supabase)load();},[]);
  if(!supabase)return null;
  const backupNow=async()=>{
    setBusy(true);
    try{const r=await runBackup({force:true});toast(r.ok?'Backup saved ✓':'Not backed up: '+(r.skipped||'unknown'),r.ok?undefined:'error');load();}
    catch(e){toast('Backup failed: '+(e.message||e),'error');}
    finally{setBusy(false);}
  };
  const KEYS=['data:sales','data:purchases','data:payments','data:txns','data:parties','data:items'];
  return <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:20,marginBottom:20}}>
    <TC/>
    <h3 style={{margin:'0 0 4px',fontSize:14,fontWeight:700,color:C.txt}}>Backups & recovery</h3>
    <p style={{margin:'0 0 12px',fontSize:12,color:C.sub}}>The app keeps its own backups in your cloud storage: one every hour for 3 days, and one from the start of each day for 45 days. If records are ever lost, open a backup from before the loss and add the missing records back — nothing newer is lost.</p>
    <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:12}}>
      <Btn onClick={backupNow} disabled={busy} size="sm">{busy?'Backing up…':'Back up now'}</Btn>
      <Btn onClick={()=>downloadLocalCopy()} size="sm" variant="secondary">Download a copy of this device's data</Btn>
      <Btn onClick={load} size="sm" variant="secondary">Refresh list</Btn>
    </div>
    {err&&<div style={{color:C.red,fontSize:12,marginBottom:8}}>Couldn't load backups: {err}</div>}
    {list&&list.length===0&&<div style={{fontSize:12,color:C.sub}}>No backups yet — the first one is taken shortly after the app opens. Press "Back up now" to take one immediately.</div>}
    {list&&list.length>0&&<div style={{maxHeight:320,overflowY:'auto',border:`1px solid ${C.bdr}`,borderRadius:6}}>
      {list.map(b=><div key={b.key} style={{display:'flex',alignItems:'center',gap:10,padding:'8px 10px',borderBottom:`1px solid ${C.bdr}`,flexWrap:'wrap'}}>
        <Badge v={b.kind==='day'?'Start of day':'Hourly'} color={b.kind==='day'?'blue':'gray'}/>
        <div style={{flex:1,minWidth:200}}>
          <div style={{fontSize:12,fontWeight:700,color:C.txt}}>{b.when.toLocaleString('en-IN',{dateStyle:'medium',timeStyle:b.kind==='day'?undefined:'short'})}</div>
          <div style={{fontSize:11,color:C.sub}}>{KEYS.filter(k=>b.counts[k]!=null).map(k=>labelFor(k)+' '+b.counts[k]).join(' · ')}</div>
        </div>
        <Btn onClick={()=>setRestore(b)} size="sm" variant="secondary">View / restore…</Btn>
        <Btn onClick={()=>downloadBackupFile(b.key).catch(e=>toast('Download failed: '+(e.message||e),'error'))} size="sm" variant="ghost">Download</Btn>
      </div>)}
    </div>}
    {restore&&<RestoreBackupModal b={restore} onClose={done=>{setRestore(null);if(done)load();}}/>}
  </div>;
}


// Cloud sync status + the one-time "push this device's data up" action —
// used exactly once, from whichever device already holds the real
// accumulated business data, to seed the cloud table the first time this
// feature is turned on. Every other device's initSync() then pulls that
// real data instead of starting from seed/empty. Renders nothing (not even
// the card) when this build has no Supabase project configured.
function CloudSyncPanel(){
  const{toast,TC}=useToast();
  const[email,setEmail]=useState(null);
  const[busy,setBusy]=useState(false);
  useEffect(()=>{ DB.getSession().then(s=>setEmail(s?.user?.email||null)); },[]);
  if(!supabase)return null;
  const upload=async()=>{
    if(!window.confirm('Re-send this device\'s data to the cloud? Records the cloud is missing are added; nothing the cloud already has is overwritten or deleted.'))return;
    setBusy(true);
    try{ const n=await DB.pushAllLocal(); toast(`Synced ${n} data lists with the cloud ✓`); }
    catch(e){ toast('Upload failed: '+e.message,'error'); }
    finally{ setBusy(false); }
  };
  const signOut=async()=>{ await DB.signOut(); window.location.reload(); };
  return <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:20,marginBottom:20}}>
    <TC/>
    <h3 style={{margin:'0 0 4px',fontSize:14,fontWeight:700,color:C.txt}}>Cloud Sync</h3>
    <p style={{margin:'0 0 12px',fontSize:12,color:C.sub}}>Signed in as <strong style={{color:C.txt}}>{email||'…'}</strong> — this device's data syncs automatically across every signed-in device.</p>
    <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
      <Btn onClick={upload} disabled={busy} size="sm">{busy?'Syncing…':'Sync this device\'s data now'}</Btn>
      <button onClick={signOut} style={{fontSize:12,color:C.sub,background:'none',border:`1px solid ${C.bdr}`,cursor:'pointer',fontFamily:'inherit',padding:'6px 12px',borderRadius:6}}>Sign out</button>
    </div>
  </div>;
}

// ── SETTINGS ──────────────────────────────────────────────────────────────────
// Sound alert on "new Sales Order" / "new Dispatch recorded" — local
// Notification API only (see db.js), no server/push infra. This panel asks
// the browser for permission and shows the on/off state. The device that
// creates the order gets notified directly (App.jsx calls DB.notify() right
// after the save); every OTHER signed-in device gets notified via its own
// Realtime subscription diffing the incoming order array (store.js's
// notifyOrderDiff) — so "every signed-in device, including the one that
// created it" holds, just through two different code paths.
function NotificationsPanel(){
  const{toast,TC}=useToast();
  const[perm,setPerm]=useState(()=>DB.getNotificationPermission());
  const[busy,setBusy]=useState(false);
  const supported=DB.notificationsSupported();
  const enabled=supported && perm==='granted' && !DB.isNotificationsMuted();
  const enable=async()=>{
    setBusy(true);
    try{ await DB.enableNotifications(); setPerm(DB.getNotificationPermission()); toast('Sound alerts enabled on this device ✓'); }
    catch(e){ toast(e.message||'Could not enable notifications','error'); setPerm(DB.getNotificationPermission()); }
    finally{ setBusy(false); }
  };
  const disable=()=>{
    DB.disableNotifications(); setPerm(DB.getNotificationPermission()); toast('Sound alerts turned off on this device');
  };
  const test=async()=>{
    try{ await DB.testNotification(); }
    catch(e){ toast(e.message||'Test failed','error'); }
  };
  return <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:20,marginBottom:20}}>
    <TC/>
    <h3 style={{margin:'0 0 4px',fontSize:14,fontWeight:700,color:C.txt}}>🔔 Sound Notifications</h3>
    <p style={{margin:'0 0 12px',fontSize:12,color:C.sub}}>Plays a sound/alert on this device when a new Sales Order is punched or an order is marked Dispatched — on any signed-in device, not just the one that did it. Works while this tab is open (foreground or background); not with the browser fully closed.</p>
    {!supported
      ?<div style={{fontSize:12,color:C.sub,background:'#F6F8FA',borderRadius:7,padding:'10px 12px'}}>
        Not available on this device/browser yet. On iPhone, open this site in Safari, use Share → <strong>Add to Home Screen</strong>, then open it from the home-screen icon and try again — iOS only allows notifications for installed apps, not a regular browser tab.
      </div>
      :perm==='denied'
      ?<div style={{fontSize:12,color:C.red,background:C.redSoft,borderRadius:7,padding:'10px 12px'}}>
        Notifications are blocked for this site in your browser/phone settings. Re-enable them from your browser's site settings, then reload this page.
      </div>
      :enabled
      ?<div>
        <div style={{display:'flex',alignItems:'center',gap:8,marginBottom:10}}>
          <span style={{fontSize:12,fontWeight:700,color:C.green}}>✓ Enabled on this device</span>
        </div>
        <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
          <Btn onClick={test} size="sm" variant="secondary">Send test alert</Btn>
          <button onClick={disable} disabled={busy} style={{fontSize:12,color:C.sub,background:'none',border:`1px solid ${C.bdr}`,cursor:'pointer',fontFamily:'inherit',padding:'6px 12px',borderRadius:6}}>Turn off on this device</button>
        </div>
      </div>
      :<Btn onClick={enable} disabled={busy} size="sm">{busy?'Enabling…':'Enable sound alerts on this device'}</Btn>}
  </div>;
}

function Settings(){
  const[tpls,setTpls]=useState({...state.templates});
  const[active,setActive]=useState('invoice');
  const{toast,TC}=useToast();
  const VARS={invoice:['{date}','{partyName}','{transport}','{freight}','{items}','{total}','{credit}'],payment:['{partyName}','{amount}','{invoiceDetails}'],followup:['{partyName}','{lastItem}','{lastDate}'],delivery:['{partyName}','{items}','{lr}'],dispatch:['{date}','{partyName}','{city}','{items}','{totalQty}','{transport}']};
  const LABELS={invoice:'📄 Invoice',payment:'💰 Payment reminder',followup:'🔁 Follow-up',delivery:'🚚 Delivery confirmation',dispatch:'📦 Dispatch order'};
  const doSave=async()=>{state.templates={...state.templates,...tpls};await save.templates();toast('Templates saved ✓');};
  const reset=()=>setTpls({...DEFAULT_TEMPLATES});
  return <div style={{maxWidth:700}}>
    <TC/>
    <SectionHead title="Settings"/>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:20}}>
      <div style={{padding:'14px 20px',borderBottom:`1px solid ${C.bdr}`}}>
        <h3 style={{margin:0,fontSize:15,fontWeight:700,color:C.txt}}>WhatsApp Message Templates</h3>
        <p style={{margin:'4px 0 0',fontSize:12,color:C.sub}}>Click a variable chip to insert it at cursor.</p>
      </div>
      <div style={{display:'flex',borderBottom:`1px solid ${C.bdr}`,background:'#F6F8FA'}}>
        {Object.entries(LABELS).map(([key,label])=>(
          <button key={key} onClick={()=>setActive(key)} style={{padding:'10px 18px',border:'none',background:'transparent',cursor:'pointer',fontFamily:'inherit',fontSize:13,fontWeight:active===key?700:400,color:active===key?C.blue:C.sub,borderBottom:active===key?`2px solid ${C.blue}`:'2px solid transparent',marginBottom:-1}}>{label}</button>
        ))}
      </div>
      <div style={{padding:20}}>
        <div style={{display:'flex',gap:6,flexWrap:'wrap',marginBottom:12}}>
          <span style={{fontSize:11,color:C.sub,fontWeight:600,alignSelf:'center'}}>Insert:</span>
          {VARS[active].map(v=>(
            <button key={v} onClick={()=>setTpls(t=>({...t,[active]:t[active]+v}))} style={{padding:'3px 10px',borderRadius:20,fontSize:11,fontWeight:600,background:C.blueSoft,color:C.blue,border:`1px solid ${C.blueMid}`,cursor:'pointer',fontFamily:'monospace'}}>{v}</button>
          ))}
        </div>
        <textarea value={tpls[active]||''} onChange={e=>setTpls(t=>({...t,[active]:e.target.value}))} rows={10}
          style={{width:'100%',padding:'12px 14px',borderRadius:8,border:`1.5px solid ${C.bdr}`,fontSize:13,fontFamily:'monospace',lineHeight:1.7,outline:'none',resize:'vertical',boxSizing:'border-box',color:C.txt}}
          onFocus={e=>e.target.style.borderColor=C.blue} onBlur={e=>e.target.style.borderColor=C.bdr}/>
        <div style={{marginTop:10,padding:'11px 14px',background:C.greenSoft,borderRadius:8,border:`1px solid ${C.green}30`,fontSize:12,fontFamily:'monospace',lineHeight:1.8,whiteSpace:'pre-wrap',color:C.txt}}>
          {applyTemplate(active,{date:'11 Jul 2026',partyName:'Ravi Traders, Sakti',transport:'*Transport:* Mahamaya | LR: 12345',freight:'',items:'• Infrared x36 pcs @ Rs1,900 = *Rs68,400*',total:'Rs68,400',credit:'Credit 30d | Due by 10 Aug 2026',amount:'Rs74,400',lastItem:'Infrared',lastDate:'2 Jul 2026',invoiceDetails:'• 2 Jul 2026 — Rs68,400 (9d from invoice)\n• 6 Jun 2026 — Rs6,000 (35d from invoice)',lr:'LR: 12345',city:'Sakti',totalQty:'36'})}
        </div>
        <div style={{fontSize:11,color:C.muted,marginTop:4}}>↑ Live preview with sample data</div>
      </div>
      <div style={{padding:'12px 20px',borderTop:`1px solid ${C.bdr}`,display:'flex',gap:10,justifyContent:'space-between',alignItems:'center'}}>
        <button onClick={reset} style={{fontSize:12,color:C.sub,background:'none',border:`1px solid ${C.bdr}`,cursor:'pointer',fontFamily:'inherit',padding:'6px 12px',borderRadius:6}}>Reset to defaults</button>
        <Btn onClick={doSave}>Save Templates</Btn>
      </div>
    </div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:20}}>
      <h3 style={{margin:'0 0 12px',fontSize:14,fontWeight:700,color:C.txt}}>About</h3>
      <div style={{fontSize:13,color:C.sub,lineHeight:1.9}}>
        <div>Business: <strong style={{color:C.txt}}>Upkaran, Raipur</strong></div>
        <div>Owner: <strong style={{color:C.txt}}>Pratik Agrawal</strong></div>
        <div>Data cut-off: <strong style={{color:C.txt}}>Jul 11, 2026</strong></div>
        <div>App version: <strong style={{color:C.txt}}>{APP_VERSION}</strong></div>
        <div>Parties: <strong style={{color:C.txt}}>{state.parties.filter(isCustomerParty).length} customers</strong></div>
        <div>Items: <strong style={{color:C.txt}}>{state.items.length} products</strong></div>
      </div>
    </div>

    <div style={{height:16}}/>
    <CloudSyncPanel/>
    <BackupPanel/>
    <NotificationsPanel/>
    <AppLockPanel/>
    <BackupRestore/>
  </div>;
}

// ── REPORTS (Expenses / P&L / Balance Sheet) ───────────────────────────────────
function ExpensesReport(){
  const[_fv,_setFv]=useState(0); const forceUpdate=()=>_setFv(v=>v+1);
  const[ledgerCat,setLedgerCat]=useState(null);
  const rows=useMemo(()=>getExpenseReport(),[_fv,state.txns.length,state.customCategories.length]);
  const bizTotal=rows.filter(r=>r.biz==='business').reduce((s,r)=>s+r.total,0);
  const persTotal=rows.filter(r=>r.biz!=='business').reduce((s,r)=>s+r.total,0);
  const toggle=id=>{const cur=rows.find(r=>r.id===id).biz;setCategoryBiz(id,cur==='business'?'personal':'business');forceUpdate();};
  return <div>
    {ledgerCat&&<CategoryLedger catId={ledgerCat} onClose={()=>setLedgerCat(null)}/>}
    <SectionHead title="Expenses" sub={`${fmtL(bizTotal+persTotal)} total · ${fmtL(bizTotal)} business · ${fmtL(persTotal)} personal`}/>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',overflowX:'auto'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Category','Historical (pre-app)','New (this app)','Total','Tag'].map((h,i)=><th key={i} style={{padding:'9px 12px',textAlign:i>0&&i<4?'right':i===4?'center':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`,whiteSpace:'nowrap'}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {rows.map(r=><tr key={r.id} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'9px 12px',fontWeight:600,color:C.blue,cursor:'pointer',textDecoration:'underline',textDecorationStyle:'dotted'}} onClick={()=>setLedgerCat(r.id)}>{r.label}</td>
            <td style={{padding:'9px 12px',textAlign:'right',color:C.sub}}>{fmt(r.historical)}</td>
            <td style={{padding:'9px 12px',textAlign:'right',color:C.sub}}>{fmt(r.newAmt)}</td>
            <td style={{padding:'9px 12px',textAlign:'right',fontWeight:700,color:C.txt}}>{fmt(r.total)}</td>
            <td style={{padding:'9px 12px',textAlign:'center'}}>
              <button onClick={()=>toggle(r.id)} style={{padding:'3px 10px',borderRadius:20,border:'none',cursor:'pointer',fontSize:11,fontWeight:700,fontFamily:'inherit',
                background:r.biz==='business'?C.blueSoft:C.amberSoft,color:r.biz==='business'?C.blue:C.amber}}>
                {r.biz==='business'?'Business':'Personal'}
              </button>
            </td>
          </tr>)}
        </tbody>
        <tfoot><tr style={{background:'#F6F8FA'}}>
          <td style={{padding:'9px 12px',fontWeight:700,color:C.txt}}>Total</td>
          <td style={{padding:'9px 12px',textAlign:'right',fontWeight:700}}>{fmt(rows.reduce((s,r)=>s+r.historical,0))}</td>
          <td style={{padding:'9px 12px',textAlign:'right',fontWeight:700}}>{fmt(rows.reduce((s,r)=>s+r.newAmt,0))}</td>
          <td style={{padding:'9px 12px',textAlign:'right',fontWeight:800}}>{fmt(bizTotal+persTotal)}</td>
          <td/>
        </tr></tfoot>
      </table>
    </div>
    <div style={{fontSize:11,color:C.muted,marginTop:10}}>Click a category name to see its full ledger (in and out). Click a tag to reclassify — this feeds the P&L (only Business expenses reduce Net Profit).</div>
  </div>;
}

function PnLReport(){
  const pnl=useMemo(()=>getPnL(),[state.txns.length,state.sales.length,state.customCategories.length]);
  const Row=({label,val,bold,indent,color})=><div style={{display:'flex',justifyContent:'space-between',padding:'8px 0',borderBottom:`1px solid ${C.bdr}`,fontWeight:bold?800:500,fontSize:bold?14:13,paddingLeft:indent?16:0}}>
    <span style={{color:C.txt}}>{label}</span><span style={{color:color||C.txt,fontVariantNumeric:'tabular-nums'}}>{val<0?'−':''}{fmt(Math.abs(val))}</span>
  </div>;
  return <div>
    <SectionHead title="Profit & Loss" sub="All-time — historical (pre-app) + recorded in this app"/>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 22px',maxWidth:560}}>
      <Row label="Revenue (Sales)" val={pnl.revenue} color={C.blue}/>
      <Row label="Cost of Goods Sold" val={-pnl.cogs} indent color={C.sub}/>
      <Row label="Gross Profit" val={pnl.grossProfit} bold color={pnl.grossProfit>=0?C.green:C.red}/>
      <Row label="Operating Expenses (Business)" val={-pnl.businessExpenses} indent color={C.sub}/>
      {pnl.repairExpenseTotal>0&&<Row label="Repair Expenditure (Warranty)" val={-pnl.repairExpenseTotal} indent color={C.purple}/>}
      <Row label="Net Profit" val={pnl.netProfit} bold color={pnl.netProfit>=0?C.green:C.red}/>
      <div style={{marginTop:14,paddingTop:14,borderTop:`2px dashed ${C.bdr}`}}>
        <Row label="Non-Business / Personal Spend (excluded above)" val={pnl.nonBusinessExpenses} color={C.amber}/>
      </div>
    </div>
    <div style={{fontSize:11,color:C.muted,marginTop:10,maxWidth:560}}>Historical COGS is each item's actual purchase rate (excluding transport, which has its own Expenses line) at the time it sold. New sales recorded in this app use the item's current purchase rate as a stand-in until real per-sale cost is tracked.</div>
  </div>;
}

// Category-wise stock breakdown, opened from the Balance Sheet's "Inventory"
// line — mirrors the grouping CategoryAnalytics uses (item.cat||'Other'),
// but limited to count/pcs/value since this is an assets-snapshot context,
// not a sales/profit report. Clicking a row reuses the existing CategoryDetail
// modal for item-level drill-down rather than duplicating that table.
function StockBreakdownModal({onClose}){
  const[catDetail,setCatDetail]=useState(null);
  // FIFO-costed value (see getFifoStockMap in store.js) instead of the flat
  // item.purch×stock estimate, which goes stale the moment a purchase is
  // entered at a different rate than what's stored on the item master.
  const fifoMap=useMemo(()=>getFifoStockMap(),[state.purchases.length,state.sales.length,state.repairExpenses.length,state.items.length]);
  const rows=useMemo(()=>{
    const byCat={};
    for(const it of state.items){
      if(it.active===false) continue;
      const cat=it.cat||'Other';
      if(!byCat[cat]) byCat[cat]={cat,count:0,stock:0,stockValue:0};
      const b=byCat[cat];
      const stock=it.stock||0;
      const fifo=fifoMap[it.id];
      b.count++; b.stock+=stock; b.stockValue+=fifo?fifo.value:(stock*(it.purch||0));
    }
    return Object.values(byCat).sort((a,b)=>b.stockValue-a.stockValue);
  },[state.items.length,fifoMap]);
  const totals=useMemo(()=>rows.reduce((s,r)=>({count:s.count+r.count,stock:s.stock+r.stock,stockValue:s.stockValue+r.stockValue}),{count:0,stock:0,stockValue:0}),[rows]);
  const mobile=useIsMobile();
  const columns=[
    {key:'cat',label:'Category',render:r=><Badge v={r.cat} color="blue"/>},
    {key:'count',label:'Items',align:'right',render:r=><span style={{color:C.sub}}>{r.count}</span>},
    {key:'stock',label:'Stock (pcs)',align:'right',render:r=><span style={{fontWeight:600,color:C.txt}}>{r.stock}</span>},
    {key:'stockValue',label:'Stock Value',align:'right',render:r=><span style={{fontWeight:600,color:C.txt}}>{fmt(r.stockValue)}</span>},
  ];
  const footer=rows.length>0&&<div style={{display:'flex',justifyContent:'space-between',padding:mobile?'10px 14px':'9px 12px',
    background:'#F6F8FA',fontWeight:700,fontSize:13,borderTop:mobile?`1px solid ${C.bdr}`:'none',borderRadius:mobile?9:0}}>
    <span>Total</span>
    <span style={{display:'flex',gap:16}}><span>{totals.count}</span><span>{totals.stock}</span><span>{fmt(totals.stockValue)}</span></span>
  </div>;
  return <Modal title="Inventory — Category Breakdown" onClose={onClose} width={560}>
    {catDetail&&<CategoryDetail cat={catDetail} onClose={()=>setCatDetail(null)}/>}
    <div style={{fontSize:12,color:C.sub,marginBottom:12}}>Click a category for item-level detail</div>
    <div style={{border:mobile?'none':`1px solid ${C.bdr}`,borderRadius:8,overflow:'hidden'}}>
      <CardTable mobile={mobile} columns={columns} rows={rows} keyFn={(r,i)=>i}
        onRowClick={r=>setCatDetail(r.cat)} emptyLabel="No stock" footer={footer}/>
    </div>
  </Modal>;
}

function BalanceSheetReport(){
  const bs=useMemo(()=>getBalanceSheet(),[state.txns.length,state.sales.length,state.purchases.length,state.items.length]);
  const[showStock,setShowStock]=useState(false);
  const Line=({label,val,bold,color,onClick})=><div onClick={onClick}
    style={{display:'flex',justifyContent:'space-between',padding:'7px 0',fontWeight:bold?800:500,fontSize:bold?14:13,cursor:onClick?'pointer':'default'}}>
    <span style={{color:C.txt,textDecoration:onClick?'underline dotted':'none',textUnderlineOffset:3}}>{label}</span><span style={{color:color||C.txt,fontVariantNumeric:'tabular-nums'}}>{fmt(val)}</span>
  </div>;
  return <div>
    {showStock&&<StockBreakdownModal onClose={()=>setShowStock(false)}/>}
    <SectionHead title="Balance Sheet" sub="As of today — a snapshot, not a historical statement"/>
    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16}}>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 22px'}}>
        <div style={{fontSize:12,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:10}}>Assets</div>
        <Line label="Cash & Bank" val={bs.cash}/>
        <Line label="Inventory (stock × cost)" val={bs.inventoryValue} onClick={()=>setShowStock(true)}/>
        <Line label="Accounts Receivable" val={bs.receivables}/>
        <div style={{borderTop:`1px solid ${C.bdr}`,marginTop:8,paddingTop:8}}><Line label="Total Assets" val={bs.assets} bold color={C.blue}/></div>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 22px'}}>
        <div style={{fontSize:12,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:10}}>Liabilities & Equity</div>
        <Line label="Accounts Payable" val={bs.payables} color={C.red}/>
        <div style={{borderTop:`1px solid ${C.bdr}`,marginTop:8,paddingTop:8}}><Line label="Owner's Equity (computed)" val={bs.equity} bold color={bs.equity>=0?C.green:C.red}/></div>
        <div style={{borderTop:`1px solid ${C.bdr}`,marginTop:8,paddingTop:8}}><Line label="Total Liabilities + Equity" val={bs.payables+bs.equity} bold color={C.blue}/></div>
      </div>
    </div>
    <div style={{fontSize:11,color:C.muted,marginTop:10}}>Equity is a residual (Assets − Liabilities), not drawn from a separate owner's-capital ledger.</div>
  </div>;
}

function ReportsModule(){
  const[tab,setTab]=usePersistedTab('reports.tab','expenses'); // request #130: survive a refresh
  return <div>
    <div style={{display:'flex',gap:8,marginBottom:16}}>
      <Chip v="Expenses" active={tab==='expenses'} onClick={()=>setTab('expenses')}/>
      <Chip v="P&L" active={tab==='pnl'} onClick={()=>setTab('pnl')}/>
      <Chip v="Balance Sheet" active={tab==='balance'} onClick={()=>setTab('balance')}/>
    </div>
    {tab==='expenses'&&<ExpensesReport/>}
    {tab==='pnl'&&<PnLReport/>}
    {tab==='balance'&&<BalanceSheetReport/>}
  </div>;
}

// ── BUSINESS INTELLIGENCE ─────────────────────────────────────────────────────
const monthLabel=(m,full)=>{
  const[y,mo]=m.split('-');
  return new Date(Number(y),Number(mo)-1,1).toLocaleDateString('en-IN',{month:full?'long':'short',year:'2-digit'});
};

function TrendChart({data,series,height}){
  const[hover,setHover]=useState(null);
  const W=760,H=height||280,padL=56,padR=16,padT=16,padB=28;
  const plotW=W-padL-padR, plotH=H-padT-padB;
  const allVals=data.flatMap(d=>series.map(s=>d[s.key]));
  const maxV=Math.max(1,...allVals);
  const minV=Math.min(0,...allVals);
  const range=(maxV-minV)||1;
  const xFor=i=>padL+(data.length>1?(i/(data.length-1))*plotW:plotW/2);
  const yFor=v=>padT+plotH-((v-minV)/range)*plotH;
  const ticks=Array.from({length:5},(_,i)=>minV+range*i/4);
  const onMove=e=>{
    const rect=e.currentTarget.getBoundingClientRect();
    const relX=((e.clientX-rect.left)/rect.width)*W;
    const rel=(relX-padL)/plotW;
    const i=Math.round(rel*(data.length-1));
    setHover(Math.max(0,Math.min(data.length-1,i)));
  };
  const last=data[data.length-1];
  const showEvery=Math.max(1,Math.ceil(data.length/6));
  return <div style={{position:'relative'}}>
    <svg width="100%" viewBox={`0 0 ${W} ${H}`} onMouseMove={onMove} onMouseLeave={()=>setHover(null)} style={{overflow:'visible',display:'block'}}>
      {ticks.map((t,i)=><g key={i}>
        <line x1={padL} x2={W-padR} y1={yFor(t)} y2={yFor(t)} stroke={C.bdr} strokeWidth={1}/>
        <text x={padL-8} y={yFor(t)+3} textAnchor="end" fontSize={9} fill={C.muted}>{fmtL(Math.round(t))}</text>
      </g>)}
      {data.map((d,i)=>(i%showEvery===0||i===data.length-1)&&
        <text key={i} x={xFor(i)} y={H-8} textAnchor="middle" fontSize={9} fill={C.muted}>{monthLabel(d.month)}</text>
      )}
      {series.map(s=>{
        const pts=data.map((d,i)=>`${xFor(i)},${yFor(d[s.key])}`).join(' ');
        return <g key={s.key}>
          <polyline points={pts} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"/>
          <circle cx={xFor(data.length-1)} cy={yFor(last[s.key])} r={4} fill={s.color} stroke={C.surf} strokeWidth={2}/>
        </g>;
      })}
      {hover!=null&&<line x1={xFor(hover)} x2={xFor(hover)} y1={padT} y2={padT+plotH} stroke={C.bdrStrong} strokeWidth={1}/>}
      {hover!=null&&series.map(s=><circle key={s.key} cx={xFor(hover)} cy={yFor(data[hover][s.key])} r={4} fill={s.color} stroke={C.surf} strokeWidth={2}/>)}
    </svg>
    {hover!=null&&<div style={{position:'absolute',left:`${(xFor(hover)/W)*100}%`,top:8,transform:`translateX(${hover>data.length/2?'-100%':'0'})`,background:C.txt,color:'#fff',borderRadius:6,padding:'7px 11px',fontSize:11,pointerEvents:'none',whiteSpace:'nowrap',zIndex:10,marginLeft:hover>data.length/2?-10:10}}>
      <div style={{fontWeight:700,marginBottom:4,opacity:.9}}>{monthLabel(data[hover].month,true)}</div>
      {series.map(s=><div key={s.key} style={{display:'flex',alignItems:'center',gap:6}}>
        <span style={{width:9,height:2,background:s.color,display:'inline-block'}}/>
        <span style={{opacity:.75,minWidth:56}}>{s.name}</span>
        <span style={{fontWeight:700}}>{fmt(data[hover][s.key])}</span>
      </div>)}
    </div>}
    {series.length>1&&<div style={{display:'flex',gap:16,marginTop:10,fontSize:11,color:C.sub}}>
      {series.map(s=><div key={s.key} style={{display:'flex',alignItems:'center',gap:6}}>
        <span style={{width:14,height:2,background:s.color,display:'inline-block'}}/>{s.name}
      </div>)}
    </div>}
  </div>;
}

function HBarChart({rows,color,valueFmt}){
  const[hoverI,setHoverI]=useState(null);
  const max=Math.max(1,...rows.map(r=>Math.abs(r.value)));
  if(!rows.length)return <div style={{padding:'24px 0',textAlign:'center',color:C.muted,fontSize:12}}>No data yet</div>;
  return <div>
    {rows.map((r,i)=>{
      const pct=Math.max(2,(Math.abs(r.value)/max)*100);
      return <div key={i} onMouseEnter={()=>setHoverI(i)} onMouseLeave={()=>setHoverI(null)} style={{marginBottom:9}}>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:11,marginBottom:3,gap:8}}>
          <span style={{fontWeight:600,color:C.txt,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.label}</span>
          <span style={{fontWeight:700,color:C.txt,flexShrink:0}}>{valueFmt(r.value)}</span>
        </div>
        <div style={{height:16,background:'#F1F3F5',borderRadius:4,overflow:'hidden'}}>
          <div style={{width:pct+'%',height:'100%',background:color,borderRadius:4,opacity:hoverI===i?0.8:1,transition:'opacity .1s'}}/>
        </div>
      </div>;
    })}
  </div>;
}

function BusinessIntelligence(){
  const monthly=useMemo(()=>getMonthlyBI(12),[state.sales.length,state.purchases.length,state.txns.length,state.items.length]);
  const byCat=useMemo(()=>getMonthlyBIByCategory(12),[state.sales.length,state.payments.length,state.items.length]);
  const monthlyByKey=useMemo(()=>new Map(monthly.map(m=>[m.month,m])),[monthly]);
  const byCatChart=useMemo(()=>byCat.map(m=>({month:m.month,homeSales:m.home.sales,lighterSales:m.lighter.sales,homeProfit:m.home.profit,lighterProfit:m.lighter.profit,homeReceipts:m.home.receipts,lighterReceipts:m.lighter.receipts,netProfit:monthlyByKey.get(m.month)?.profit??0})),[byCat,monthlyByKey]);
  const catTotals=useMemo(()=>byCat.reduce((s,m)=>({
    homeSales:s.homeSales+m.home.sales,homeProfit:s.homeProfit+m.home.profit,homeReceipts:s.homeReceipts+m.home.receipts,
    lighterSales:s.lighterSales+m.lighter.sales,lighterProfit:s.lighterProfit+m.lighter.profit,lighterReceipts:s.lighterReceipts+m.lighter.receipts,
  }),{homeSales:0,homeProfit:0,homeReceipts:0,lighterSales:0,lighterProfit:0,lighterReceipts:0}),[byCat]);
  const netProfitTotal=useMemo(()=>monthly.reduce((s,m)=>s+m.profit,0),[monthly]);
  const byFullCat=useMemo(()=>getSalesProfitByCategory(12),[state.sales.length,state.items.length]);
  const itemMetrics=useMemo(()=>getAllItemMetrics(),[state.sales.length,state.purchases.length,state.items.length]);
  const topSelling=useMemo(()=>[...itemMetrics].filter(m=>m.totalSoldQty>0).sort((a,b)=>b.totalSoldQty-a.totalSoldQty).slice(0,10)
    .map(m=>({label:m.item.internal||m.item.name,value:m.totalSoldQty})),[itemMetrics]);
  const topProfitable=useMemo(()=>[...itemMetrics].filter(m=>m.profit>0).sort((a,b)=>b.profit-a.profit).slice(0,10)
    .map(m=>({label:m.item.internal||m.item.name,value:Math.round(m.profit)})),[itemMetrics]);
  const totals=useMemo(()=>monthly.reduce((s,m)=>({sales:s.sales+m.sales,expenses:s.expenses+m.expenses,profit:s.profit+m.profit}),{sales:0,expenses:0,profit:0}),[monthly]);
  return <div>
    <SectionHead title="Business Intelligence" sub="Last 12 months of sales, expenses & profit · top products by volume and profit"/>
    <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:10,marginBottom:16}}>
      <StatCard label="Sales (12mo)" value={fmtL(totals.sales)} color={C.blue}/>
      <StatCard label="Expenses (12mo)" value={fmtL(totals.expenses)} color={C.amber}/>
      <StatCard label="Profit (12mo)" value={fmtL(totals.profit)} color={totals.profit>=0?C.green:C.red}/>
    </div>
    <div style={{fontSize:11,color:C.sub,marginBottom:10}}>Profit uses current item rates as a cost proxy for older months — a close approximation, not an exact historical figure. Sales is charted separately from Expenses/Profit since it runs roughly 10x larger — one shared axis would flatten the smaller two.</div>
    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16,marginBottom:16}}>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:10}}>Monthly Sales</div>
        <TrendChart data={monthly} series={[{key:'sales',name:'Sales',color:C.blue}]} height={220}/>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:10}}>Monthly Expenses & Profit</div>
        <TrendChart data={monthly} series={[{key:'expenses',name:'Expenses',color:C.amber},{key:'profit',name:'Profit',color:C.green}]} height={220}/>
      </div>
    </div>
    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16,marginBottom:24}}>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:2}}>Top Selling Products</div>
        <div style={{fontSize:11,color:C.sub,marginBottom:12}}>By quantity sold, all-time</div>
        <HBarChart rows={topSelling} color={C.blue} valueFmt={v=>v+' pcs'}/>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:2}}>Most Profitable Products</div>
        <div style={{fontSize:11,color:C.sub,marginBottom:12}}>By profit earned, all-time</div>
        <HBarChart rows={topProfitable} color={C.green} valueFmt={v=>fmt(v)}/>
      </div>
    </div>

    <div style={{fontSize:16,fontWeight:800,color:C.txt,marginBottom:4}}>Home Appliances vs Lighter</div>
    <div style={{fontSize:11,color:C.sub,marginBottom:14}}>
      Receipts (cash collected) can't be split as cleanly as Sales/Profit — a payment is recorded against a party, not a specific invoice item —
      so this FIFO-matches each customer's dated payments against their dated bills (oldest bill first) and attributes each payment to whichever
      bill(s) it closes. Any leftover past a customer's known bill history (an advance, or a pre-tracked balance) is folded into Home Appliances.
    </div>
    <div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:10,marginBottom:16}}>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'14px 16px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Sales (12mo)</div>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:4}}><span style={{color:C.blue,fontWeight:600}}>Home Appliances</span><b>{fmtL(catTotals.homeSales)}</b></div>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:13}}><span style={{color:C.purple,fontWeight:600}}>Lighter</span><b>{fmtL(catTotals.lighterSales)}</b></div>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'14px 16px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Gross Profit (12mo)</div>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:4}}><span style={{color:C.blue,fontWeight:600}}>Home Appliances</span><b>{fmtL(catTotals.homeProfit)}</b></div>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:13}}><span style={{color:C.purple,fontWeight:600}}>Lighter</span><b>{fmtL(catTotals.lighterProfit)}</b></div>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'14px 16px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Receipts (12mo)</div>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:13,marginBottom:4}}><span style={{color:C.blue,fontWeight:600}}>Home Appliances</span><b>{fmtL(catTotals.homeReceipts)}</b></div>
        <div style={{display:'flex',justifyContent:'space-between',fontSize:13}}><span style={{color:C.purple,fontWeight:600}}>Lighter</span><b>{fmtL(catTotals.lighterReceipts)}</b></div>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'14px 16px'}}>
        <div style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,marginBottom:8}}>Net Profit (12mo)</div>
        <div style={{fontSize:20,fontWeight:800,color:netProfitTotal>=0?C.green:C.red}}>{fmtL(netProfitTotal)}</div>
        <div style={{fontSize:11,color:C.muted,marginTop:2}}>Combined — not split by category</div>
      </div>
    </div>
    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16}}>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:10}}>Monthly Sales</div>
        <TrendChart data={byCatChart} series={[{key:'homeSales',name:'Home Appliances',color:C.blue},{key:'lighterSales',name:'Lighter',color:C.purple}]} height={220}/>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:10}}>Monthly Gross Profit</div>
        <TrendChart data={byCatChart} series={[{key:'homeProfit',name:'Home Appliances',color:C.blue},{key:'lighterProfit',name:'Lighter',color:C.purple}]} height={220}/>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:10}}>Monthly Receipts</div>
        <TrendChart data={byCatChart} series={[{key:'homeReceipts',name:'Home Appliances',color:C.blue},{key:'lighterReceipts',name:'Lighter',color:C.purple}]} height={220}/>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:2}}>Monthly Net Profit</div>
        <div style={{fontSize:11,color:C.sub,marginBottom:8}}>Combined (Sales − COGS − business expenses) — not split by category</div>
        <TrendChart data={byCatChart} series={[{key:'netProfit',name:'Net Profit',color:C.green}]} height={196}/>
      </div>
    </div>

    <div style={{fontSize:16,fontWeight:800,color:C.txt,margin:'28px 0 4px'}}>Sales & Profit by Item Category (12mo)</div>
    <div style={{fontSize:11,color:C.sub,marginBottom:14}}>Every real item category, not just the Home/Lighter split above. Receipts aren't broken out this finely — see note above.</div>
    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
      <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
        <thead><tr style={{background:'#F6F8FA'}}>
          {['Category','Qty Sold','Sales','Gross Profit','Margin'].map((h,i)=><th key={i} style={{padding:'9px 12px',textAlign:i>0?'right':'left',fontSize:11,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,borderBottom:`1px solid ${C.bdr}`}}>{h}</th>)}
        </tr></thead>
        <tbody>
          {byFullCat.length===0&&<tr><td colSpan={5} style={{padding:'30px',textAlign:'center',color:C.muted}}>No sales in the last 12 months</td></tr>}
          {byFullCat.map((c,i)=><tr key={i} style={{borderBottom:`1px solid ${C.bdr}`}}>
            <td style={{padding:'9px 12px',fontWeight:600,color:C.txt}}>{c.cat}</td>
            <td style={{padding:'9px 12px',textAlign:'right',color:C.sub}}>{c.qty} pcs</td>
            <td style={{padding:'9px 12px',textAlign:'right',fontWeight:600,color:C.blue}}>{fmt(c.sales)}</td>
            <td style={{padding:'9px 12px',textAlign:'right',color:c.profit>=0?C.green:C.red}}>{fmt(c.profit)}</td>
            <td style={{padding:'9px 12px',textAlign:'right'}}><Badge v={c.margin+'%'} color={c.margin>25?'green':c.margin>15?'amber':'red'}/></td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </div>;
}

// ── PROFIT ANALYSIS (per-sale FIFO profit + interest-load, owner-only) ──────────
// Backed entirely by getSaleProfitAnalysis()/getCustomerProfitSummary() in
// store.js — see the comment above getSaleProfitAnalysis for the exact
// interest-load model (1%/month on traceable FIFO cost, over the gap between
// the supplier's weighted paid-date and the customer's weighted received-date;
// unpaid remainders are folded into "today" so the figure is a live number,
// and a negative load is a real float-benefit result, not an error).
function ProfitAnalysisModule(){
  const mobile=useIsMobile();
  const[ledgerParty,setLedgerParty]=useState(null);
  const[tab,setTab]=usePersistedTab('profit.tab','customer'); // 'customer' | 'sale' — request #144: these were one long page, split into tabs; persisted per request #130
  const[custSort,setCustSort]=usePersistedTab('profit.custSort','netMarginPct'); // 'netMarginPct' | 'netProfit' — request #143
  // Whole-business gross/net/true profit breakdown for a chosen date range
  // (request #26) — defaults to the current calendar month. Recomputed from
  // getProfitBreakdownInRange in store.js, which layers landed-cost gross
  // profit → net of business expenses → true profit net of interest burden,
  // the same three-step refinement spelled out in the request.
  const[brFrom,setBrFrom]=useState(today().slice(0,7)+'-01');
  const[brTo,setBrTo]=useState(today());
  const breakdown=useMemo(()=>getProfitBreakdownInRange(brFrom,brTo),
    [brFrom,brTo,state.sales.length,state.purchases.length,state.payments.length,state.supplierPayments.length,state.items.length,state.repairExpenses.length,state.txns.length,state.customCategories.length]);
  const sales=useMemo(()=>getSaleProfitAnalysis(),
    [state.sales.length,state.purchases.length,state.payments.length,state.supplierPayments.length,state.items.length,state.repairExpenses.length]);
  const customers=useMemo(()=>getCustomerProfitSummary(),[sales]);
  const[search,setSearch]=useState('');
  const filtered=useMemo(()=>!search?sales:sales.filter(s=>(s.partyName||'').toLowerCase().includes(search.toLowerCase())),[sales,search]);
  const totals=useMemo(()=>sales.reduce((s,r)=>({
    revenue:s.revenue+r.revenue, grossProfit:s.grossProfit+r.grossProfit,
    interestLoad:s.interestLoad+r.interestLoad, netProfit:s.netProfit+r.netProfit,
  }),{revenue:0,grossProfit:0,interestLoad:0,netProfit:0}),[sales]);
  // Request #128: sales still awaiting payment — their interest load is a
  // running figure (blended with "today"), not a final number, so surface
  // them separately with a running total rather than burying them in the
  // same list as fully-settled sales.
  const unsettledSales=useMemo(()=>sales.filter(s=>!s.settled),[sales]);
  const unsettledInterest=useMemo(()=>unsettledSales.reduce((s,r)=>s+r.interestLoad,0),[unsettledSales]);
  const unsettledRevenue=useMemo(()=>unsettledSales.reduce((s,r)=>s+r.revenue,0),[unsettledSales]);
  const unsettledInterestPct=unsettledRevenue>0?Math.round(unsettledInterest/unsettledRevenue*1000)/10:0;
  const bestCustomers=useMemo(()=>customers.filter(c=>c.orderCount>0).slice(0,8)
    .map(c=>({label:c.partyName,value:c.netMarginPct})),[customers]);
  const worstCustomers=useMemo(()=>[...customers].filter(c=>c.orderCount>0).reverse().slice(0,8)
    .map(c=>({label:c.partyName,value:c.netMarginPct})),[customers]);

  const saleCols=[
    {key:'date',label:'Date',render:r=>fmtD(r.date)},
    {key:'partyName',label:'Party',render:r=>{
      const p=state.parties.find(x=>x.id===r.partyId);
      return p?<span style={{color:C.blue,cursor:'pointer',textDecoration:'underline'}} onClick={e=>{e.stopPropagation();setLedgerParty(p);}}>{r.partyName}</span>:r.partyName;
    }},
    {key:'qty',label:'Qty',align:'right',render:r=>r.qty+' pcs',hideOnMobile:true},
    {key:'revenue',label:'Revenue',align:'right',render:r=>fmt(r.revenue)},
    {key:'grossProfit',label:'Gross Profit',align:'right',render:r=>r.costUnknown?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{color:r.grossProfit>=0?C.green:C.red}}>{fmt(r.grossProfit)}</span>,hideOnMobile:true},
    {key:'grossMarginPct',label:'Gross %',align:'right',render:r=>r.costUnknown?'—':<Badge v={r.grossMarginPct+'%'} color={r.grossMarginPct>25?'green':r.grossMarginPct>10?'amber':'red'}/>,hideOnMobile:true},
    {key:'interestLoad',label:'Interest Load',align:'right',render:r=>r.costUnknown?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<span style={{color:r.interestLoad>0?C.red:r.interestLoad<0?C.green:C.sub}}>{r.interestLoad===0?'—':fmt(r.interestLoad)}{!r.settled&&<span style={{fontSize:9}}> (so far)</span>}</span>},
    {key:'netProfit',label:'Net Profit',align:'right',render:r=>r.costUnknown?<span style={{color:C.muted,fontStyle:'italic'}}>unknown</span>:<b style={{color:r.netProfit>=0?C.green:C.red}}>{fmt(r.netProfit)}</b>},
    {key:'netMarginPct',label:'Net %',align:'right',render:r=>r.costUnknown?'—':<Badge v={r.netMarginPct+'%'} color={r.netMarginPct>25?'green':r.netMarginPct>10?'amber':'red'}/>},
  ];

  // Request #143: toggle sort between net margin % and net margin ₹ amount.
  const sortedCustomers=useMemo(()=>[...customers].sort((a,b)=>
    custSort==='netProfit'?b.netProfit-a.netProfit:b.netMarginPct-a.netMarginPct),[customers,custSort]);

  const custCols=[
    {key:'partyName',label:'Customer',render:c=>{
      const p=state.parties.find(x=>x.id===c.partyId);
      return p?<span style={{color:C.blue,cursor:'pointer',textDecoration:'underline'}} onClick={e=>{e.stopPropagation();setLedgerParty(p);}}>{c.partyName}</span>:c.partyName;
    }},
    {key:'orderCount',label:'Sales',align:'right',render:c=>c.orderCount},
    {key:'revenue',label:'Revenue',align:'right',render:c=>fmt(c.revenue),hideOnMobile:true},
    {key:'grossProfit',label:'Margin Earned',align:'right',render:c=><span style={{color:c.grossProfit>=0?C.green:C.red}}>{fmt(c.grossProfit)}</span>,hideOnMobile:true},
    {key:'grossMarginPct',label:'Gross %',align:'right',render:c=>c.grossMarginPct+'%',hideOnMobile:true},
    {key:'interestLoad',label:'Interest Load',align:'right',render:c=><span style={{color:c.interestLoad>0?C.red:c.interestLoad<0?C.green:C.sub}}>{c.interestLoad===0?'—':fmt(c.interestLoad)}</span>},
    {key:'netProfit',label:'True Margin',align:'right',render:c=><b style={{color:c.netProfit>=0?C.green:C.red}}>{fmt(c.netProfit)}</b>},
    {key:'netMarginPct',label:'Net Margin %',align:'right',render:c=><Badge v={c.netMarginPct+'%'} color={c.netMarginPct>25?'green':c.netMarginPct>10?'amber':'red'}/>},
  ];

  return <div>
    {ledgerParty&&<PartyLedger party={ledgerParty} onClose={()=>setLedgerParty(null)}/>}
    <SectionHead title="Profit Analysis" sub="Per-sale FIFO profit, adjusted for the financing cost of payment timing"/>

    <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'16px 18px',marginBottom:16}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-end',flexWrap:'wrap',gap:10,marginBottom:14}}>
        <div style={{fontSize:14,fontWeight:800,color:C.txt}}>Profit Breakdown — {fmtD(brFrom)} to {fmtD(brTo)}</div>
        <div style={{display:'flex',gap:8,alignItems:'flex-end',flexWrap:'wrap'}}>
          <div>
            <label style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>From</label>
            <input type="date" value={brFrom} onChange={e=>setBrFrom(e.target.value)} max={brTo||undefined}
              style={{padding:'6px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit'}}/>
          </div>
          <div>
            <label style={{fontSize:10,fontWeight:700,color:C.sub,textTransform:'uppercase',letterSpacing:.5,display:'block',marginBottom:3}}>To</label>
            <input type="date" value={brTo} onChange={e=>setBrTo(e.target.value)} min={brFrom||undefined}
              style={{padding:'6px 8px',borderRadius:6,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit'}}/>
          </div>
          <Btn onClick={()=>{setBrFrom(today().slice(0,7)+'-01');setBrTo(today());}} variant="secondary" size="sm">This Month</Btn>
        </div>
      </div>
      <div style={{display:'grid',gridTemplateColumns:mobile?'1fr 1fr':'repeat(3,1fr)',gap:10,marginBottom:10}}>
        <div style={{background:'#F9FAFB',borderRadius:7,padding:'10px 12px',border:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Gross Profit <span style={{fontWeight:400}}>(landing cost)</span></div>
          <div style={{fontSize:16,fontWeight:800,color:breakdown.grossProfit>=0?C.green:C.red}}>{fmtL(breakdown.grossProfit)}</div>
          <div style={{fontSize:11,color:C.sub,marginTop:1}}>{breakdown.grossMarginPct}% of revenue</div>
        </div>
        <div style={{background:'#F9FAFB',borderRadius:7,padding:'10px 12px',border:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Net Profit <span style={{fontWeight:400}}>(− business expenses)</span></div>
          <div style={{fontSize:16,fontWeight:800,color:breakdown.netProfit>=0?C.green:C.red}}>{fmtL(breakdown.netProfit)}</div>
          <div style={{fontSize:11,color:C.sub,marginTop:1}}>{breakdown.netMarginPct}% · − {fmtL(breakdown.businessExpenses)} expenses</div>
        </div>
        <div style={{background:'#F9FAFB',borderRadius:7,padding:'10px 12px',border:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>True Profit <span style={{fontWeight:400}}>(− interest burden)</span></div>
          <div style={{fontSize:16,fontWeight:800,color:breakdown.trueProfit>=0?C.green:C.red}}>{fmtL(breakdown.trueProfit)}</div>
          <div style={{fontSize:11,color:C.sub,marginTop:1}}>{breakdown.trueMarginPct}% · − {fmtL(breakdown.interestLoad)} interest</div>
        </div>
      </div>
      <div style={{fontSize:11,color:C.sub}}>
        Revenue {fmtL(breakdown.revenue)} over {breakdown.orderCount} sale{breakdown.orderCount===1?'':'s'}, landed cost {fmtL(breakdown.landedCost)} (purchase rate + apportioned transport/loading share).
        Non-business spend in this range: <b style={{color:C.txt}}>{fmtL(breakdown.nonBusinessExpenses)}</b> (personal/Ghar Kharch — not netted against business profit above).
      </div>
    </div>

    <div style={{display:'grid',gridTemplateColumns:mobile?'1fr 1fr':'repeat(4,1fr)',gap:10,marginBottom:12}}>
      <StatCard label="Revenue (all sales)" value={fmtL(totals.revenue)} color={C.blue}/>
      <StatCard label="Gross Profit" value={fmtL(totals.grossProfit)} color={totals.grossProfit>=0?C.green:C.red}/>
      <StatCard label="Total Interest Load" value={fmtL(totals.interestLoad)} sub={totals.interestLoad<0?'Net float benefit':'Financing cost'} color={totals.interestLoad>0?C.red:C.green}/>
      <StatCard label="Net Profit" value={fmtL(totals.netProfit)} color={totals.netProfit>=0?C.green:C.red}/>
    </div>
    <div style={{fontSize:11,color:C.sub,marginBottom:16}}>
      Interest load = 1% per month × the FIFO cost actually traceable to a logged purchase, over the gap between that
      purchase's own weighted paid-date and this sale's weighted received-date (both FIFO-matched against payments the
      same way the Business Intelligence category split is). Unpaid balances — on either side — are valued as if settled
      today, so the figure updates live as bills age. A negative load means the customer paid before the supplier had to
      be paid — this deal financed itself. Cost from stock with no traceable purchase (opening balance, or a return put
      back at current cost) is excluded from the interest calc but still counted in gross profit.
    </div>

    <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16,marginBottom:20}}>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:2}}>Best Net Margin Customers</div>
        <div style={{fontSize:11,color:C.sub,marginBottom:12}}>By net margin %, after interest load</div>
        <HBarChart rows={bestCustomers} color={C.green} valueFmt={v=>v+'%'}/>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,padding:'18px 20px'}}>
        <div style={{fontSize:14,fontWeight:700,color:C.txt,marginBottom:2}}>Worst Net Margin Customers</div>
        <div style={{fontSize:11,color:C.sub,marginBottom:12}}>Where interest load (slow payment) is hurting margin most</div>
        <HBarChart rows={worstCustomers} color={C.red} valueFmt={v=>v+'%'}/>
      </div>
    </div>

    {unsettledSales.length>0&&<div style={{background:'#FFFBEB',borderRadius:8,border:`1px solid ${C.amber||'#F59E0B'}40`,padding:'14px 18px',marginBottom:20}}>
      <div style={{fontSize:13,fontWeight:800,color:C.txt,marginBottom:6}}>Unsettled Sales — Running Interest Loss</div>
      <div style={{fontSize:11,color:C.sub,marginBottom:10}}>
        {unsettledSales.length} sale{unsettledSales.length>1?'s':''} (₹{fmtL(unsettledRevenue)} revenue) still awaiting full payment. Interest loss below is a live running total — it grows every day these stay unpaid, valued as if settled today.
      </div>
      <div style={{display:'flex',gap:18,flexWrap:'wrap',marginBottom:10}}>
        <div><div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Interest Lost So Far</div><div style={{fontSize:18,fontWeight:800,color:C.red}}>{fmtL(unsettledInterest)}</div></div>
        <div><div style={{fontSize:9,color:C.sub,textTransform:'uppercase',letterSpacing:.4}}>Interest Cost %</div><div style={{fontSize:18,fontWeight:800,color:C.red}}>{unsettledInterestPct}%</div><div style={{fontSize:10,color:C.sub}}>of unsettled revenue</div></div>
      </div>
      <CardTable mobile={mobile} rows={unsettledSales} keyFn={r=>r.saleId} emptyLabel=""
        onRowClick={r=>{const p=state.parties.find(x=>x.id===r.partyId);if(p)setLedgerParty(p);}}
        columns={[
          {key:'date',label:'Date',render:r=>fmtD(r.date)},
          {key:'partyName',label:'Party'},
          {key:'revenue',label:'Revenue',align:'right',render:r=>fmt(r.revenue)},
          {key:'unsettledAmt',label:'Still Unpaid',align:'right',render:r=><span style={{color:C.amber||'#B45309'}}>{fmt(r.unsettledAmt)}</span>},
          {key:'daysToPayment',label:'Days Outstanding',align:'right',render:r=>r.daysToPayment+'d'},
          {key:'interestLoad',label:'Interest Lost (so far)',align:'right',render:r=><span style={{color:C.red,fontWeight:700}}>{fmt(r.interestLoad)}</span>},
        ]}/>
    </div>}

    <div style={{display:'flex',gap:4,borderBottom:`1.5px solid ${C.bdr}`,marginBottom:16}}>
      <button onClick={()=>setTab('customer')} style={{padding:'10px 18px',border:'none',background:'transparent',cursor:'pointer',fontFamily:'inherit',fontSize:14,fontWeight:tab==='customer'?700:400,color:tab==='customer'?C.blue:C.sub,borderBottom:tab==='customer'?`2px solid ${C.blue}`:'2px solid transparent',marginBottom:-1}}>Profit per Customer</button>
      <button onClick={()=>setTab('sale')} style={{padding:'10px 18px',border:'none',background:'transparent',cursor:'pointer',fontFamily:'inherit',fontSize:14,fontWeight:tab==='sale'?700:400,color:tab==='sale'?C.blue:C.sub,borderBottom:tab==='sale'?`2px solid ${C.blue}`:'2px solid transparent',marginBottom:-1}}>Profit per Sale</button>
    </div>

    {tab==='customer'&&<>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10,flexWrap:'wrap',gap:8}}>
        <div style={{fontSize:16,fontWeight:800,color:C.txt}}>Profit per Customer</div>
        <div style={{display:'flex',gap:6,alignItems:'center'}}>
          <span style={{fontSize:11,color:C.sub}}>Sort by</span>
          <Btn onClick={()=>setCustSort('netMarginPct')} variant={custSort==='netMarginPct'?'primary':'secondary'} size="sm">Net %</Btn>
          <Btn onClick={()=>setCustSort('netProfit')} variant={custSort==='netProfit'?'primary':'secondary'} size="sm">Net ₹</Btn>
        </div>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden',marginBottom:24}}>
        <CardTable columns={custCols} rows={sortedCustomers} mobile={mobile} keyFn={c=>c.partyId} emptyLabel="No sales yet"/>
      </div>
    </>}

    {tab==='sale'&&<>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10,flexWrap:'wrap',gap:8}}>
        <div style={{fontSize:16,fontWeight:800,color:C.txt}}>Profit per Sale</div>
        <div style={{width:200}}><Inp placeholder="Search customer…" value={search} onChange={setSearch}/></div>
      </div>
      <div style={{background:C.surf,borderRadius:8,border:`1px solid ${C.bdr}`,overflow:'hidden'}}>
        <CardTable columns={saleCols} rows={filtered.slice(0,200)} mobile={mobile} keyFn={r=>r.saleId} emptyLabel="No sales yet"/>
      </div>
      {filtered.length>200&&<div style={{fontSize:11,color:C.sub,marginTop:8,textAlign:'center'}}>Showing most recent 200 of {filtered.length} sales — narrow with search to see older ones.</div>}
    </>}
  </div>;
}

// ── LOGIN (cloud sync gate) ─────────────────────────────────────────────────────
// Only rendered when a Supabase project is configured for this build AND no
// session is cached yet — a dev checkout with no VITE_SUPABASE_* env vars
// set skips this entirely and runs purely local, same as before this
// feature existed. One sign-in per device/browser; session persists after
// that (Supabase's client stores it in localStorage itself).
function LoginScreen({ onSignedIn, onOffline }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    if (!email || !password) { setErr('Enter email and password'); return; }
    setBusy(true); setErr('');
    try {
      await DB.signIn(email.trim(), password);
      onSignedIn(email.trim());
    } catch (e) {
      setErr(e.message || 'Sign in failed');
    } finally {
      setBusy(false);
    }
  };

  return <div style={{display:'flex',alignItems:'center',justifyContent:'center',height:'100vh',background:C.bg}}>
    <form onSubmit={submit} style={{width:320,background:C.surf,borderRadius:12,border:`1px solid ${C.bdr}`,padding:28,boxShadow:'0 4px 20px rgba(0,0,0,0.06)'}}>
      <div style={{textAlign:'center',marginBottom:20}}>
        <div style={{fontSize:32,marginBottom:8}}>🔥</div>
        <div style={{fontSize:15,fontWeight:700,color:C.txt}}>Upkaran ERP</div>
        <div style={{fontSize:12,color:C.sub,marginTop:4}}>Sign in to sync your data on this device</div>
      </div>
      <div style={{marginBottom:12}}>
        <label style={{display:'block',fontSize:12,fontWeight:600,color:C.sub,marginBottom:4}}>Email</label>
        <input type="email" value={email} onChange={e=>setEmail(e.target.value)} autoComplete="username" autoFocus
          style={{width:'100%',padding:'9px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
      </div>
      <div style={{marginBottom:16}}>
        <label style={{display:'block',fontSize:12,fontWeight:600,color:C.sub,marginBottom:4}}>Password</label>
        <input type="password" value={password} onChange={e=>setPassword(e.target.value)} autoComplete="current-password"
          style={{width:'100%',padding:'9px 12px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:13,outline:'none',fontFamily:'inherit',boxSizing:'border-box'}}/>
      </div>
      {err && <div style={{fontSize:12,color:C.red,marginBottom:12}}>{err}</div>}
      <button type="submit" disabled={busy} style={{width:'100%',padding:'10px 0',borderRadius:7,border:'none',background:C.blue,color:'#fff',fontSize:13,fontWeight:700,cursor:busy?'default':'pointer',opacity:busy?0.7:1,fontFamily:'inherit'}}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
      {err && onOffline && /egress|quota|restricted|network|fetch|offline|timeout|unavailable/i.test(err) && (()=>{ let ok=false; try{ ok=!!localStorage.getItem('data:parties'); }catch{} return ok; })() &&
        <div style={{marginTop:14,paddingTop:14,borderTop:`1px solid ${C.bdr}`}}>
          <div style={{fontSize:11,color:C.sub,marginBottom:8}}>The cloud can't be reached right now. You can keep working with the data saved on this device — new entries are held here and sent to the cloud the next time you sign in.</div>
          <button type="button" onClick={()=>onOffline(email.trim())} style={{width:'100%',padding:'9px 0',borderRadius:7,border:`1.5px solid ${C.bdr}`,background:C.surf,color:C.txt,fontSize:13,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>Continue offline with this device's data</button>
        </div>}
    </form>
  </div>;
}

// ── APP ───────────────────────────────────────────────────────────────────────
function App(){
  const initialMod=(window.location.hash||'').slice(1);
  const[mod,setMod]=useState(NAV.some(n=>n.id===initialMod)?initialMod:'dashboard');
  const[ready,setReady]=useState(false);
  // null = checking cached session, false = show LoginScreen, true = proceed.
  // Stays `true` immediately when this build has no Supabase project
  // configured (supabase===null) — cloud sync is opt-in, a plain checkout
  // still runs fully local with no login gate at all.
  const[authed,setAuthed]=useState(!supabase);
  const mobile=useIsMobile();
  const lockOn=useLockEnabled();   // shows the 🔒 button in the sidebar only when App lock is set up
  // Desktop: true = sidebar expanded (220px) vs collapsed to icon rail (56px).
  // Mobile: true = drawer open vs closed — starts closed so it doesn't cover
  // the screen on load.
  const[sideOpen,setSideOpen]=useState(()=>window.innerWidth>=MOBILE_BREAKPOINT);

  // DB.initSync() pulls this device's latest cross-device snapshot into
  // localStorage BEFORE store.js's loadAll() reads it back out — so a
  // brand-new device sees the real synced data on its very first load
  // instead of seed data. No-op when cloud sync isn't configured.
  // email (from the Supabase session, when present) is stashed on state for
  // computeRole()/useRole() to resolve against state.users, and
  // ensureOwnerBootstrap writes the very first users row once state.users
  // has actually loaded — so the first-ever signed-in account on this
  // project becomes a durable Owner row instead of just an implicit default.
  const bootAfterAuth=(email)=>{
    state.currentUserEmail=email||'';
    try{ if(email)localStorage.setItem('__lastEmail',email); }catch{}
    DB.initSync().then(loadAll).then(()=>{ ensureOwnerBootstrap(email); setReady(true); startBackups(); });
  };

  // Tracks which signed-in user we've already run the full boot sequence
  // for. Supabase's client re-fires onAuthStateChange on things that
  // aren't a genuine new sign-in — a token refresh, or a tab regaining
  // focus/visibility re-checking the session — not just on real sign-in.
  // bootAfterAuth()'s DB.initSync() does an unconditional "remote wins"
  // bulk pull of the whole kv_store table into localStorage/state; re-
  // running it on one of those spurious re-fires can race a local write
  // that hasn't finished pushing to Supabase yet (e.g. a Sales Order just
  // saved, then the user alt-tabs to WhatsApp to send it to dispatch and
  // back) and silently overwrite it with a stale snapshot — that's what
  // was causing newly-created Sales Orders to "disappear". Only re-run the
  // full boot when the signed-in account actually changed.
  const bootedUidRef=useRef(null);

  useEffect(()=>{
    if(!supabase){ bootAfterAuth(); return; }
    DB.getSession().then(session=>{
      if(session){
        setAuthed(true);
        bootedUidRef.current=session.user?.id||session.user?.email||null;
        bootAfterAuth(session.user?.email);
      } else setAuthed(false);
    });
    return DB.onAuthChange(session=>{
      if(!session)return;
      setAuthed(true);
      const uid=session.user?.id||session.user?.email||null;
      if(uid&&uid===bootedUidRef.current)return; // same account still signed in — skip the destructive re-pull
      bootedUidRef.current=uid;
      bootAfterAuth(session.user?.email);
    });
  },[]);

  // Real #hash routing — lets ctrl/cmd/middle-click on a sidebar link open
  // that module in a new browser tab (which reads the hash on load below),
  // instead of only supporting in-tab SPA navigation.
  useEffect(()=>{
    const onHashChange=()=>{
      const id=(window.location.hash||'').slice(1);
      if(NAV.some(n=>n.id===id))setMod(id);
    };
    window.addEventListener('hashchange',onHashChange);
    return()=>window.removeEventListener('hashchange',onHashChange);
  },[]);

  // Cross-tab live refresh — a change saved in another tab (now easy to open
  // via the hash-routed nav links above) pulls its state slice back in via
  // store.js's storage-event listener; remounting the active module here
  // picks it up without the user having to hit F5.
  const[liveTick,setLiveTick]=useState(0);
  const[,setSoftTick]=useState(0);
  // A change from ANOTHER tab/device normally remounts the active screen so it shows fresh data. But if a
  // data-entry form is holding unsaved work (a half-entered sale, purchase, account entry), remounting
  // would wipe it — so then the screen only re-renders in place (stock figures etc. still refresh).
  useEffect(()=>{
    onFormsCleared=()=>setLiveTick(t=>t+1);
    const unsub=subscribeLive(()=>{
      if(isExternalNotify()&&unsavedForms.size>0){refreshWhenFormsClear=true;setSoftTick(t=>t+1);}
      else setLiveTick(t=>t+1);
    });
    return()=>{unsub();onFormsCleared=null;};
  },[]);

  // Lifted out of OrdersModule on purpose: a handler that calls save.orders()
  // (e.g. finishing a new Sales Order, or marking one Dispatched) and then
  // opens a result modal in the SAME handler — setDispatchOrder/setReviewOrder/
  // setDoneSale right after save.orders() — used to lose that modal, because
  // save.orders() calls notifyLive() -> bumps liveTick right here in App() ->
  // changes the key on the <div> below -> React discards the OrdersModule
  // instance that was mid-handler and mounts a brand-new one with fresh
  // (null) state, dropping the just-set "show this modal" update along with
  // it. Holding this state in App() instead means it survives that remount
  // (App() itself never remounts — only the keyed child div does), so the
  // modal shows up like it should. See OrdersModule below, which now takes
  // these as props instead of owning them locally.
  const[dispatchOrder,setDispatchOrder]=useState(null);
  const[reviewOrder,setReviewOrder]=useState(null);
  const[doneSale,setDoneSale]=useState(null);

  // useRole() must be called unconditionally, on every render, before any
  // early return below — it calls useState/useEffect internally, so calling
  // it only AFTER the authed/ready gates (as it used to be) meant App()
  // called a different number of hooks on the "show LoginScreen"/"loading"
  // renders vs. the fully-booted render, which is exactly React error #310
  // ("Rendered fewer hooks than expected"). Hoisted here, alongside this
  // function's other hooks, fixes that.
  const role=useRole();

  if(authed===false)return <LoginScreen onSignedIn={(email)=>{setAuthed(true);bootAfterAuth(email);}} onOffline={(typed)=>{
    // Cloud unreachable: open on this device's own data only (no cloud pull, no backups); unsent changes stay queued.
    let last=''; try{ last=localStorage.getItem('__lastEmail')||typed||''; }catch{ last=typed||''; }
    state.currentUserEmail=last; setAuthed(true); loadAll().then(()=>setReady(true));
  }}/>;

  if(!ready)return <div style={{display:'flex',alignItems:'center',justifyContent:'center',height:'100vh',background:C.bg}}>
    <div style={{textAlign:'center'}}>
      <div style={{fontSize:32,marginBottom:8}}>🔥</div>
      <div style={{fontSize:14,color:C.sub}}>Loading Upkaran ERP…</div>
    </div>
  </div>;

  const nav=id=>{window.location.hash=id;setMod(id);if(mobile)setSideOpen(false);};
  const visibleNav=NAV.filter(n=>role==='owner'||!OWNER_ONLY_NAV.has(n.id));

  const renderMod=()=>{
    switch(mod){
      case'dashboard': return <Dashboard navigate={nav}
        reviewOrder={reviewOrder} setReviewOrder={setReviewOrder}
        doneSale={doneSale} setDoneSale={setDoneSale}/>;
      case'sale':      return <SaleEntry/>;
      case'orders':    return <OrdersModule navigate={nav}
        dispatchOrder={dispatchOrder} setDispatchOrder={setDispatchOrder}
        reviewOrder={reviewOrder} setReviewOrder={setReviewOrder}
        doneSale={doneSale} setDoneSale={setDoneSale}/>;
      case'outstanding':return <Outstanding/>;
      case'sales-followup':return <SalesFollowupModule/>;
      case'parties':   return <PartyMasters/>;
      case'items':     return <ItemMasters/>;
      case'accounts':   return role==='owner'?<AccountsModule/>:<RestrictedAccess/>;
      case'reports':    return role==='owner'?<ReportsModule/>:<RestrictedAccess/>;
      case'insights':   return role==='owner'?<BusinessIntelligence/>:<RestrictedAccess/>;
      case'profit':     return role==='owner'?<ProfitAnalysisModule/>:<RestrictedAccess/>;
      case'team':       return role==='owner'?<TeamModule/>:<RestrictedAccess/>;
      case'sourcing':   return role==='owner'?<SourcingModule/>:<RestrictedAccess/>;
      case'agent':      return role==='owner'?<AgentModule/>:<RestrictedAccess/>;
      case'sales-log':  return <SalesLog/>;
      case'deliveries': return <DeliveriesModule/>;
      case'purch-log':  return <PurchLog/>;
      case'settings':   return <Settings/>;
      default:         return <Dashboard navigate={nav}
        reviewOrder={reviewOrder} setReviewOrder={setReviewOrder}
        doneSale={doneSale} setDoneSale={setDoneSale}/>;
    }
  };

  const hasDueFU=state.followups.some(f=>f.status==='open'&&f.followUpDate&&f.followUpDate<=today());

  return <div style={{display:'flex',height:'100vh',background:C.bg,fontFamily:'-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',overflow:'hidden'}}>
    {/* Sidebar */}
    {mobile&&sideOpen&&(
      <div onClick={()=>setSideOpen(false)} style={{position:'fixed',inset:0,
        background:'rgba(0,0,0,0.45)',zIndex:199}}/>
    )}
    {(!mobile||sideOpen)&&(
      <div style={{width:mobile?220:(sideOpen?220:56),background:'#0A0E1A',display:'flex',flexDirection:'column',
        flexShrink:0,transition:mobile?'none':'width .18s ease',overflow:'hidden',borderRight:'1px solid #1a2035',
        ...(mobile?{position:'fixed',top:0,left:0,height:'100vh',zIndex:200,boxShadow:'4px 0 24px rgba(0,0,0,0.3)'}:{})}}>
        {/* Logo */}
        <div style={{height:52,display:'flex',alignItems:'center',padding:'0 13px',
          gap:10,justifyContent:sideOpen?'flex-start':'center',borderBottom:'1px solid #1a2035',flexShrink:0}}>
          <img src={`${import.meta.env.BASE_URL}icon-192-v2.png`} alt="Upkaran" width={30} height={30}
            style={{borderRadius:8,flexShrink:0,cursor:'pointer',objectFit:'cover'}}
            onClick={()=>setSideOpen(o=>!o)}/>
          {sideOpen&&<div>
            <div style={{fontSize:14,fontWeight:800,color:'#FFFFFF',letterSpacing:-.4,whiteSpace:'nowrap'}}>Upkaran</div>
            <div style={{fontSize:9,color:'rgba(255,255,255,.28)',whiteSpace:'nowrap',letterSpacing:.5}}>ERP v{APP_VERSION}</div>
          </div>}
        </div>
        {/* Nav */}
        <nav style={{padding:'8px 6px',flex:1,overflowY:'auto'}}>
          {visibleNav.map(n=>{
            const active=mod===n.id;
            const dot=n.id==='outstanding'&&hasDueFU;
            return <a key={n.id} href={'#'+n.id} onClick={()=>{if(mobile)setSideOpen(false);}} style={{
              width:'100%',display:'flex',alignItems:'center',textDecoration:'none',boxSizing:'border-box',
              gap:sideOpen?11:0,justifyContent:sideOpen?'flex-start':'center',
              padding:sideOpen?'9px 11px':'9px 0',
              borderRadius:7,border:'none',marginBottom:1,cursor:'pointer',fontFamily:'inherit',
              fontSize:13,fontWeight:active?600:400,
              background:active?'rgba(37,99,235,0.2)':'transparent',
              color:active?'#60A5FA':'rgba(255,255,255,.38)',
              boxShadow:active?'inset 3px 0 0 #2563EB':'none',
              transition:'background .12s,color .12s'}}>
              <span style={{width:20,display:'flex',alignItems:'center',justifyContent:'center',
                flexShrink:0,position:'relative',
                color:active?'#60A5FA':'rgba(255,255,255,.4)'}}>
                {n.icon}
                {dot&&<span style={{position:'absolute',top:-4,right:-5,width:7,height:7,
                  borderRadius:'50%',background:'#F59E0B',border:'2px solid #0A0E1A'}}/>}
              </span>
              {sideOpen&&<span style={{whiteSpace:'nowrap'}}>{n.label}</span>}
            </a>;
          })}
        </nav>
        {/* Footer */}
        <div style={{borderTop:'1px solid #1a2035',padding:'10px 10px',
          display:'flex',alignItems:'center',gap:8,flexShrink:0,
          justifyContent:sideOpen?'space-between':'center'}}>
          {sideOpen&&<div style={{minWidth:0}}>
            <div style={{fontSize:11,fontWeight:600,color:'rgba(255,255,255,.6)',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>Pratik Agrawal</div>
            <div style={{fontSize:10,color:'rgba(255,255,255,.25)'}}>Raipur · CG</div>
          </div>}
          {lockOn&&<button onClick={lockNow} title="Lock now" aria-label="Lock now"
            style={{background:'rgba(255,255,255,.07)',border:'none',borderRadius:6,cursor:'pointer',padding:'4px 7px',color:'rgba(255,255,255,.55)',flexShrink:0,fontSize:13}}>🔒</button>}
          <button onClick={()=>setSideOpen(o=>!o)} title={sideOpen?'Collapse':'Expand'}
            style={{background:'rgba(255,255,255,.07)',border:'none',borderRadius:6,
              cursor:'pointer',padding:'5px 7px',display:'flex',alignItems:'center',
              color:'rgba(255,255,255,.4)',flexShrink:0}}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              {sideOpen?<path d="M15 18l-6-6 6-6"/>:<path d="M9 18l6-6-6-6"/>}
            </svg>
          </button>
        </div>
      </div>
    )}

    {/* Main */}
    <div style={{flex:1,display:'flex',flexDirection:'column',overflow:'hidden'}}>
      {/* Top bar */}
      <div style={{padding:mobile?'0 14px':'0 24px',height:52,display:'flex',alignItems:'center',justifyContent:'space-between',background:C.surf,borderBottom:`1px solid ${C.bdr}`,flexShrink:0,gap:8}}>
        <div style={{display:'flex',alignItems:'center',gap:mobile?8:10,minWidth:0}}>
          {mobile&&<button onClick={()=>setSideOpen(o=>!o)} style={{background:'none',border:'none',cursor:'pointer',fontSize:18,color:C.sub,flexShrink:0,padding:0}}>☰</button>}
          <span style={{fontSize:mobile?13:14,fontWeight:700,color:C.txt,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{NAV.find(n=>n.id===mod)?.label||'Dashboard'}</span>
        </div>
      </div>

      <SyncBanner/>

      {/* Content */}
      <div style={{flex:1,overflowY:'auto',padding:mobile?'16px 14px 80px 14px':20}}>
        <div key={mod+'#'+liveTick}>{renderMod()}</div>
      </div>
    </div>

    {/* Mobile bottom tabs — curated 4-item set (BOTTOM_NAV), not all of NAV */}
    {mobile&&<div style={{position:'fixed',bottom:0,left:0,right:0,background:C.surf,borderTop:`1px solid ${C.bdr}`,boxShadow:'0 -2px 10px rgba(0,0,0,.05)',display:'flex',padding:'6px 0 calc(4px + env(safe-area-inset-bottom))',zIndex:100}}>
      {BOTTOM_NAV.filter(n=>role==='owner'||!OWNER_ONLY_NAV.has(n.id)).map(n=>{
        const active=mod===n.id;
        return <a key={n.id} href={'#'+n.id} style={{flex:1,display:'flex',flexDirection:'column',alignItems:'center',gap:3,padding:'2px 0',background:'none',border:'none',textDecoration:'none',cursor:'pointer',fontFamily:'inherit',position:'relative'}}>
          <span style={{display:'flex',alignItems:'center',justifyContent:'center',width:40,height:26,borderRadius:14,background:active?C.blue+'15':'transparent',color:active?C.blue:C.muted,transition:'background .15s'}}>{n.icon}</span>
          <span style={{fontSize:10,fontWeight:active?700:500,color:active?C.blue:C.muted}}>{n.label}</span>
          {n.id==='outstanding'&&hasDueFU&&<span style={{position:'absolute',top:0,right:'28%',width:7,height:7,borderRadius:'50%',background:C.amber,border:`1.5px solid ${C.surf}`}}/>}
        </a>;
      })}
    </div>}

    {/* Rendered here (outside the key={mod+'#'+liveTick} div above) so a
        save.orders() call made while opening one of these doesn't wipe it
        out from under itself — see the comment by their state declarations
        above. */}
    {dispatchOrder&&<DispatchPreviewModal order={dispatchOrder} onClose={()=>setDispatchOrder(null)}/>}
    {reviewOrder&&<ReviewOrderModal order={reviewOrder} onClose={()=>setReviewOrder(null)} onSaved={sale=>{setReviewOrder(null);setDoneSale(sale);}}/>}
    {doneSale&&<InvoiceModal sale={doneSale} party={state.parties.find(p=>p.id===doneSale.partyId)||{name:doneSale.partyName,phone:''}} onClose={()=>setDoneSale(null)}/>}
  </div>;
}

// Shared UI primitives, reused by Sourcing.jsx (which imports them back from
// here — a circular import, harmless because they're only used at render time).
export { Btn, IconBtn, Inp, Sel, Modal, Grid2, SectionHead, StatCard, Chip, Badge, CardTable, useToast, useIsMobile, usePersistedTab, AccountsModule };

export default App;

// "Send a WhatsApp on this date": the agent puts it on that day in its calendar (or the next open day if that one is
// full or closed). It still goes out only after you approve that day in WhatsApp Agent.
function FuWaOption({wa,setWa,text,setText}){
  return <div style={{marginTop:8}}>
    <label style={{display:'flex',gap:6,alignItems:'center',fontSize:12,color:C.txt,cursor:'pointer'}}>
      <input type="checkbox" checked={wa} onChange={e=>setWa(e.target.checked)}/>📲 Send a WhatsApp automatically on this date
    </label>
    {wa&&<><textarea value={text} onChange={e=>setText(e.target.value)} rows={2} maxLength={1000}
      placeholder="Message (optional) — leave empty and the agent writes it with the latest figures for that day"
      style={{width:'100%',boxSizing:'border-box',marginTop:6,padding:'7px 10px',borderRadius:7,border:`1.5px solid ${C.bdr}`,fontSize:12,fontFamily:'inherit',outline:'none',color:C.txt,resize:'vertical'}}/>
    <div style={{fontSize:11,color:C.sub,marginTop:2}}>It appears in WhatsApp Agent → calendar on that day and goes out once you approve the day.</div></>}
  </div>;
}

// Credit control: before giving more goods on credit to a customer whose oldest unpaid bill is 90+ days old, show it and ask.
export const CREDIT_RISK_DAYS=90;
export function creditRisk(party){
  if(!party||party.type==='supplier'||party.type==='transporter')return null;
  const open=getPartyBills(party).filter(b=>b.remaining>0.5);
  if(!open.length)return null;
  const dated=open.filter(b=>b.date>='2000'), oldest=dated.length?Math.max(...dated.map(b=>b.daysSince)):null, oldBal=open.some(b=>b.date<'2000');
  const pending=open.reduce((s,b)=>s+b.remaining,0);
  if(!(oldBal||(oldest!==null&&oldest>=CREDIT_RISK_DAYS)))return null;
  return {pending,oldest,oldBal,count:open.length};
}
function CreditRiskBanner({party}){
  const r=creditRisk(party); if(!r)return null;
  return <div style={{marginTop:8,padding:'8px 12px',borderRadius:7,background:C.redSoft,border:`1px solid ${C.red}55`,color:C.red,fontSize:12,fontWeight:600}}>
    ⚠️ {fmt(r.pending)} pending{r.oldest!==null?` · oldest bill ${r.oldest} days old`:''}{r.oldBal?' · includes old balance':''}. Check before giving more credit.
  </div>;
}
function confirmCreditRisk(party){
  const r=creditRisk(party); if(!r)return true;
  return window.confirm(`${party.name} has ${fmt(r.pending)} pending${r.oldest!==null?`, oldest bill ${r.oldest} days old`:''}${r.oldBal?' (includes old balance)':''}.\n\nGive more goods on credit anyway?`);
}
