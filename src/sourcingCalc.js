// ─────────────────────────────────────────────────────────────────────────────
// Sourcing price engine — pure functions, no React, no state access.
//
// Walks a vendor quote down to our landing cost and up to a selling price:
//
//   quoted price (MRP or dealer price)
//     − distributor discount %
//     − additional / scheme discount %   (applied on the already-reduced price)
//     − cash discount %                  (applied on the already-reduced price)
//     = net price
//     GST: either already inside the quoted price ("included") or added on top
//     = invoice price (incl. GST)
//     + freight (% of taxable value, ₹ per pc, or ₹ per pack)
//     = landing cost incl. GST (what actually leaves our bank)
//     = landing cost ex-GST     (what it costs us once input credit is claimed)
//   effective landing cost = ex-GST if we claim input credit, else incl. GST
//     → selling price from margin % (margin on sale, like the rest of the ERP,
//       or markup on cost) → + GST on sale = billed price
//
// Everything is computed PER PIECE, then multiplied up to a pack. Prices
// quoted per pack are divided by pcs-per-pack first.
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_SETTINGS = {
  marginPct: null,      // no assumed margin: a fixed-margin vendor shows no selling price until a margin is entered
  marginMode: 'markup', // 'markup' = margin as % on landing cost, 'onsale' = margin as % of the (ex-GST) selling price
  gstPct: 18,
  itc: true,            // we claim GST input credit → ex-GST landing cost is our real cost
  budget: 0,
  dealerDiscPct: 0,     // discount we give our dealers, as % of MRP — sets our selling price
};

// Terms that can be set on a vendor (default for all its products) and
// overridden on a single product. `undefined`/null/'' means "inherit".
export const TERM_KEYS = ['basis', 'distPct', 'addlPct', 'cashPct', 'transDiscPct', 'mrpDiscPct', 'mrpMultiple', 'gstPct', 'gstIncl', 'freightMode', 'freightVal', 'marginPct', 'dealerDiscPct', 'discMode', 'landingGst', 'sellMethod', 'marginBase'];

export const has = v => v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && isNaN(v));
export const num = v => { if (!has(v)) return null; const n = Number(v); return isNaN(n) ? null : n; };
const n0 = v => num(v) ?? 0;
const pick = (...vals) => { for (const v of vals) if (has(v)) return v; return undefined; };

// Resolve one term: product override → vendor default → global default → built-in.
export function resolveTerms(product, vendor, settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const ov = product?.ov || {};
  const vt = vendor?.terms || {};
  const src = key => has(ov[key]) ? 'product' : has(vt[key]) ? 'vendor' : 'default';
  const t = {
    basis:       pick(ov.basis, vt.basis, 'auto'),                 // 'auto' | 'mrp' | 'dealer'
    distPct:     n0(pick(ov.distPct, vt.distPct, 0)),
    addlPct:     n0(pick(ov.addlPct, vt.addlPct, 0)),
    cashPct:     n0(pick(ov.cashPct, vt.cashPct, 0)),
    transDiscPct: n0(pick(ov.transDiscPct, vt.transDiscPct, 0)),   // vendor's discount towards transportation
    mrpMultiple: n0(pick(ov.mrpMultiple, vt.mrpMultiple, 0)),       // for lists with no MRP at all: MRP = dealer price × this
    mrpDiscPct:  n0(pick(ov.mrpDiscPct, vt.mrpDiscPct, 0)),         // for lists that print only an MRP: dealer price = MRP less this %
    gstPct:      n0(pick(ov.gstPct, vt.gstPct, s.gstPct)),
    gstIncl:     pick(ov.gstIncl, vt.gstIncl, 'auto'),             // 'auto' | 'incl' | 'excl'
    freightMode: pick(ov.freightMode, vt.freightMode, 'none'),     // 'none' | 'pct' | 'pc' | 'pack'
    freightVal:  n0(pick(ov.freightVal, vt.freightVal, 0)),
    marginPct:   n0(pick(ov.marginPct, vt.marginPct, s.marginPct)),
    marginSet:   has(pick(ov.marginPct, vt.marginPct, s.marginPct)),     // has a fixed margin actually been entered?
    marginMode:  s.marginMode,
    // How OUR selling price is arrived at: 'mrp' = MRP less the dealer discount we give; 'margin' = a fixed margin over landing cost
    // (for vendors whose dealer price does not track the MRP consistently).
    sellMethod:  pick(ov.sellMethod, vt.sellMethod, 'mrp'),
    marginBase:  pick(ov.marginBase, vt.marginBase, s.marginMode === 'onsale' ? 'sale' : 'cost'),   // fixed margin is a % on 'cost' (landing cost) or of 'sale' (ex-GST selling price)
    dealerDiscPct: n0(pick(ov.dealerDiscPct, vt.dealerDiscPct, s.dealerDiscPct, 0)), // discount WE give our dealers, as % of MRP
    discMode:    pick(ov.discMode, vt.discMode, 'seq'),            // 'seq' = each discount on the running price, 'flat' = each on the list price
    // Whether landing cost carries GST. 'incl' = GST is part of our cost (no input credit);
    // 'excl' = we claim input credit so cost is ex-GST; blank = follow the global setting.
    itc:         (() => { const l = pick(ov.landingGst, vt.landingGst, ''); return l === 'incl' ? false : l === 'excl' ? true : s.itc !== false; })(),
  };
  t._src = Object.fromEntries(TERM_KEYS.map(k => [k, src(k)]));
  return t;
}

const r2 = x => (x == null ? null : Math.round(x * 100) / 100);

// Returns null when there is no usable price at all.
export function computePrice(product, vendor, settings) {
  const t = resolveTerms(product, vendor, settings);
  const packQty = Math.max(1, n0(product?.packQty) || 1);
  const perDiv = product?.quotedPer === 'pack' ? packQty : 1; // quoted per pack → per pc
  let mrpPc = num(product?.mrp) != null ? num(product.mrp) / perDiv : null;
  let dealerPc = num(product?.dealer) != null ? num(product.dealer) / perDiv : null;
  const warnings = [];
  // A list with only an MRP: the dealer price is MRP less the vendor's stated % (and carries GST, like the MRP).
  const dealerDerived = dealerPc == null && mrpPc != null && t.mrpDiscPct > 0;
  if (dealerDerived) dealerPc = mrpPc * (1 - t.mrpDiscPct / 100);
  // A list with only a dealer rate: MRP is the vendor's stated multiple of it.
  const mrpDerived = mrpPc == null && dealerPc != null && t.mrpMultiple > 0;
  if (mrpDerived) mrpPc = dealerPc * t.mrpMultiple;

  let basis = t.basis;
  if (dealerDerived) basis = 'dealer';
  else if (basis === 'auto') basis = dealerPc != null ? 'dealer' : 'mrp';
  if (basis === 'dealer' && dealerPc == null) { if (mrpPc != null) { warnings.push('Dealer price missing — discounts applied on MRP'); basis = 'mrp'; } }
  if (basis === 'mrp' && mrpPc == null) { if (dealerPc != null) { warnings.push('MRP missing — discounts applied on dealer price'); basis = 'dealer'; } }
  const base = basis === 'mrp' ? mrpPc : dealerPc;
  if (base == null || base <= 0) return null;

  // GST treatment of the quoted price. Indian MRP is always GST-inclusive by
  // law; a dealer price is usually quoted before GST. 'auto' follows that.
  const gstIncluded = t.gstIncl === 'incl' ? true : t.gstIncl === 'excl' ? false : (basis === 'mrp' || dealerDerived);
  const g = t.gstPct / 100;

  // Discounts come off the list price (which carries GST when `gstIncluded`).
  const seq = t.discMode !== 'flat';
  let run = base;
  const take = pct => { const a = (seq ? run : base) * pct / 100; run -= a; return a; };
  const distAmt = take(t.distPct);
  const addlAmt = take(t.addlPct);
  const cashAmt = take(t.cashPct);
  const transDiscAmt = take(t.transDiscPct);
  const net = run;

  let taxable, gstAmt, invoice;
  if (gstIncluded) { invoice = net; taxable = net / (1 + g); gstAmt = invoice - taxable; }
  else { taxable = net; gstAmt = net * g; invoice = net + gstAmt; }

  let freight = 0;
  if (t.freightMode === 'pct') freight = taxable * t.freightVal / 100;
  else if (t.freightMode === 'pc') freight = t.freightVal;
  else if (t.freightMode === 'pack') freight = t.freightVal / packQty;

  // Landing cost = our purchase price (after the vendor's discounts, GST included) + the transport we bear.
  const landingIncl = invoice + freight;
  const landingEx = taxable + freight;      // same thing without the GST inside the purchase price (used to compare vendors)
  const cost = landingIncl;

  // Selling side. Our selling price to dealers = MRP − the dealer discount we give (% of MRP). It is GST-inclusive.
  // Items with no MRP cannot work this way and fall back to a target margin % on the ex-GST cost.
  const m = t.marginPct / 100;
  let sellEx = null, sellIncl = null, dealerDiscAmt = null, sellMode = 'none', impliedDiscPct = null;
  if (mrpPc != null && t.sellMethod !== 'margin') {
    sellMode = 'mrp';
    dealerDiscAmt = mrpPc * t.dealerDiscPct / 100;
    sellIncl = mrpPc - dealerDiscAmt;
    sellEx = sellIncl / (1 + g);                                   // back-calculate the GST inside the selling price
  } else {
    // Fixed margin over what the goods cost us — either chosen for this vendor, or because there is no MRP to work from.
    // On landing cost: profit = margin × landing cost.  Of selling price: profit = margin × (ex-GST) selling price.
    sellMode = 'margin';
    if (!t.marginSet) sellEx = null;                                     // nothing entered yet — do not assume one
    else if (t.marginBase === 'sale') { if (m < 1) sellEx = landingEx / (1 - m); }
    else sellEx = landingEx + m * landingIncl;
    if (sellEx != null) sellIncl = sellEx * (1 + g);
    if (sellIncl != null && mrpPc != null) { dealerDiscAmt = mrpPc - sellIncl; impliedDiscPct = dealerDiscAmt / mrpPc * 100; }   // what discount off MRP this price amounts to
  }
  const dealerNet = sellIncl;                                      // kept for older callers: price our dealer pays

  // GST on the way out and the way in. The GST we collect on the sale (output) is only partly covered by the GST
  // we paid on the purchase (input, back-calculated from the purchase price) — the difference is paid to the
  // government, so it is a real cost of this sale. True profit takes it out.
  const gstIn = gstAmt;
  const gstOut = sellIncl != null ? sellIncl - sellEx : null;
  const gstPayable = gstOut != null ? gstOut - gstIn : null;
  const trueCost = gstPayable != null ? landingIncl + gstPayable : null;
  const marginAmt = sellIncl != null ? sellIncl - trueCost : null;  // = ex-GST selling price − ex-GST landing cost

  // What the margin would be if we could only sell at MRP (MRP is GST-inclusive)
  let marginAtMrpEx = null, marginAtMrpExPct = null;
  if (mrpPc != null) {
    const sellAtMrpEx = mrpPc / (1 + g);
    marginAtMrpEx = sellAtMrpEx - landingEx;
    marginAtMrpExPct = sellAtMrpEx > 0 ? marginAtMrpEx / sellAtMrpEx * 100 : null;
  }
  const marginAtMrp = marginAtMrpEx, marginAtMrpPct = marginAtMrpExPct;
  if (marginAmt != null && marginAmt < 0) warnings.push('True profit is negative — our selling price does not cover landing cost plus GST payable at this dealer discount');
  if (mrpPc != null && dealerPc != null && dealerPc > mrpPc) warnings.push('Dealer price is higher than MRP — check the figures');
  const needsMargin = sellMode === 'margin' && !t.marginSet;
  if (sellMode === 'margin' && mrpPc != null && sellIncl != null && sellIncl > mrpPc + 0.005) warnings.push('Selling price at this fixed margin is above the MRP');

  // Price-sheet figures: everything on a GST-inclusive footing, in the order the sheet reads.
  const f = gstIncluded ? 1 : (1 + g);
  const listIncl = base * f;
  const sheet = {
    listIncl, gstOnList: listIncl - listIncl / (1 + g),
    dist: distAmt * f, addl: addlAmt * f, cash: cashAmt * f, transDisc: transDiscAmt * f,
    purchase: net * f,                       // our purchase price: dealer price after the vendor's discounts (GST included)
    transportCharge: freight, landing: landingIncl,
  };

  const pctMrp = x => (mrpPc ? x / mrpPc * 100 : null);

  return {
    t, basis, gstIncluded, packQty, warnings, dealerDerived, mrpDerived,
    mrpPc, dealerPc, base,
    distAmt, addlAmt, cashAmt, transDiscAmt, net, sheet,
    taxable, gstAmt, invoice, freight,
    landingIncl, landingEx, cost,
    sellEx, sellIncl, marginAmt, dealerDiscAmt, dealerNet, sellMode, impliedDiscPct, needsMargin,
    gstIn, gstOut, gstPayable, trueCost,
    marginPctOnSale: sellEx ? marginAmt / sellEx * 100 : null,         // true profit as % of our (ex-GST) selling price
    markupPct: (marginAmt != null && cost) ? marginAmt / cost * 100 : null,                   // true profit as % of landing cost
    marginAtMrp, marginAtMrpPct, marginAtMrpEx, marginAtMrpExPct,
    pct: {
      base: pctMrp(base), dist: pctMrp(distAmt), addl: pctMrp(addlAmt), cash: pctMrp(cashAmt), net: pctMrp(net),
      taxable: pctMrp(taxable), gst: pctMrp(gstAmt), invoice: pctMrp(invoice), freight: pctMrp(freight),
      landingIncl: pctMrp(landingIncl), landingEx: pctMrp(landingEx), cost: pctMrp(cost),
      sellEx: sellEx != null ? pctMrp(sellEx) : null, sellIncl: sellIncl != null ? pctMrp(sellIncl) : null,
      margin: marginAmt != null ? pctMrp(marginAmt) : null,
    },
  };
}

// Selling price for an arbitrary target margin %, same cost — only for items with no MRP.
export function sellAtMargin(calc, marginPct) {
  if (!calc) return null;
  const m = marginPct / 100;
  const sellEx = calc.t.marginBase === 'sale' ? (m < 1 ? calc.landingEx / (1 - m) : null) : calc.landingEx + m * calc.landingIncl;
  if (sellEx == null) return null;
  const sellIncl = sellEx * (1 + calc.t.gstPct / 100);
  return { sellEx, sellIncl, marginAmt: sellEx - calc.landingEx, pctMrp: calc.mrpPc ? sellIncl / calc.mrpPc * 100 : null };
}

// Selling price and TRUE profit for an arbitrary dealer discount (% of MRP) — for the 'if we change the discount' strip.
export function sellAtDealerDisc(calc, discPct) {
  if (!calc || calc.mrpPc == null) return null;
  const g = 1 + calc.t.gstPct / 100;
  const sellIncl = calc.mrpPc * (1 - discPct / 100);
  const sellEx = sellIncl / g;
  const gstOut = sellIncl - sellEx, gstPayable = gstOut - calc.gstIn;
  const profit = sellIncl - (calc.landingIncl + gstPayable);
  return { sellIncl, sellEx, discAmt: calc.mrpPc * discPct / 100, gstOut, gstPayable, profit, onCost: calc.landingIncl ? profit / calc.landingIncl * 100 : null, onSale: sellEx ? profit / sellEx * 100 : null };
}

export function computeLine(calc, packs) {
  const q = n0(packs);
  if (!calc || q <= 0) return { packs: q, pcs: 0, taxable: 0, gst: 0, freight: 0, payable: 0, effCost: 0, revenueEx: 0, margin: 0, gstPayable: 0 };
  const pcs = q * calc.packQty;
  return {
    packs: q, pcs,
    taxable: calc.taxable * pcs,
    gst: calc.gstAmt * pcs,
    freight: calc.freight * pcs,
    payable: calc.landingIncl * pcs,   // cash we pay: invoice incl. GST + freight
    effCost: calc.cost * pcs,
    revenueEx: (calc.sellEx || 0) * pcs,
    margin: (calc.marginAmt || 0) * pcs,
    gstPayable: (calc.gstPayable || 0) * pcs,   // net GST we will owe on resale (output − input)
  };
}

// Totals per vendor + grand total for a set of lines.
// `lines`: [{ product, vendor, calc, packs }]. A vendor's lump-sum freight
// (one consignment charge) is added once if it has any line in the set.
export function computePlan(lines, vendors) {
  const byVendor = new Map();
  for (const l of lines) {
    const vid = l.vendor?.id || '_';
    if (!byVendor.has(vid)) byVendor.set(vid, { vendor: l.vendor, lines: [] });
    byVendor.get(vid).lines.push({ ...l, money: computeLine(l.calc, l.packs) });
  }
  const groups = [];
  const grand = { taxable: 0, gst: 0, freight: 0, lump: 0, payable: 0, advance: 0, effCost: 0, revenueEx: 0, margin: 0, pcs: 0, packs: 0, skus: 0, gstPayable: 0 };
  for (const g of byVendor.values()) {
    const sum = g.lines.reduce((a, l) => {
      for (const k of ['taxable', 'gst', 'freight', 'payable', 'effCost', 'revenueEx', 'margin', 'pcs', 'packs', 'gstPayable']) a[k] += l.money[k];
      return a;
    }, { taxable: 0, gst: 0, freight: 0, payable: 0, effCost: 0, revenueEx: 0, margin: 0, pcs: 0, packs: 0, gstPayable: 0 });
    const lump = n0(g.vendor?.lumpFreight);
    const goods = sum.payable;                 // invoice + per-line freight
    const payable = goods + lump;
    const advPct = has(g.vendor?.advancePct) ? Math.min(100, Math.max(0, n0(g.vendor.advancePct))) : 100;
    const mov = n0(g.vendor?.minOrder);
    const out = {
      vendor: g.vendor, lines: g.lines, ...sum, lump, goods, payable, advPct,
      advance: payable * advPct / 100, balance: payable - payable * advPct / 100,
      mov, belowMov: mov > 0 && goods < mov, movShort: mov > 0 ? Math.max(0, mov - goods) : 0,
      effCost: sum.effCost + lump,          // lump freight is a cost too (ex-GST assumed)
      margin: sum.margin - lump,
    };
    groups.push(out);
    for (const k of ['taxable', 'gst', 'freight', 'payable', 'advance', 'effCost', 'revenueEx', 'margin', 'pcs', 'packs', 'gstPayable']) grand[k] += out[k];
    grand.lump += lump;
    grand.skus += g.lines.length;
  }
  groups.sort((a, b) => (a.vendor?.name || '').localeCompare(b.vendor?.name || ''));
  return { groups, grand };
}
