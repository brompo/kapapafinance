// Every transaction with an account also has an entry in that account's history:
// txn-<id>, and txn-<id>-to when it names a second account. These helpers keep the
// transaction, its entries and the account balances in step.

const num = (v) => Number(v || 0)
const isInflow = (type) => type === 'income' || type === 'collection'
export const signedAmount = (entry) => entry.direction === 'in' ? num(entry.amount) : -num(entry.amount)

// The sub-account an amount belongs to. Anything without a (known) sub-account
// belongs to Unallocated, or the first one, so money is never silently dropped.
export function resolveSubId(account, subAccountId) {
  const subs = Array.isArray(account?.subAccounts) ? account.subAccounts : []
  if (!subs.length) return null
  if (subs.some(s => s.id === subAccountId)) return subAccountId
  return subs.find(s => s.isUnallocated)?.id || subs[0].id
}

export function applyAccountDelta(accounts, accountId, subAccountId, delta) {
  return accounts.map(a => {
    if (a.id !== accountId) return a
    const targetId = resolveSubId(a, subAccountId)
    if (!targetId) return { ...a, balance: num(a.balance) + delta }
    return { ...a, subAccounts: a.subAccounts.map(s => s.id === targetId ? { ...s, balance: num(s.balance) + delta } : s) }
  })
}

const findAccount = (accounts, idOrName) =>
  idOrName ? accounts.find(a => a.id === idOrName) || accounts.find(a => a.name === idOrName) : undefined

export const txnIdOfEntry = (entryId) => String(entryId).replace(/^txn-/, '').replace(/-to$/, '')

// `previous` are the transaction's current entries: their sub-account and any extra
// marks on them (such as Due From) are kept while the account stays the same.
// `movedSubId` puts the main entry in another sub-account of the same account.
function buildTxnEntries(txn, accounts, previous = [], movedSubId) {
  const side = (id, idOrName, otherIdOrName, direction, movedTo) => {
    const account = findAccount(accounts, idOrName)
    if (!account) return []
    const old = previous.find(e => e.id === id)
    const stays = old?.accountId === account.id
    const ownSub = (account.subAccounts || []).some(s => s.id === txn.subAccountId) ? txn.subAccountId : null
    return [{
      ...(stays && old),
      id,
      accountId: account.id,
      subAccountId: resolveSubId(account, movedTo !== undefined ? movedTo : stays ? old.subAccountId : ownSub),
      amount: num(txn.amount),
      direction,
      kind: 'txn',
      relatedAccountId: findAccount(accounts, otherIdOrName)?.id || null,
      note: txn.note || txn.category,
      date: txn.date,
      clientId: txn.clientId || ''
    }]
  }
  return [
    ...side(`txn-${txn.id}`, txn.accountId, txn.toAccountId, isInflow(txn.type) ? 'in' : 'out', movedSubId),
    ...side(`txn-${txn.id}-to`, txn.toAccountId, txn.accountId, 'in')
  ]
}

// Swaps one transaction's entries for the ones `after` needs and moves the balances
// to match. `before` null adds, `after` null deletes. Other entries are not touched.
export function replaceTxnEntries({ accounts, accountTxns, before, after, movedSubId }) {
  const id = (before || after).id
  const ids = new Set([`txn-${id}`, `txn-${id}-to`])
  const recorded = accountTxns.filter(e => ids.has(e.id))
  // Old data can have a transaction with no entry. Its amount is already in the
  // balance, so an edit takes that out first.
  const missing = before && after
    ? buildTxnEntries(before, accounts).filter(e => !recorded.some(r => r.id === e.id))
    : []
  const added = after ? buildTxnEntries(after, accounts, recorded, movedSubId) : []

  let nextAccounts = accounts
  for (const e of [...recorded, ...missing]) nextAccounts = applyAccountDelta(nextAccounts, e.accountId, e.subAccountId, -signedAmount(e))
  for (const e of added) nextAccounts = applyAccountDelta(nextAccounts, e.accountId, e.subAccountId, signedAmount(e))

  const recordedIds = new Set(recorded.map(e => e.id))
  const addedById = new Map(added.map(e => [e.id, e]))
  return {
    accounts: nextAccounts,
    accountTxns: [
      ...added.filter(e => !recordedIds.has(e.id)),
      ...accountTxns.flatMap(e => !ids.has(e.id) ? [e] : addedById.has(e.id) ? [addedById.get(e.id)] : [])
    ]
  }
}
