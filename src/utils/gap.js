import { computeAccountBalance } from '../money.js'
import { computeEnvelopeSummary, reimbursedTxn } from './envelopes.js'
import { computeIncome } from './pipeline.js'

// Explains the difference between the family accounts and the buckets, month by
// month: which entries moved one side without moving the other by the same amount.
//
// The month totals come from the same functions the Family page uses, and anything
// the entries don't account for is reported as `other`, so the list always adds up
// to the gap shown on the page.

const num = (v) => Number(v || 0)
const signed = (t) => (t.direction === 'in' ? num(t.amount) : t.direction === 'out' ? -num(t.amount) : 0)

// Total of every bucket Balance, as "What it's for" adds it up. A fundsUpkeep pool
// is left out because its reserve is already inside Upkeep's Balance.
export function bucketTotalAt({ txns, categories, categoryMeta }, asOf) {
  const s = computeEnvelopeSummary(
    { txns: (txns || []).filter(t => (t.date || '') <= asOf), categories, categoryMeta },
    asOf.slice(0, 7)
  )
  return s.upkeep.balance + s.growthUnallocated.balance
    + s.lifestyle.reduce((t, b) => t + b.balance, 0)
    + s.growth.reduce((t, p) => t + (p.fundsUpkeep ? 0 : p.balance), 0)
}

function monthEnd(month) {
  const [y, m] = month.split('-').map(Number)
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`
}

// How much each Family entry changed the bucket total, by entry id.
function bucketEffects(txns, categories) {
  const effects = new Map()
  const byMonth = new Map()
  const txnById = new Map(txns.map(t => [t.id, t]))
  const isSpending = (t) => t.type === 'expense'
    || ((t.type === 'allocation' || t.type === 'growth') && (categories?.[t.type] || []).includes(t.category))
  for (const t of txns) {
    const m = t.date.slice(0, 7)
    if (!byMonth.has(m)) byMonth.set(m, [])
    byMonth.get(m).push(t)
    const spent = reimbursedTxn(t, txnById)
    if (isSpending(t)) effects.set(t.id, -num(t.amount))
    else if (spent && isSpending(spent)) effects.set(t.id, num(t.amount))
  }
  for (const rows of byMonth.values()) {
    for (const r of computeIncome(rows).collectionRows) if (r.net > 0) effects.set(r.id, r.net)
  }
  return effects
}

// The two sides of a transfer, loan or payback share a base id.
const pairKey = (id) => String(id).replace(/-(out|in|loan|credit)$/, '')

function reasonFor({ account, bucket, txn, otherBookTxn, rows, accountName }) {
  if (txn) {
    if (account === 0 && bucket !== 0) {
      if (rows.length > 1) return 'Moved between family accounts, but counted as bucket spending'
      if (!txn.accountId) return 'No account on this entry'
      return `Recorded against ${accountName(txn.accountId)}, with no entry in a chosen family account this month`
    }
    if (bucket === 0) {
      if (txn.reimbursementOf) return 'Reimbursement for an expense that was deleted, so no bucket got it back'
      if (txn.type === 'collection') return 'Income still waiting for its compliance amount'
      if (txn.type === 'income') return 'Income not shared to buckets, because this month also has Collections'
      return 'Its bucket is missing, or the account entry has a different month'
    }
    if (txn.type === 'collection' && num(txn.complianceAmount) > 0) return 'Compliance money is in the account but not in a bucket'
    return 'Account and bucket amounts differ'
  }
  if (otherBookTxn) return 'Recorded in the Transaction tab, so no bucket changed'
  const related = rows.map(r => r.relatedAccountId || r.creditToAccountId).find(Boolean)
  if (related) return `${account > 0 ? 'From' : 'To'} ${accountName(related)}, which isn't a chosen family account`
  if (/^Opening balance/.test(rows[0]?.note || '')) return 'Added to the account on this date, but in the bucket from the start'
  return 'Changed the account only'
}

export function computeGapBreakdown({ txns, otherTxns, categories, categoryMeta, accounts, familyAccountIds, accountTxns, groups, today }) {
  const family = (accounts || []).filter(a => familyAccountIds.has(a.id))
  const accountName = (idOrName) => (accounts || []).find(a => a.id === idOrName || a.name === idOrName)?.name || 'another account'
  const accountsAt = (asOf) =>
    family.reduce((s, a) => s + computeAccountBalance(a, accountTxns || [], groups || [], 'current', false, asOf), 0)
  const bucketsAt = (asOf) => bucketTotalAt({ txns, categories, categoryMeta }, asOf)

  const dated = (txns || []).filter(t => t.date && t.date <= today)
  const txnById = new Map(dated.map(t => [String(t.id), t]))
  const otherById = new Map((otherTxns || []).map(t => [String(t.id), t]))
  const effects = bucketEffects(dated, categories)

  // One item per real-world entry per month: its account rows plus its bucket effect.
  const items = new Map()
  const itemFor = (month, key) => {
    const k = `${month}|${key}`
    if (!items.has(k)) items.set(k, { key: k, month, account: 0, bucket: 0, rows: [] })
    return items.get(k)
  }
  for (const t of dated) {
    const item = itemFor(t.date.slice(0, 7), t.id)
    item.txn = t
    item.bucket += effects.get(t.id) || 0
  }
  for (const r of accountTxns || []) {
    if (!familyAccountIds.has(r.accountId) || !r.date || r.date > today || r.kind === 'valuation') continue
    const bookId = String(r.id).replace(/^txn-/, '').replace(/-to$/, '')
    const known = txnById.get(bookId) || otherById.get(bookId)
    const item = itemFor(r.date.slice(0, 7), known ? known.id : (r.linkId || pairKey(r.id)))
    if (txnById.has(bookId)) item.txn = txnById.get(bookId)
    else if (otherById.has(bookId)) item.otherBookTxn = otherById.get(bookId)
    item.rows.push(r)
    item.account += signed(r)
  }

  const months = [...new Set([...items.values()].map(i => i.month))].sort()
  const firstMonth = months[0]
  // Before the first entry only undated money is left: bucket opening balances on
  // one side, account money that has no entry behind it on the other.
  const startDate = firstMonth ? `${firstMonth}-00` : today
  const startAccounts = Math.round(accountsAt(startDate))
  const startBuckets = Math.round(bucketsAt(startDate))
  const start = startAccounts - startBuckets
  let previous = start
  const monthRows = months.map(month => {
    const asOf = monthEnd(month) < today ? monthEnd(month) : today
    const gap = Math.round(accountsAt(asOf) - bucketsAt(asOf))
    const change = gap - previous
    previous = gap
    const entries = [...items.values()]
      .filter(i => i.month === month && Math.round(i.account - i.bucket) !== 0)
      .map(i => {
        const source = i.txn || i.otherBookTxn
        // Open the account whose row matters most; an entry with no account opens nothing.
        const main = [...i.rows].sort((a, b) => num(b.amount) - num(a.amount))[0]
        return {
          key: i.key,
          date: main?.date || source?.date,
          title: main?.note || source?.note || source?.category || 'Entry',
          accountId: main?.accountId || null,
          accountName: main ? accountName(main.accountId) : null,
          amount: Math.round(i.account - i.bucket),
          reason: reasonFor({ ...i, accountName })
        }
      })
      .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
    return { month, gap, change, entries, other: change - entries.reduce((s, e) => s + e.amount, 0) }
  }).reverse()

  return { start, startAccounts, startBuckets, months: monthRows }
}
