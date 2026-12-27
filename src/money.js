export function uid() {
  return Math.random().toString(36).substring(2, 9)
}

export function calculateBucketSpentYTD(subId, accountTxns) {
  const year = String(new Date().getFullYear())
  return accountTxns
    .filter(t => t.subAccountId === subId && t.direction === 'out' && String(t.date || '').startsWith(year))
    .reduce((sum, t) => sum + Number(t.amount || 0), 0)
}

export function fmtTZS(amount) {
  const n = Number(amount || 0)
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'decimal',
      minimumFractionDigits: 0,
      maximumFractionDigits: 0
    }).format(n)
  } catch {
    return Math.round(n).toLocaleString()
  }
}

// Whole days and months between two dates like 2026-12-27.
export function daysBetween(a, b) {
  return Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 86400000));
}

export function monthsBetween(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.max(0, (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0));
}

export function monthKey(dStr) {
  const d = new Date(dStr)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

// The date on this device's calendar. toISOString() would give the date in London,
// which is still yesterday here until 3 AM.
export function toISODate(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function todayISO() {
  return toISODate(new Date())
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return toISODate(new Date(y, m - 1, d + days))
}

// Same day in another month, or that month's last day when it's shorter (31 Jan to 28 Feb).
export function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const lastDay = new Date(y, m + months, 0).getDate()
  return toISODate(new Date(y, m - 1 + months, Math.min(d, lastDay)))
}

export function fmtCompact(amount) {
  const n = Number(amount || 0);
  if (Math.abs(n) >= 1_000_000_000) {
    return (n / 1_000_000_000).toFixed(1) + 'B';
  }
  if (Math.abs(n) >= 1_000_000) {
    return (n / 1_000_000).toFixed(1) + 'M';
  }
  return fmtTZS(amount);
}

// Oldest first. Entries are stored newest first, so on the same day the one saved
// first comes first. A sale of more than is held waits for that day's purchases,
// which were saved after it.
function inTradeOrder(txns) {
  const waiting = [...txns].reverse().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const ordered = [];
  let held = 0;
  while (waiting.length) {
    let next = 0;
    if (waiting[0].kind === "sale" && Number(waiting[0].quantity || 0) > held) {
      const purchase = waiting.findIndex(t => t.date === waiting[0].date && t.kind === "purchase");
      if (purchase > 0) next = purchase;
    }
    const [t] = waiting.splice(next, 1);
    if (t.kind === "purchase") held += Number(t.quantity || 0);
    else if (t.kind === "sale") held -= Number(t.quantity || 0);
    ordered.push(t);
  }
  return ordered;
}

/**
 * Calculates asset metrics including Cost Basis, Market Value, and Realized Gains.
 * Uses Weighted Average Cost (WAC) method.
 *
 * @param {Object} account - The account object
 * @param {Array} accountTxns - All account transactions (will be filtered for this account)
 * @param {Object} group - The group object (to check if type is 'asset')
 * @returns {Object} { hasData, qty, unitPrice, costBasis, marketValue, value, realizedGain, realizedGains: [] }
 */
export function calculateAssetMetrics(account, accountTxns, groupType, dateLimit = null) {
  if (groupType !== "asset") return { hasData: false };

  let txns = accountTxns.filter((t) => t.accountId === account.id);
  if (dateLimit) {
    txns = txns.filter(t => t.date <= dateLimit);
  }
  const purchases = txns.filter((t) => t.kind === "purchase");
  const sales = txns.filter((t) => t.kind === "sale");
  const valuations = txns
    .filter((t) => t.kind === "valuation")
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  // Calculate Weighted Average Cost and Uninvested Cash
  const sortedTxns = inTradeOrder(txns);
  let runningQty = 0;
  let runningCost = 0;
  let totalRealizedGain = 0;
  let uninvestedCash = 0;
  const realizedGains = []; // { date, amount }

  for (const t of sortedTxns) {
    if (t.kind === "purchase") {
      const q = Number(t.quantity || 0);
      const cost = Number(t.amount || 0); // Amount matches total + fee
      runningQty += q;
      runningCost += cost;
    } else if (t.kind === "sale") {
      const q = Number(t.quantity || 0);
      const proceeds = Number(t.amount || 0);
      if (runningQty > 0) {
        const avg = runningCost / runningQty;
        // WAC logic
        const costOfSold = avg * q;
        runningCost -= costOfSold;
        runningQty -= q;

        const gain = proceeds - costOfSold;
        totalRealizedGain += gain;
        realizedGains.push({
          date: t.date,
          amount: gain,
          accountId: account.id,
          symbol: account.name,
          category: t.category || 'Capital Gains'
        });
      }
    } else if (t.kind !== "valuation") {
      // General cash movements (transfers, deposits, adjustments)
      const amt = Number(t.amount || 0);
      if (t.direction === "in") {
        uninvestedCash += amt;
      } else if (t.direction === "out") {
        uninvestedCash -= amt;
      }
    }
  }

  const avgPrice = runningQty > 0 ? runningCost / runningQty : 0;
  const qty = runningQty;

  const latestVal = valuations.reduce((acc, t) => (!acc || t.date >= acc.date ? t : acc), null);
  const latestPurchase = purchases.reduce((acc, t) => (!acc || t.date >= acc.date ? t : acc), null);
  const latestSale = sales.reduce((acc, t) => (!acc || t.date >= acc.date ? t : acc), null);

  // Pick the most recent price event across valuations, sales, and purchases
  const priceEvents = [latestVal, latestSale, latestPurchase].filter(Boolean);
  const latestPriceEvent = priceEvents.reduce(
    (best, t) => (!best || t.date > best.date ? t : best),
    null
  );
  const unit = latestPriceEvent?.unit || "";
  const unitPrice = Number(latestPriceEvent?.unitPrice || avgPrice || 0);

  return {
    hasData: true,
    qty: Math.max(qty, 0),
    unit,
    unitPrice,
    avgPrice: Math.max(0, avgPrice),
    costBasis: Math.max(0, runningCost) + uninvestedCash, // Accounting Value + Cash
    marketValue: (unitPrice * Math.max(qty, 0)) + uninvestedCash, // Market Value + Cash
    value: (unitPrice * Math.max(qty, 0)) + uninvestedCash, // Backward compat
    uninvestedCash,
    realizedGain: totalRealizedGain,
    realizedGains // Array of { date, amount }
  };
}

/**
 * Calculates current lending metrics for a savings account.
 * Lent = (Transfers OUT to Loan accounts) - (Transfers IN from Loan accounts)
 */
export function calculateSavingsMetrics(account, accountTxns, allAccounts, actualBalance) {
  const txns = accountTxns.filter(t => t.accountId === account.id && t.kind === 'txn');
  let netLent = 0;

  for (const t of txns) {
    if (t.relatedAccountId) {
      const related = allAccounts.find(a => a.id === t.relatedAccountId);
      // Check if related account is a loan-type account
      if (related && (related.groupType === 'loan' || related.type === 'loan')) {
        const amt = Number(t.amount || 0);
        if (t.direction === 'out') netLent += amt;
        else if (t.direction === 'in') netLent -= amt;
      }
    }
  }

  // Use the calculated liquid balance passed from the UI
  const owned = Number(actualBalance || 0);

  // Sum up planned expenses and budgets
  const plans = Array.isArray(account.plans) ? account.plans : [];
  const planned = plans.reduce((s, p) => s + Number(p.amount || 0), 0);

  return {
    owned,
    lent: Math.max(0, netLent), // Ensure we don't show negative lending
    planned,
    total: owned + Math.max(0, netLent)
  };
}

// Interest on 1 shilling owed from one date to another, at a yearly `rate` (0.12 = 12%).
function interestPerUnit(type, rate, from, to) {
  if (to <= from) return 0;
  if (type !== "compound") return rate * (daysBetween(from, to) / 365);
  const months = monthsBetween(from, to);
  const compounded = Math.pow(1 + rate / 12, months);
  return compounded * (1 + (rate / 365) * daysBetween(addMonths(from, months), to)) - 1;
}

// Interest on one loan or credit up to `asOf`. A payback stops earning interest from
// the day it was made, and nothing more is added once it is all paid back.
export function accruedInterest(entry, asOf = todayISO()) {
  const rate = Number(entry.creditRate || 0) / 100;
  const start = entry.interestStartDate;
  if (!rate || !start || entry.creditType === "none") return 0;

  const paybacks = (entry.paidBack || [])
    .filter(p => p.date && p.date <= asOf)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let owed = Number(entry.amount || 0);
  let end = asOf;
  for (const p of paybacks) {
    owed -= Number(p.amount || 0);
    if (owed <= 0) { end = p.date; break; }
  }

  const interest = (amount, from) => amount * interestPerUnit(entry.creditType, rate, from, end);
  return paybacks.reduce(
    (sum, p) => sum - interest(Number(p.amount || 0), p.date > start ? p.date : start),
    interest(Number(entry.amount || 0), start)
  );
}

export function computeAccruedForAccount(account, accountTxns, balanceType = 'current', asOf = todayISO()) {
  return accountTxns
    .filter(t => t.accountId === account.id && t.kind === "credit" && (balanceType !== 'current' || t.date <= asOf))
    .reduce((sum, t) => sum + accruedInterest(t, asOf), 0);
}

const signedAmount = (t) => t.direction === 'in' ? Number(t.amount || 0) : t.direction === 'out' ? -Number(t.amount || 0) : 0;

// A sub-account's balance today: its stored balance without entries dated later.
// Entries with no known sub-account belong to Unallocated, or the first one.
export function computeSubAccountBalance(account, sub, accountTxns, asOf = todayISO()) {
  const subs = account.subAccounts;
  const fallbackId = (subs.find(s => s.isUnallocated) || subs[0]).id;
  return accountTxns
    .filter(t => t.accountId === account.id && t.date > asOf)
    .filter(t => (subs.some(s => s.id === t.subAccountId) ? t.subAccountId : fallbackId) === sub.id)
    .reduce((b, t) => b - signedAmount(t), Number(sub.balance || 0));
}

/**
 * Computes an account's balance from its transactions, mirroring the ledger
 * logic used across Accounts/AccountDetail so both stay in sync.
 */
// `asOf` (YYYY-MM-DD) values a 'current' balance as of that date instead of today, by
// undoing every entry dated after it.
export function computeAccountBalance(account, accountTxns, groups, balanceType = 'current', ignoreLedgerFilter = false, asOf = null) {
  const today = asOf || todayISO();
  const subs = Array.isArray(account.subAccounts) ? account.subAccounts : [];

  // Sub-accounts hold the money when there are any; entries always name the account.
  let base = subs.length > 0
    ? subs.reduce((s, sub) => s + Number(sub.balance || 0), 0)
    : Number(account.balance || 0);
  if (balanceType === 'current') {
    for (const t of accountTxns) {
      if (t.accountId === account.id && t.date > today) base -= signedAmount(t);
    }
  }

  const group = groups.find((g) => g.id === account.groupId);
  const groupType = account.accountType || group?.type;

  // Fixed: Savings accounts should sum their transactions (Allocations, etc)
  if (group?.metaCategory === 'savings') {
    if (subs.length > 0) return base;
    let cleanBase = 0;
    const txns = accountTxns.filter(t => t.accountId === account.id);
    for (const t of txns) {
      if (balanceType === 'current' && t.date > today) continue;
      const amt = Number(t.amount || 0);
      if (t.direction === 'in') cleanBase += amt;
      if (t.direction === 'out') cleanBase -= amt;
    }
    return cleanBase;
  }

  if (groupType === "credit") return base + computeAccruedForAccount(account, accountTxns, balanceType, today);

  if (groupType === "asset") {
    // If account has subaccounts, trust the base sum (which filters subs by ledger)
    if (subs.length > 0) return base;

    // Fix ledger corruption: Dynamically calculate raw base from valid cash-flow transactions
    let cleanBase = 0;
    const txns = accountTxns.filter(t => t.accountId === account.id);
    for (const t of txns) {
      if (t.kind === 'valuation') continue;
      if (balanceType === 'current' && t.date > today) continue;
      const amt = Number(t.amount || 0);
      if (t.direction === 'in') cleanBase += amt;
      if (t.direction === 'out') cleanBase -= amt;
    }

    const info = calculateAssetMetrics(account, accountTxns, groupType, balanceType === 'current' ? today : null);
    if (info.hasData) {
      const uninvestedCash = cleanBase - (info.costBasis || 0) + (info.realizedGain || 0);
      return (info.value || 0) + uninvestedCash;
    }
  }

  return base;
}
