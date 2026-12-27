// A payback moves money between accounts and is also noted on the loan it repays
// (loan.paidBack), which is what decides how much is still owed. These find and
// update that note when the payback itself is edited or deleted.

const num = (v) => Number(v || 0)
const baseId = (id) => String(id).replace(/-(in|out|credit)$/, '')

// Returns { loan, index } for the payback `entries` belong to, or null. Paybacks
// saved before v4.4.0 have no link, so those are matched by amount and date.
export function findPayback(entries, accountTxns) {
  const base = baseId(entries[0].id)
  for (const loan of accountTxns) {
    if (loan.kind !== 'credit') continue
    const index = (loan.paidBack || []).findIndex(p => p.entryId === base)
    if (index >= 0) return { loan, index }
  }
  const entry = entries.find(e => e.direction === 'out' && /^Payback: /.test(e.note || ''))
  if (!entry) return null
  const matches = accountTxns.flatMap(loan => {
    if (loan.kind !== 'credit' || !entries.some(e => e.accountId === loan.accountId)) return []
    const index = (loan.paidBack || []).findIndex(p => !p.entryId && num(p.amount) === num(entry.amount) && p.date === entry.date)
    return index >= 0 ? [{ loan, index }] : []
  })
  return matches.find(m => entry.note === `Payback: ${m.loan.note}`) || (matches.length === 1 ? matches[0] : null)
}

// The loan with that payback changed, or removed when `fields` is null.
export function withPayback({ loan, index }, fields) {
  const paidBack = loan.paidBack.flatMap((p, i) => i !== index ? [p] : fields ? [{ ...p, ...fields }] : [])
  return { ...loan, paidBack }
}
