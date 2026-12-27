const PAIR_ID = /^(.+)-(loan|credit|out|in)$/

// Transfers, loans, paybacks and purchases are saved as two account entries that
// share a base id (txn-abc-out / txn-abc-in). Returns the other one, if there is one.
export function findPairedEntry(entry, accountTxns) {
  const base = String(entry?.id || '').match(PAIR_ID)?.[1]
  if (!base) return null
  return (accountTxns || []).find(t => t.id !== entry.id && String(t.id).match(PAIR_ID)?.[1] === base) || null
}
