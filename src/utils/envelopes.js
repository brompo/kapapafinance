import { computeIncome } from './pipeline.js'
import { getGrowthPercentForMonth, getBudgetForMonth } from './ledger.js'

// Distribution is automatic: whenever Income is recognized (a Collection), it
// cascades through Upkeep (sum of Expense budgets) -> Lifestyle buckets (priority
// order, each capped by its own budget) -> Growth pools (split by percent of
// whatever's left) — same math as the original budget cascade, just computed fresh
// for each month of history so it can feed a rolling Balance. None of this touches
// any real Account — only real Expenditure (type 'expense'/'allocation'/'growth'
// ledger transactions, entered in Transactions) does that.
// Upkeep's target isn't month-versioned like allocation/growth budgets are —
// it's just the current sum of Expense category budgets, applied uniformly
// whichever month is being looked at.
function upkeepTargetFor(ledger) {
  const expenseCats = ledger?.categories?.expense || []
  const expenseMeta = ledger?.categoryMeta?.expense || {}
  return expenseCats.reduce((s, name) => s + Number(expenseMeta[name]?.budget || 0), 0)
}

function cascadeForMonth(ledger, monthKey) {
  const monthTxns = (ledger?.txns || []).filter(t => (t.date || '').startsWith(monthKey))
  const { collectionRows } = computeIncome(monthTxns)

  const bucketNames = ledger?.categories?.allocation || []
  const growthNames = ledger?.categories?.growth || []
  // An income entry can carry a `routeTo` override ({ type, name }) that sends
  // its whole net amount to one bucket instead of the cascade. A route pointing
  // at a bucket that no longer exists is ignored and falls back to the cascade.
  const isValidRoute = (r) => {
    const rt = r.routeTo
    if (!rt) return false
    if (rt.type === 'upkeep') return true
    if (rt.type === 'allocation') return bucketNames.includes(rt.name)
    if (rt.type === 'growth') return growthNames.includes(rt.name)
    return false
  }
  const routedRows = collectionRows.filter(r => r.net > 0 && isValidRoute(r))
  const autoRows = collectionRows.filter(r => r.net > 0 && !isValidRoute(r))
  const autoIncome = autoRows.reduce((s, r) => s + r.net, 0)
  let available = Math.max(0, autoIncome)

  const upkeepTarget = upkeepTargetFor(ledger)
  let upkeepDistributed = Math.min(upkeepTarget, available)
  available -= upkeepDistributed

  const allocationMeta = ledger?.categoryMeta?.allocation || {}
  const buckets = bucketNames
    .map(name => ({
      name,
      target: getBudgetForMonth(allocationMeta[name], monthKey),
      priority: Number.isFinite(Number(allocationMeta[name]?.priority)) ? Number(allocationMeta[name].priority) : Infinity
    }))
    .sort((a, b) => a.priority - b.priority)

  const lifestyleDistributed = {}
  for (const b of buckets) {
    const amt = Math.min(b.target, available)
    lifestyleDistributed[b.name] = amt
    available -= amt
  }

  const growthPoolAmount = available
  const growthMeta = ledger?.categoryMeta?.growth || {}
  const growthDistributed = {}
  // A Growth pool flagged fundsUpkeep is a silent backstop: its share of the
  // surplus never accumulates in its own balance — it's tracked separately as
  // a Balance component of Upkeep instead (Upkeep's Balance = Distribution +
  // this redirected amount - Expenditure), rather than folded into Upkeep's
  // own Distribution figure, so the two stay visible as separate lines.
  const growthFundingUpkeep = {}
  // The Growth split follows the percent in effect on the day each income
  // entry landed (percents can change mid-month), so the month's surplus is
  // apportioned across its auto-distributed entries by their share of income.
  let growthUnallocated = 0
  for (const name of growthNames) {
    growthDistributed[name] = 0
    growthFundingUpkeep[name] = 0
  }
  for (const row of autoRows) {
    const share = autoIncome > 0 ? growthPoolAmount * (row.net / autoIncome) : 0
    let usedPercent = 0
    for (const name of growthNames) {
      const percent = getGrowthPercentForMonth(growthMeta[name], row.date || monthKey)
      const amt = share * (percent / 100)
      if (growthMeta[name]?.fundsUpkeep) growthFundingUpkeep[name] += amt
      else growthDistributed[name] += amt
      usedPercent += percent
    }
    // Whatever fraction of Growth pools' percentages doesn't add up to 100% sits
    // here unassigned — same money, just not yet routed to a pool.
    growthUnallocated += share * (Math.max(0, 100 - usedPercent) / 100)
  }

  // Routed entries skip the cascade entirely and land straight in their bucket.
  for (const row of routedRows) {
    const { type, name } = row.routeTo
    if (type === 'upkeep') upkeepDistributed += row.net
    else if (type === 'allocation') lifestyleDistributed[name] = (lifestyleDistributed[name] || 0) + row.net
    else if (growthMeta[name]?.fundsUpkeep) growthFundingUpkeep[name] += row.net
    else growthDistributed[name] += row.net
  }

  return { upkeepDistributed, lifestyleDistributed, growthDistributed, growthFundingUpkeep, growthUnallocated }
}

// The expense a reimbursement pays back, while that expense still exists.
export function reimbursedTxn(t, txnById) {
  return t.reimbursementOf ? txnById.get(t.reimbursementOf) : undefined
}

// Money that came back counts as negative spending in the bucket it was spent from,
// on the day it reached the account, so the bucket and the account move together.
function withReimbursements(txns) {
  const txnById = new Map(txns.map(t => [t.id, t]))
  return txns.map(t => {
    const spent = reimbursedTxn(t, txnById)
    return spent ? { type: spent.type, category: spent.category, date: t.date, amount: -Number(t.amount || 0) } : t
  })
}

// `period` is either a month key ("2026-07") or a year key ("2026") — its length
// (7 vs 4) tells us which. "This period" figures match on that prefix; the
// cumulative Balance always cuts off at the end of that period's last month,
// since Balance rolls over regardless of which granularity you're viewing.
export function computeEnvelopeSummary(ledger, period) {
  const txns = ledger?.txns || []
  const cutoffMonth = period.length === 4 ? `${period}-12` : period
  const inPeriod = (d) => !!d && d.slice(0, period.length) === period
  const thruPeriod = (d) => !!d && d.slice(0, 7) <= cutoffMonth
  const monthInPeriod = (m) => m.slice(0, period.length) === period

  const spending = withReimbursements(txns)
  const sumTxn = (type, category, dateFilter) =>
    spending
      .filter(t => t.type === type && (category == null || t.category === category) && dateFilter(t.date))
      .reduce((s, t) => s + Number(t.amount || 0), 0)

  // Only months that actually recognized some income can contribute a non-zero
  // cascade result, so this is safe to use as the full set of months to sum.
  const months = [...new Set(
    txns
      .filter(t => (t.type === 'collection' || (t.type === 'income' && !t.reimbursementOf)) && t.date)
      .map(t => t.date.slice(0, 7))
  )].filter(m => m <= cutoffMonth).sort()

  let upkeepDistributedCum = 0
  let upkeepDistributedThisPeriod = 0
  const lifestyleCum = {}, lifestyleThisPeriod = {}
  const growthCum = {}, growthThisPeriod = {}
  const growthFundingUpkeepCum = {}, growthFundingUpkeepThisPeriod = {}
  let growthUnallocatedCum = 0, growthUnallocatedThisPeriod = 0

  for (const m of months) {
    const { upkeepDistributed, lifestyleDistributed, growthDistributed, growthFundingUpkeep, growthUnallocated } = cascadeForMonth(ledger, m)
    upkeepDistributedCum += upkeepDistributed
    if (monthInPeriod(m)) upkeepDistributedThisPeriod += upkeepDistributed
    for (const [name, amt] of Object.entries(lifestyleDistributed)) {
      lifestyleCum[name] = (lifestyleCum[name] || 0) + amt
      if (monthInPeriod(m)) lifestyleThisPeriod[name] = (lifestyleThisPeriod[name] || 0) + amt
    }
    for (const [name, amt] of Object.entries(growthDistributed)) {
      growthCum[name] = (growthCum[name] || 0) + amt
      if (monthInPeriod(m)) growthThisPeriod[name] = (growthThisPeriod[name] || 0) + amt
    }
    for (const [name, amt] of Object.entries(growthFundingUpkeep)) {
      growthFundingUpkeepCum[name] = (growthFundingUpkeepCum[name] || 0) + amt
      if (monthInPeriod(m)) growthFundingUpkeepThisPeriod[name] = (growthFundingUpkeepThisPeriod[name] || 0) + amt
    }
    growthUnallocatedCum += growthUnallocated
    if (monthInPeriod(m)) growthUnallocatedThisPeriod += growthUnallocated
  }

  const growthMeta = ledger?.categoryMeta?.growth || {}
  const flaggedGrowthNames = (ledger?.categories?.growth || []).filter(n => !!growthMeta[n]?.fundsUpkeep)

  // A fundsUpkeep pool's real spend (e.g. legacy transactions recorded before
  // it was flagged) counts against Upkeep's spend too, not its own — the pool
  // no longer keeps an independent balance once flagged.
  const upkeepSpentTotal = sumTxn('expense', null, thruPeriod)
    + flaggedGrowthNames.reduce((s, name) => s + sumTxn('growth', name, thruPeriod), 0)
  const upkeepSpentThisPeriod = sumTxn('expense', null, inPeriod)
    + flaggedGrowthNames.reduce((s, name) => s + sumTxn('growth', name, inPeriod), 0)
  const upkeepFundedByGrowthCum = flaggedGrowthNames.reduce((s, name) => s + (growthFundingUpkeepCum[name] || 0), 0)
  const upkeepFundedByGrowthThisPeriod = flaggedGrowthNames.reduce((s, name) => s + (growthFundingUpkeepThisPeriod[name] || 0), 0)
  // A fundsUpkeep pool's own Balance is frozen at its Opening Balance (see
  // `growth` below) rather than accumulating — that standing reserve is a
  // live backstop for Upkeep, not a one-time transfer, so it's folded into
  // Upkeep's Balance on every recompute (not just the monthly redirected
  // slice), the same way it stays folded into the pool's own frozen Balance.
  const upkeepFundedByGrowthReserve = flaggedGrowthNames.reduce((s, name) => s + Number(growthMeta[name]?.openingBalance || 0), 0)
  // Balance = Distribution (Upkeep's own budget-based cascade) + the flagged
  // Growth pool's redirected amount + its standing reserve - Expenditure.
  // All feed the same rolling Balance, but stay separate, individually-displayed
  // lines going in.
  const upkeepBalance = upkeepDistributedCum + upkeepFundedByGrowthCum + upkeepFundedByGrowthReserve - upkeepSpentTotal
  // Target isn't derived from the income-driven `months` list above (a month
  // with zero income recorded so far would simply be absent from it) — it's
  // owed regardless of whether any income has landed yet, so it's computed
  // straight from the current Expense budgets and scaled to how many months
  // this period spans (1 for a month view, 12 for a year view).
  const upkeepTargetThisPeriod = upkeepTargetFor(ledger) * (period.length === 4 ? 12 : 1)
  const upkeep = {
    distributedThisPeriod: upkeepDistributedThisPeriod,
    fundedByGrowthThisPeriod: upkeepFundedByGrowthThisPeriod,
    targetThisPeriod: upkeepTargetThisPeriod,
    spentThisPeriod: upkeepSpentThisPeriod,
    spentTotal: upkeepSpentTotal,
    balance: upkeepBalance,
    broughtForward: upkeepBalance - (upkeepDistributedThisPeriod + upkeepFundedByGrowthThisPeriod) + upkeepSpentThisPeriod
  }

  const allocationMetaForBudget = ledger?.categoryMeta?.allocation || {}
  const lifestyle = (ledger?.categories?.allocation || []).map(name => {
    const spentTotal = sumTxn('allocation', name, thruPeriod)
    const spentThisPeriod = sumTxn('allocation', name, inPeriod)
    const distributedThisPeriod = lifestyleThisPeriod[name] || 0
    // Opening Balance is a one-time correction for money that already existed
    // in a bucket before this app started tracking distributions — it's just
    // added on top of the cascade math rather than requiring backfilled txns.
    const openingBalance = Number(allocationMetaForBudget[name]?.openingBalance || 0)
    const balance = openingBalance + (lifestyleCum[name] || 0) - spentTotal
    return {
      name,
      budget: getBudgetForMonth(allocationMetaForBudget[name], cutoffMonth),
      distributedThisPeriod,
      spentThisPeriod,
      spentTotal,
      balance,
      broughtForward: balance - distributedThisPeriod + spentThisPeriod
    }
  })

  const growth = (ledger?.categories?.growth || []).map(name => {
    const fundsUpkeep = !!growthMeta[name]?.fundsUpkeep
    const spentTotal = sumTxn('growth', name, thruPeriod)
    const spentThisPeriod = sumTxn('growth', name, inPeriod)
    const distributedThisPeriod = growthThisPeriod[name] || 0
    const openingBalance = Number(growthMeta[name]?.openingBalance || 0)
    // A fundsUpkeep pool's growthCum is always 0 (its share is redirected to
    // Upkeep at the cascade level), and its spend counts against Upkeep too —
    // so its own Balance is frozen at just its Opening Balance.
    const balance = fundsUpkeep ? openingBalance : openingBalance + (growthCum[name] || 0) - spentTotal
    return {
      name,
      percent: getGrowthPercentForMonth(growthMeta[name], `${cutoffMonth}-31`),
      distributedThisPeriod,
      spentThisPeriod,
      spentTotal,
      balance,
      broughtForward: balance - distributedThisPeriod + spentThisPeriod,
      fundsUpkeep,
      redirectedToUpkeepThisPeriod: growthFundingUpkeepThisPeriod[name] || 0
    }
  })

  const growthUsedPercent = growth.reduce((s, p) => s + p.percent, 0)
  const growthUnallocated = {
    percent: Math.max(0, 100 - growthUsedPercent),
    distributedThisPeriod: growthUnallocatedThisPeriod,
    balance: growthUnallocatedCum,
    broughtForward: growthUnallocatedCum - growthUnallocatedThisPeriod
  }

  return { upkeep, lifestyle, growth, growthUnallocated }
}
