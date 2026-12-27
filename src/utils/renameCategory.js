// Everything besides the category lists that refers to a category by its name.
// Missing one of these leaves money pointing at a name that no longer exists.

const move = (list, isMatch, change) => (Array.isArray(list) ? list.map(x => isMatch(x) ? { ...x, ...change } : x) : list)

// `metaType` is the list the category is in: expense, income, allocation or growth.
export function renameInTxns(txns, metaType, from, to) {
  // Collections use the income categories.
  const ofType = (t) => t.type === metaType || (metaType === 'income' && t.type === 'collection')
  const renamed = move(txns, t => ofType(t) && t.category === from, { category: to })
  return move(renamed, t => t.routeTo?.type === metaType && t.routeTo.name === from, { routeTo: { type: metaType, name: to } })
}

export function renameInTransfers(transfers, metaType, from, to) {
  const renamed = move(transfers, t => t.fromType === metaType && t.fromName === from, { fromName: to })
  return move(renamed, t => t.toType === metaType && t.toName === from, { toName: to })
}

// Loans paid out of a Family bucket name it, and asset sales name an income category.
export function renameInAccountTxns(accountTxns, bookId, metaType, from, to) {
  if (bookId === 'flow') return move(accountTxns, t => t.bucket?.type === metaType && t.bucket.name === from, { bucket: { type: metaType, name: to } })
  if (metaType === 'income') return move(accountTxns, t => t.kind === 'sale' && t.category === from, { category: to })
  return accountTxns
}
