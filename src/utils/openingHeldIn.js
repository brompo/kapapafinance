// A bucket's opening balance can optionally be "held in" an account: saving it adds
// that amount to the account (an Adjust entry), so the account shows where the money
// is. This works out what to add or take back, given what was credited before.
//   meta.openingAccountId — the account it was credited to
//   meta.openingCredited  — how much has been credited so far
export function planOpeningHeldIn({ meta, openingBalance, accountId }) {
  const prevId = meta?.openingAccountId || ''
  const prevCredited = Number(meta?.openingCredited || 0)
  const opening = Number(openingBalance || 0)
  const moves = []
  if (!accountId) {
    // Blank means "stop tracking": earlier entries stay where they are.
    return { moves, metaPatch: { openingAccountId: '', openingCredited: 0 } }
  }
  if (prevId && prevId !== accountId && prevCredited) {
    moves.push({ accountId: prevId, amount: -prevCredited, moved: true })
  }
  const base = prevId === accountId ? prevCredited : 0
  const delta = opening - base
  if (delta) moves.push({ accountId, amount: delta })
  return { moves, metaPatch: { openingAccountId: accountId, openingCredited: opening } }
}

// One-line preview shown under the Held in field.
export function describeOpeningHeldIn({ meta, openingBalance, accountId, accounts, fmt }) {
  if (!accountId) return 'Leave this blank if no account needs the amount added.'
  const name = (id) => accounts.find(a => a.id === id)?.name || 'that account'
  const prevId = meta?.openingAccountId || ''
  const prevCredited = Number(meta?.openingCredited || 0)
  const opening = Number(openingBalance || 0)
  const base = prevId === accountId ? prevCredited : 0
  const delta = opening - base
  const parts = []
  if (prevId && prevId !== accountId && prevCredited) parts.push(`Takes ${fmt(prevCredited)} back out of ${name(prevId)}.`)
  if (delta > 0) parts.push(`Adds ${fmt(delta)} to ${name(accountId)}. Leave this blank if that account already includes the money.`)
  else if (delta < 0) parts.push(`Takes ${fmt(-delta)} out of ${name(accountId)}.`)
  else if (!parts.length) parts.push(`${name(accountId)} already has this amount added.`)
  return parts.join(' ')
}
