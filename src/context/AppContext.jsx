import React, { createContext, useContext, useState, useMemo, useEffect } from 'react'
import {
  uid, normalizeVault, isVaultEmpty, BOOK_IDS, resolveDefaultTab
} from '../utils/ledger.js'
import { collectionStatus } from '../utils/pipeline.js'
import { todayISO, addMonths, addDays, calculateAssetMetrics, computeAccountBalance, monthKey, fmtTZS } from '../money.js'
import {
  DEFAULT_TAB
} from '../constants.js'
import { findPairedEntry } from '../utils/pairedEntries.js'
import { applyAccountDelta, replaceTxnEntries, resolveSubId, signedAmount, txnIdOfEntry } from '../utils/txnEntries.js'
import { findPayback, withPayback } from '../utils/paybacks.js'
import { adjustOpening, accountLoanOutstanding } from '../utils/bucketLoans.js'
import { useVault } from '../hooks/useVault.js'
import { useBackups } from '../hooks/useBackups.js'
import { loadVaultPlain, isPinActive } from '../cryptoVault.js'

const AppContext = createContext()

export function AppProvider({ children }) {
  const [stage, setStage] = useState('loading')
  const [tab, setTab] = useState(DEFAULT_TAB)
  const [month, setMonth] = useState(() => todayISO().slice(0, 7))
  const [vault, setVaultState] = useState(() => normalizeVault(null))

  // UI States
  const [selectedCategory, setSelectedCategory] = useState(null)
  const [showAddForm, setShowAddForm] = useState(true)
  const [highlightId, setHighlightId] = useState(null)
  const [focusAccountId, setFocusAccountId] = useState(null)
  const [toast, setToast] = useState('')

  const show = (msg) => {
    setToast(msg)
    setTimeout(() => setToast(''), 3000)
  }

  // Wrapper to reset category detail tab to "Adding" when a category is selected
  const handleSelectCategory = (cat) => {
    // A category opened from a History link starts on its log, not the keypad.
    if (cat) setShowAddForm(!cat.startOnLog);
    setSelectedCategory(cat);
  }

  // Hook integrations
  const vaultControls = useVault({
    setStage,
    setTab,
    show,
    isVaultEmpty,
    normalizeVault,
    vault,
    setVaultState
  })

  // Initialization
  useEffect(() => {
    console.log('AppContext: Starting initialization...')
    async function init() {
      try {
        if (isPinActive()) {
          setStage('unlock')
          return
        }

        const plain = loadVaultPlain()
        if (plain) {
          const v = normalizeVault(plain)
          setVaultState(v)
          setStage('app')
          setTab(resolveDefaultTab(v))
          return
        }

        console.log('AppContext: Set stage to landing')
        setStage('landing')
      } catch (e) {
        console.error('AppContext: Init failed', e)
        setStage('landing')
      }
    }
    init()
  }, [])

  const {
    persist,
    persistBook: persistBookRaw,
    persistBookAndAccounts: persistBookAndAccountsRaw,
    updateSettings,
    patchSettings,
    replaceVault,
    allAccounts,
    allAccountTxns
  } = vaultControls

  const backupControls = useBackups({
    stage,
    settings: vault.settings || {},
    patchSettings,
    replaceVault,
    show
  })

  // Which book (transaction / flow) the current tab operates on. Transaction
  // is the default/fallback for every tab that isn't Flow itself (Accounts,
  // Insights, Settings, etc. all read/write Transaction's data when they
  // touch categories/txns at all).
  const currentBookId = tab === 'flow' ? 'flow' : 'transaction'
  const book = vault[currentBookId] || vault.transaction

  // Convenience wrappers so screens can persist "the book I'm looking at"
  // without needing to know its id — mirrors the old persistActiveLedger API.
  // Callers may pass either a full book object or just the fields they're
  // changing; either way it's merged onto the current book, so a partial
  // update (e.g. just `categories`) never accidentally drops `txns`.
  function persistBook(bookUpdate, nextClients) {
    return persistBookRaw(currentBookId, { ...book, ...bookUpdate }, nextClients)
  }
  function persistBookAndAccounts({ nextBook, nextAccounts, nextAccountTxns, nextClients }) {
    return persistBookAndAccountsRaw({
      bookId: currentBookId,
      nextBook: nextBook ? { ...book, ...nextBook } : undefined,
      nextAccounts,
      nextAccountTxns,
      nextClients
    })
  }

  // Derived data — accounts are unscoped now (visible/spendable from every book).
  const accounts = allAccounts
  const accountTxns = allAccountTxns

  const txns = book?.txns || []
  const filteredTxns = useMemo(() =>
    txns.filter(t => t.date && t.date.startsWith(month)),
    [txns, month]
  )

  const categories = book?.categories || {}
  const categoryMeta = book?.categoryMeta || {}
  const expenseCats = categories.expense || []
  const incomeCats = categories.income || []
  const groups = vault.groups || []

  // KPIs
  const kpis = useMemo(() => {
    let inc = 0, exp = 0
    if (!book) return { inc: 0, exp: 0, balance: 0 }

    for (const t of filteredTxns) {
      if (t.type === 'income' && !t.reimbursementOf) inc += Number(t.amount || 0)
      if (t.type === 'collection') inc += collectionStatus(t).net
      if (t.type === 'expense' || t.type === 'cos' || t.type === 'opps') {
        const reimbursed = (t.reimbursedBy || []).reduce((s, r) => s + Number(r.amount || 0), 0)
        exp += Number(t.amount || 0) - reimbursed
      }
    }
    // Add realized gains to income KPI (use accountTxns, gains only)
    const assets = accounts.filter(a => {
      const g = groups.find(g => g.id === a.groupId);
      return g && g.type === 'asset';
    });
    for (const acc of assets) {
      const info = calculateAssetMetrics(acc, accountTxns, 'asset');
      if (info && info.realizedGains) {
        const monthsGains = info.realizedGains.filter(g => monthKey(g.date) === month);
        for (const g of monthsGains) {
          if (g.amount > 0) inc += g.amount;
        }
      }
    }

    // Calculate monthly flow: Income - (Expenses + CoS + Opps + Allocations)
    let monthlyAlloc = 0;
    for (const t of filteredTxns) {
      if (t.type === 'allocation') monthlyAlloc += Number(t.amount || 0);
    }
    const monthlyBalance = inc - exp - monthlyAlloc;

    const bal = accounts.filter(a => !a.archived).reduce((s, a) => {
      let val = 0
      if (Array.isArray(a.subAccounts) && a.subAccounts.length > 0) {
        val = a.subAccounts.reduce((ss, sub) => ss + Number(sub.balance || 0), 0)
      } else {
        val = Number(a.balance || 0)
      }
      return s + (a.type === 'credit' ? -val : val)
    }, 0)

    return { inc, exp, balance: bal, monthlyBalance, monthlyAlloc }
  }, [filteredTxns, accounts, allAccountTxns, book, groups, month])

  function shiftMonth(delta) {
    setMonth(addMonths(`${month}-01`, delta).slice(0, 7))
  }

  function formatMonthLabel(m) {
    const d = new Date(m + '-01')
    return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
  }

  function findAccountByIdOrName(idOrName) {
    if (!idOrName) return null
    return allAccounts.find(a => a.id === idOrName || a.name === idOrName) || null
  }

  async function addQuickTxn({ type, amount, category, note, accountId, toAccountId, date, subAccountId, clientId, recurring, pendingClient, updateDefaultAccount, needsCompliance, complianceAmount, projectId, expenditureId, routeTo }) {
    const amt = Number(amount || 0)
    if (!amt || amt <= 0) { show('Enter a valid amount.'); return false; }
    if (vault.settings?.requireAccountForTxns && !accountId) { show('Please select an account.'); return false; }

    const isRecurring = recurring && recurring.count > 1;
    const count = isRecurring ? recurring.count : 1;
    const freq = isRecurring ? recurring.freq : 'none';

    const newTxns = [];
    const firstDate = date || todayISO();
    const dateOf = {
      daily: (i) => addDays(firstDate, i),
      weekly: (i) => addDays(firstDate, i * 7),
      monthly: (i) => addMonths(firstDate, i),
      yearly: (i) => addMonths(firstDate, i * 12)
    }[freq] || (() => firstDate);

    let nextAccounts = allAccounts
    let nextAccountTxns = allAccountTxns

    for (let i = 0; i < count; i++) {
      const iterNote = isRecurring
        ? `${note ? note.trim() + ' ' : ''}(${i + 1} of ${count})`
        : (note ? note.trim() : '');

      const t = {
        id: uid(),
        type,
        amount: amt,
        category,
        note: iterNote,
        date: dateOf(i),
        accountId: accountId || '',
        toAccountId: toAccountId || '',
        subAccountId: subAccountId || '',
        clientId: clientId || '',
        ...(projectId && { projectId, expenditureId }),
        ...(type === 'collection' && {
          needsCompliance: !!needsCompliance,
          complianceAmount: needsCompliance ? complianceAmount : 0,
          ...(routeTo && { routeTo })
        })
      };

      newTxns.push(t);
      ({ accounts: nextAccounts, accountTxns: nextAccountTxns } = replaceTxnEntries({
        accounts: nextAccounts, accountTxns: nextAccountTxns, before: null, after: t
      }))
    }

    const nextClients = pendingClient ? [...(vault.clients || []), pendingClient] : undefined;

    let nextMetaData = book.categoryMeta || {};
    if (updateDefaultAccount && (accountId || toAccountId)) {
      nextMetaData = {
        ...nextMetaData,
        [type]: {
          ...(nextMetaData[type] || {}),
          [category]: {
            ...(nextMetaData[type]?.[category] || {}),
            defaultAccountId: accountId || (nextMetaData[type]?.[category]?.defaultAccountId),
            defaultToAccountId: toAccountId || (nextMetaData[type]?.[category]?.defaultToAccountId)
          }
        }
      };
    }

    persistBookAndAccounts({
      bookId: currentBookId,
      nextBook: { ...book, txns: [...newTxns.reverse(), ...txns], categoryMeta: nextMetaData },
      nextAccounts,
      nextAccountTxns,
      nextClients
    })

    if (isRecurring) {
      show(`Saved ${count} recurring transactions.`);
    } else {
      show(`${type === 'income' ? 'Income' : type === 'collection' ? 'Collection' : 'Expense'} Added`);
    }
    return newTxns[0];
  }

  // Saves one transaction's change in the book that holds it, together with its
  // account entries and balances. `next` null deletes it.
  function saveTxnChange(bookId, original, next, { movedSubId, pendingClient } = {}) {
    const target = vault[bookId]
    const { accounts: nextAccounts, accountTxns: nextAccountTxns } = replaceTxnEntries({
      accounts: allAccounts, accountTxns: allAccountTxns, before: original, after: next, movedSubId
    })
    const nextTxns = target.txns.flatMap(t => {
      if (t.id === original.id) return next ? [next] : []
      // The expense keeps a note of what was reimbursed, so that changes too.
      if (t.id === original.reimbursementOf) {
        return [{
          ...t,
          reimbursedBy: (t.reimbursedBy || []).flatMap(r =>
            r.txnId !== original.id ? [r] : next ? [{ ...r, amount: Number(next.amount || 0) }] : [])
        }]
      }
      return [t]
    })
    persistBookAndAccountsRaw({
      bookId,
      nextBook: { ...target, txns: nextTxns },
      nextAccounts,
      nextAccountTxns,
      nextClients: pendingClient ? [...(vault.clients || []), pendingClient] : undefined
    })
  }

  // The transaction behind an account entry, from whichever book holds it.
  function findEntryTxn(entryId) {
    const id = txnIdOfEntry(entryId)
    for (const bookId of BOOK_IDS) {
      const txn = (vault[bookId]?.txns || []).find(t => t.id === id)
      if (txn) return { bookId, txn }
    }
    return null
  }

  async function updateTxn(original, next, pendingClient) {
    saveTxnChange(currentBookId, original, { ...next, date: next.date || todayISO() }, { pendingClient })
    show('Updated.')
  }

  async function delTxn(id) {
    const t = txns.find(x => x.id === id)
    if (!t) return
    saveTxnChange(currentBookId, t, null)
    show('Deleted.')
  }

  async function addReimbursement({ originalTxnId, amount, accountId, subAccountId, date }) {
    const amt = Number(amount || 0)
    if (!amt || amt <= 0) return show('Enter a valid amount.')
    if (!accountId) return show('Select an account to receive the reimbursement.')

    const originalTxn = txns.find(t => t.id === originalTxnId)
    if (!originalTxn) return show('Original transaction not found.')

    const alreadyReimbursed = (originalTxn.reimbursedBy || []).reduce((s, r) => s + Number(r.amount || 0), 0)
    const remaining = Number(originalTxn.amount || 0) - alreadyReimbursed
    if (amt > remaining) return show(`Cannot reimburse more than the remaining ${fmtTZS(remaining)}.`)

    const reimbTxn = {
      id: uid(),
      type: 'income',
      amount: amt,
      category: 'Reimbursement',
      note: `Reimbursement for: ${originalTxn.note || originalTxn.category || 'Expense'}`,
      date: date || todayISO(),
      accountId: accountId || '',
      subAccountId: subAccountId || '',
      reimbursementOf: originalTxnId
    }

    const updatedOriginal = {
      ...originalTxn,
      reimbursedBy: [...(originalTxn.reimbursedBy || []), { txnId: reimbTxn.id, amount: amt }]
    }

    const nextTxns = txns.map(t => t.id === originalTxnId ? updatedOriginal : t)
    nextTxns.unshift(reimbTxn)

    const { accounts: nextAccounts, accountTxns: nextAccountTxns } = replaceTxnEntries({
      accounts: allAccounts, accountTxns: allAccountTxns, before: null, after: reimbTxn
    })

    persistBookAndAccounts({
      bookId: currentBookId,
      nextBook: { ...book, txns: nextTxns },
      nextAccounts,
      nextAccountTxns
    })
    show('Reimbursement saved.')
  }

  // `correction` (signed) also moves the balance, recorded as an entry, in the same save.
  async function upsertAccount(acc, correction = 0) {
    const exists = allAccounts.find(a => a.id === acc.id)
    let nextAccounts = exists
      ? allAccounts.map(a => a.id === acc.id ? acc : a)
      : [...allAccounts, acc]
    let nextAccountTxns
    if (correction) {
      nextAccounts = applyAccountDelta(nextAccounts, acc.id, null, correction)
      nextAccountTxns = [{
        id: `txn-${uid()}`,
        accountId: acc.id,
        subAccountId: resolveSubId(acc),
        amount: Math.abs(correction),
        direction: correction > 0 ? 'in' : 'out',
        kind: 'adjust',
        note: 'Balance correction',
        date: todayISO()
      }, ...allAccountTxns]
    }

    persistBookAndAccounts({ nextAccounts, nextAccountTxns })
    show(exists ? 'Account updated.' : 'Account created.')
  }

  async function deleteAccount(accountId) {
    if (!window.confirm('Are you sure? All transactions for this account will be removed.')) return
    const nextAccounts = allAccounts.filter(a => a.id !== accountId)
    const nextAccountTxns = allAccountTxns.filter(t => t.accountId !== accountId && t.relatedAccountId !== accountId)
    persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns })
    show('Account deleted.')
  }

  // Folds a duplicate account into another one: their balances combine onto
  // `intoAccountId`, and `fromAccountId` is archived (not deleted) rather than
  // merging its transaction history, so both accounts keep their own full
  // audit trail while the money itself is unified.
  async function mergeAccounts(intoAccountId, fromAccountId) {
    const intoAcc = allAccounts.find(a => a.id === intoAccountId)
    const fromAcc = allAccounts.find(a => a.id === fromAccountId)
    if (!intoAcc || !fromAcc || intoAcc.id === fromAcc.id) return

    // Sub-accounts hold the money when there are any. Savings show the sum of their entries.
    const fromSubs = Array.isArray(fromAcc.subAccounts) ? fromAcc.subAccounts : []
    const isSavings = groups.find(g => g.id === fromAcc.groupId)?.metaCategory === 'savings'
    const amt = fromSubs.length
      ? fromSubs.reduce((sum, sub) => sum + Number(sub.balance || 0), 0)
      : isSavings
        ? computeAccountBalance(fromAcc, allAccountTxns, groups, 'projected')
        : Number(fromAcc.balance || 0)
    const today = todayISO()
    const newEntries = amt ? [
      {
        id: `txn-${uid()}`, accountId: fromAcc.id, subAccountId: null,
        amount: Math.abs(amt), direction: amt > 0 ? 'out' : 'in', kind: 'adjust',
        note: `Merged into ${intoAcc.name}`, date: today
      },
      {
        id: `txn-${uid()}`, accountId: intoAcc.id, subAccountId: resolveSubId(intoAcc),
        amount: Math.abs(amt), direction: amt > 0 ? 'in' : 'out', kind: 'adjust',
        note: `Merged from ${fromAcc.name}`, date: today
      }
    ] : []

    const nextAccounts = applyAccountDelta(allAccounts, intoAcc.id, null, amt).map(a => (
      a.id === fromAcc.id ? { ...a, balance: 0, subAccounts: [], archived: true } : a
    ))

    // Re-point any category default-account settings that pointed at the
    // absorbed account, in every book, so future quick-adds default to the
    // surviving account instead of the now-archived one.
    const nextVaultBooks = {}
    for (const bookId of BOOK_IDS) {
      const b = vault[bookId]
      if (!b) continue
      const meta = b.categoryMeta || {}
      let changed = false
      const nextMeta = Object.fromEntries(Object.entries(meta).map(([type, byName]) => {
        if (!byName || typeof byName !== 'object') return [type, byName]
        const nextByName = Object.fromEntries(Object.entries(byName).map(([name, m]) => {
          if (m?.defaultAccountId === fromAcc.id || m?.defaultToAccountId === fromAcc.id) {
            changed = true
            return [name, {
              ...m,
              defaultAccountId: m.defaultAccountId === fromAcc.id ? intoAcc.id : m.defaultAccountId,
              defaultToAccountId: m.defaultToAccountId === fromAcc.id ? intoAcc.id : m.defaultToAccountId
            }]
          }
          return [name, m]
        }))
        return [type, nextByName]
      }))
      if (changed) nextVaultBooks[bookId] = { ...b, categoryMeta: nextMeta }
    }

    await persist({
      ...vault,
      ...nextVaultBooks,
      accounts: nextAccounts,
      accountTxns: [...newEntries, ...allAccountTxns]
    })
    show(`Merged ${fromAcc.name} into ${intoAcc.name}.`)
  }

  async function updateAccounts(nextAccounts) {
    if (!Array.isArray(nextAccounts)) return
    persistBookAndAccounts({ bookId: currentBookId, nextAccounts })
    show('Accounts reordered.')
  }

  async function addAccountTxn(params) {
    if (Array.isArray(params)) {
      const entries = []
      let nextAccounts = allAccounts
      for (const item of params) {
        const { accountId, subAccountId, amount, direction, note, receiveDate, kind, unit, quantity, unitPrice, fee, category, linkId } = item
        const amt = Number(amount || 0)
        const tid = uid()
        entries.push({
          id: `txn-${tid}`,
          accountId,
          subAccountId: subAccountId || null,
          amount: amt,
          direction,
          note: note || 'Adjustment',
          date: receiveDate || todayISO(),
          kind: kind || 'txn',
          unit,
          quantity,
          unitPrice,
          fee: fee || undefined,
          category: category || undefined,
          linkId: linkId || undefined,
        })
        if (amt) {
          nextAccounts = applyAccountDelta(nextAccounts, accountId, subAccountId, direction === 'in' ? amt : -amt)
        }
      }
      persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns: [...entries, ...allAccountTxns] })
      show('Transaction added.')
      return
    }

    const { accountId, subAccountId, amount, direction, note, receiveDate, kind, unit, quantity, unitPrice, fee, fromId, fromSubAccountId, creditToAccountId, creditToSubAccountId, creditRate, creditType, interestStartDate } = params
    const amt = Number(amount || 0)
    if (!amt && kind !== 'valuation') return show('Enter amount.')

    const tid = uid()
    const entry = {
      id: (fromId || creditToAccountId) ? `txn-${tid}-in` : `txn-${tid}`,
      accountId,
      subAccountId: subAccountId || null,
      amount: amt,
      direction,
      note: note || (kind === 'purchase' ? `Purchase ${quantity} ${unit}` : 'Adjustment'),
      date: receiveDate || todayISO(),
      kind: kind || 'txn',
      unit,
      quantity,
      unitPrice,
      fee: fee || undefined,
      ...(kind === 'credit' && {
        creditRate,
        creditType,
        interestStartDate: interestStartDate || null,
        creditToAccountId: creditToAccountId || null,
        creditToSubAccountId: creditToSubAccountId || null,
      }),
    }

    let nextAccounts = applyAccountDelta(allAccounts, accountId, subAccountId, direction === 'in' ? amt : -amt)
    let newTxns = [entry, ...allAccountTxns]

    if (fromId) {
      const outEntry = {
        id: `txn-${tid}-out`,
        accountId: fromId,
        subAccountId: fromSubAccountId || null,
        amount: amt,
        direction: 'out',
        note: entry.note,
        date: entry.date,
        kind: 'txn',
        relatedAccountId: accountId
      }
      nextAccounts = applyAccountDelta(nextAccounts, fromId, fromSubAccountId, -amt)
      newTxns = [entry, outEntry, ...allAccountTxns]
    } else if (creditToAccountId) {
      const inEntry = {
        id: `txn-${tid}-out`,
        accountId: creditToAccountId,
        subAccountId: creditToSubAccountId || null,
        amount: amt,
        direction: 'in',
        note: entry.note,
        date: entry.date,
        kind: 'txn',
        relatedAccountId: accountId
      }
      nextAccounts = applyAccountDelta(nextAccounts, creditToAccountId, creditToSubAccountId, amt)
      newTxns = [entry, inEntry, ...allAccountTxns]
    }

    persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns: newTxns })
    show('Transaction added.')
  }

  // Applies a bucket openingBalance change to the Flow book of a vault update
  // being persisted as a whole (account loans can be issued from any tab).
  function withBucketAdjust(vaultUpdate, bucket, delta) {
    const flow = vaultUpdate.flow || vault.flow
    return { ...vaultUpdate, flow: { ...flow, categoryMeta: adjustOpening(flow.categoryMeta, bucket.type, bucket.name, delta) } }
  }

  async function issueLoan(params) {
    const { loanAccountId, fromAccountId, fromSubAccountId, amount, note, receiveDate, creditRate, creditType, interestStartDate, bucket } = params
    const amt = Number(amount || 0)
    if (!amt) return show('Enter amount.')

    const tid = uid()
    const loanEntry = {
      id: `txn-${tid}-loan`,
      accountId: loanAccountId,
      amount: amt,
      direction: 'in',
      note: note || 'Loan issued',
      date: receiveDate || todayISO(),
      kind: 'credit',
      creditRate,
      creditType,
      receiveDate,
      interestStartDate: interestStartDate || null,
      creditToAccountId: fromAccountId,
      creditToSubAccountId: fromSubAccountId || null,
      ...(bucket?.type && bucket?.name && { bucket: { type: bucket.type, name: bucket.name } }),
    }
    const outEntry = {
      id: `txn-${tid}-out`,
      accountId: fromAccountId,
      subAccountId: fromSubAccountId || null,
      amount: amt,
      direction: 'out',
      note: note || 'Loan issued',
      date: receiveDate || todayISO(),
      kind: 'txn',
      relatedAccountId: loanAccountId,
    }
    let nextAccounts = applyAccountDelta(allAccounts, loanAccountId, null, amt)
    nextAccounts = applyAccountDelta(nextAccounts, fromAccountId, fromSubAccountId, -amt)
    const nextAccountTxns = [loanEntry, outEntry, ...allAccountTxns]
    if (loanEntry.bucket) {
      // The money also leaves the funding bucket (see utils/bucketLoans.js).
      persist(withBucketAdjust({ ...vault, accounts: nextAccounts, accountTxns: nextAccountTxns }, loanEntry.bucket, -amt))
    } else {
      persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns })
    }
    show('Loan issued.')
  }

  // Saves a bucket's changes and, in the same write, adds or removes the opening
  // balance on the account that holds it. moves: [{ accountId, amount (signed), moved? }].
  async function saveBucketOpening({ bookUpdate, moves, bucketName, date, accountTxns: baseTxns = allAccountTxns }) {
    let nextAccounts = allAccounts
    const entries = []
    for (const m of moves) {
      const amt = Math.abs(Number(m.amount || 0))
      if (!amt) continue
      const inflow = m.amount > 0
      entries.push({
        id: `txn-${uid()}`,
        accountId: m.accountId,
        subAccountId: null,
        amount: amt,
        direction: inflow ? 'in' : 'out',
        note: m.moved ? `Opening balance moved · ${bucketName}` : `Opening balance · ${bucketName}`,
        date: date || todayISO(),
        kind: 'txn'
      })
      nextAccounts = applyAccountDelta(nextAccounts, m.accountId, null, inflow ? amt : -amt)
    }
    persistBookAndAccounts({ nextBook: bookUpdate, nextAccounts, nextAccountTxns: [...entries, ...baseTxns] })
  }

  // Notes a payback on the loan it repays, linked to the payback's own entries.
  function withPaybackNoted(loanId, payback) {
    return allAccountTxns.map(t => t.id === loanId ? { ...t, paidBack: [...(t.paidBack || []), payback] } : t)
  }

  async function transferAccount(params) {
    const { fromId, toId, amount, note, fromSubAccountId, toSubAccountId, date, paybackOf, bucketRestore } = params
    const amt = Number(amount || 0)
    if (!amt) return show('Enter amount.')

    const tid = uid()
    const outEntry = {
      id: `txn-${tid}-out`,
      accountId: fromId,
      subAccountId: fromSubAccountId || null,
      amount: amt,
      direction: 'out',
      note: note || 'Transfer',
      date: date || todayISO(),
      kind: 'txn',
      relatedAccountId: toId
    }
    const inEntry = {
      id: `txn-${tid}-in`,
      accountId: toId,
      subAccountId: toSubAccountId || null,
      amount: amt,
      direction: 'in',
      note: note || 'Transfer',
      date: date || todayISO(),
      kind: 'txn',
      relatedAccountId: fromId
    }

    let nextAccounts = applyAccountDelta(allAccounts, fromId, fromSubAccountId, -amt)
    nextAccounts = applyAccountDelta(nextAccounts, toId, toSubAccountId, amt)

    const baseTxns = paybackOf
      ? withPaybackNoted(paybackOf, { amount: amt, date: outEntry.date, entryId: `txn-${tid}` })
      : allAccountTxns

    const nextAccountTxns = [outEntry, inEntry, ...baseTxns]
    if (bucketRestore?.type && bucketRestore?.name) {
      // A loan payback returns the money to the bucket that funded the loan.
      persist(withBucketAdjust({ ...vault, accounts: nextAccounts, accountTxns: nextAccountTxns }, bucketRestore, amt))
    } else {
      persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns })
    }
    show('Transfer completed.')
  }

  // "Due From" tracks money that was spent out of this account but really
  // belongs to another (debit) account's budget — e.g. fronting a shared
  // expense for someone else. Marking is purely a status flag on the
  // accountTxns entry (no effect on balances or reports); settling is a real
  // transfer that credits this account back, mirroring transferAccount.
  function resolveDefaultSubId(acct) {
    const subs = Array.isArray(acct?.subAccounts) ? acct.subAccounts : []
    if (!subs.length) return null
    return subs.find(s => s.isUnallocated)?.id || subs[0]?.id
  }

  async function markDueFrom({ entryIds, fromAccountId, date }) {
    if (!fromAccountId) return show('Select an account.')
    if (!Array.isArray(entryIds) || !entryIds.length) return show('Select at least one transaction.')

    const markedAt = date || todayISO()
    const idSet = new Set(entryIds)
    const nextAccountTxns = allAccountTxns.map(t => (
      idSet.has(t.id) ? { ...t, dueFrom: { accountId: fromAccountId, status: 'pending', markedAt, receivedAt: null } } : t
    ))

    persistBookAndAccounts({ bookId: currentBookId, nextAccountTxns })
    show(`Marked ${entryIds.length} as Due From.`)
  }

  async function unmarkDueFrom(entryId) {
    const nextAccountTxns = allAccountTxns.map(t => {
      if (t.id !== entryId || t.dueFrom?.status !== 'pending') return t
      const { dueFrom, ...rest } = t
      return rest
    })

    persistBookAndAccounts({ bookId: currentBookId, nextAccountTxns })
    show('Unmarked.')
  }

  async function settleDueFrom({ toAccountId, fromAccountId, entryIds, date }) {
    if (!Array.isArray(entryIds) || !entryIds.length) return show('Nothing to settle.')

    const idSet = new Set(entryIds)
    const items = allAccountTxns.filter(t => idSet.has(t.id))
    const amt = items.reduce((s, t) => s + Number(t.amount || 0), 0)
    if (!amt) return show('Nothing to settle.')

    const toAcct = findAccountByIdOrName(toAccountId)
    const fromAcct = findAccountByIdOrName(fromAccountId)
    const toSubId = resolveDefaultSubId(toAcct)
    const fromSubId = resolveDefaultSubId(fromAcct)
    const settleDate = date || todayISO()

    const tid = uid()
    const outEntry = {
      id: `txn-${tid}-out`,
      accountId: fromAccountId,
      subAccountId: fromSubId,
      amount: amt,
      direction: 'out',
      note: 'Due From settlement',
      date: settleDate,
      kind: 'txn',
      relatedAccountId: toAccountId
    }
    const inEntry = {
      id: `txn-${tid}-in`,
      accountId: toAccountId,
      subAccountId: toSubId,
      amount: amt,
      direction: 'in',
      note: 'Due From settlement',
      date: settleDate,
      kind: 'txn',
      relatedAccountId: fromAccountId
    }

    let nextAccounts = applyAccountDelta(allAccounts, fromAccountId, fromSubId, -amt)
    nextAccounts = applyAccountDelta(nextAccounts, toAccountId, toSubId, amt)

    const nextAccountTxns = allAccountTxns.map(t => (
      idSet.has(t.id) ? { ...t, dueFrom: { ...t.dueFrom, status: 'received', receivedAt: settleDate } } : t
    ))

    persistBookAndAccounts({
      bookId: currentBookId,
      nextAccounts,
      nextAccountTxns: [outEntry, inEntry, ...nextAccountTxns]
    })
    show('Settled.')
  }

  async function payCreditBack({ creditAccountId, creditSubAccountId, fromAccountId, fromSubAccountId, amount, note, date, paybackOf }) {
    const amt = Number(amount || 0)
    if (!amt) return show('Enter amount.')

    const tid = uid()
    const creditOutEntry = {
      id: `txn-${tid}-credit`,
      accountId: creditAccountId,
      subAccountId: creditSubAccountId || null,
      amount: amt,
      direction: 'out',
      note: note || 'Credit payback',
      date: date || todayISO(),
      kind: 'txn',
      relatedAccountId: fromAccountId,
    }
    const walletOutEntry = {
      id: `txn-${tid}-out`,
      accountId: fromAccountId,
      subAccountId: fromSubAccountId || null,
      amount: amt,
      direction: 'out',
      note: note || 'Credit payback',
      date: date || todayISO(),
      kind: 'txn',
      relatedAccountId: creditAccountId,
    }

    let nextAccounts = applyAccountDelta(allAccounts, creditAccountId, creditSubAccountId, -amt)
    nextAccounts = applyAccountDelta(nextAccounts, fromAccountId, fromSubAccountId, -amt)

    const baseTxns = paybackOf
      ? withPaybackNoted(paybackOf, { amount: amt, date: creditOutEntry.date, entryId: `txn-${tid}` })
      : allAccountTxns

    persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns: [creditOutEntry, walletOutEntry, ...baseTxns] })
    show('Payback saved.')
  }

  async function updateAccountTxn(id, fields) {
    const original = allAccountTxns.find(t => t.id === id)
    if (!original) return

    // An entry made by a transaction is edited through that transaction, so the
    // Transaction or Family page changes with it.
    const owner = findEntryTxn(id)
    if (owner) {
      const { bookId, txn } = owner
      const isTo = id.endsWith('-to')
      const accountMoved = fields.accountId !== undefined && fields.accountId !== original.accountId
      const subMoved = !accountMoved && !isTo && (fields.subAccountId || null) !== (original.subAccountId || null)
      // An entry with no note of its own shows the category name instead.
      const noteChanged = fields.note !== undefined && fields.note !== original.note
      const nextTxn = {
        ...txn,
        amount: fields.amount ?? txn.amount,
        date: fields.date || txn.date,
        ...(noteChanged && { note: fields.note }),
        ...(accountMoved && { [isTo ? 'toAccountId' : 'accountId']: fields.accountId }),
        ...((subMoved || (accountMoved && !isTo)) && { subAccountId: fields.subAccountId || '' })
      }
      saveTxnChange(bookId, txn, nextTxn, { movedSubId: subMoved ? fields.subAccountId || null : undefined })
      show('Updated.')
      return
    }

    // Transfers, loans and paybacks are saved as two entries, one per account. The
    // other side is edited with this one so the amounts and dates can't drift apart.
    const { otherAccountId, otherSubAccountId, ...ownFields } = fields
    const other = findPairedEntry(original, allAccountTxns)
    const next = withUnitPrice({ ...original, ...ownFields })
    const changed = new Map([[id, next]])
    if (other) {
      const accountId = otherAccountId || other.accountId
      const nextOther = withUnitPrice({
        ...other,
        amount: next.amount,
        date: next.date,
        ...(other.note === original.note && { note: next.note }),
        accountId,
        subAccountId: otherAccountId ? (otherSubAccountId || null) : other.subAccountId,
      })
      // Each side keeps pointing at the account on the other side.
      const linkTo = (entry, linked) => {
        if (entry.relatedAccountId) entry.relatedAccountId = linked.accountId
        if (entry.creditToAccountId) {
          entry.creditToAccountId = linked.accountId
          entry.creditToSubAccountId = linked.subAccountId || null
        }
      }
      linkTo(next, nextOther)
      linkTo(nextOther, next)
      changed.set(other.id, nextOther)
    }
    // An asset sale is three entries: the sale, the money received and the new price.
    if (original.linkId) {
      const sale = allAccountTxns.find(t => t.linkId === original.linkId && t.kind === 'sale')
      const unitPrice = sale && Number(sale.quantity) ? next.amount / Number(sale.quantity) : undefined
      for (const t of allAccountTxns) {
        if (t.linkId !== original.linkId || t.id === id) continue
        changed.set(t.id, {
          ...t,
          date: next.date,
          ...(t.kind === 'valuation' ? { unitPrice: unitPrice ?? t.unitPrice } : { amount: next.amount }),
          ...(t.kind === 'sale' && { unitPrice })
        })
      }
    }

    let nextAccounts = allAccounts
    for (const t of allAccountTxns) {
      if (changed.has(t.id)) nextAccounts = applyAccountDelta(nextAccounts, t.accountId, t.subAccountId, -signedAmount(t))
    }
    for (const t of changed.values()) nextAccounts = applyAccountDelta(nextAccounts, t.accountId, t.subAccountId, signedAmount(t))

    let vaultUpdate = { ...vault, accounts: nextAccounts }

    // Changing a loan's bucket or amount re-books what the bucket is owed:
    // the old bucket gets its unpaid part back, the new one is charged the new unpaid part.
    if (original.kind === 'credit') {
      if (original.bucket) vaultUpdate = withBucketAdjust(vaultUpdate, original.bucket, accountLoanOutstanding(original))
      if (next.bucket) vaultUpdate = withBucketAdjust(vaultUpdate, next.bucket, -accountLoanOutstanding(next))
    }
    // Changing a payback changes how much of its loan is paid.
    const payback = findPayback([original, other].filter(Boolean), allAccountTxns)
    if (payback) {
      const { loan } = payback
      const nextLoan = withPayback(payback, { amount: Number(next.amount || 0), date: next.date })
      changed.set(loan.id, nextLoan)
      if (loan.bucket) vaultUpdate = withBucketAdjust(vaultUpdate, loan.bucket, accountLoanOutstanding(loan) - accountLoanOutstanding(nextLoan))
    }

    persist({ ...vaultUpdate, accountTxns: allAccountTxns.map(t => changed.get(t.id) || t) })
    show('Updated.')
  }

  // The price per unit follows the amount of a purchase or sale.
  function withUnitPrice(entry) {
    const quantity = Number(entry.quantity || 0)
    if (!quantity || (entry.kind !== 'purchase' && entry.kind !== 'sale')) return entry
    return { ...entry, unitPrice: (Number(entry.amount || 0) - Number(entry.fee || 0)) / quantity }
  }

  async function deleteAccountTxn(txnId) {
    const t = allAccountTxns.find(x => x.id === txnId)
    if (!t) return

    const owner = findEntryTxn(txnId)
    if (owner) {
      saveTxnChange(owner.bookId, owner.txn, null)
      show('Deleted.')
      return
    }

    // Transfers, loans and paybacks are two entries, and an asset sale is three.
    const other = findPairedEntry(t, allAccountTxns)
    const removed = allAccountTxns.filter(x => x === t || x === other || (t.linkId && x.linkId === t.linkId))
    const removedIds = new Set(removed.map(x => x.id))

    let nextAccounts = allAccounts
    for (const x of removed) nextAccounts = applyAccountDelta(nextAccounts, x.accountId, x.subAccountId, -signedAmount(x))
    let nextAccountTxns = allAccountTxns.filter(x => !removedIds.has(x.id))
    let vaultUpdate = { ...vault, accounts: nextAccounts }

    // Deleting a bucket-funded loan gives its still-unpaid part back to the bucket.
    for (const x of removed) {
      if (x.kind === 'credit' && x.bucket) vaultUpdate = withBucketAdjust(vaultUpdate, x.bucket, accountLoanOutstanding(x))
    }
    // Deleting a payback means that part of the loan is owed again.
    const payback = findPayback([t, other].filter(Boolean), nextAccountTxns)
    if (payback) {
      const { loan } = payback
      const nextLoan = withPayback(payback, null)
      nextAccountTxns = nextAccountTxns.map(x => x.id === loan.id ? nextLoan : x)
      if (loan.bucket) vaultUpdate = withBucketAdjust(vaultUpdate, loan.bucket, accountLoanOutstanding(loan) - accountLoanOutstanding(nextLoan))
    }

    persist({ ...vaultUpdate, accountTxns: nextAccountTxns })
    show('Deleted.')
  }

  async function updateAccountGroups(nextGroups) {
    await persist({ ...vault, groups: nextGroups })
  }

  async function reallocateBuckets({ accountId, fromSubId, toSubId, amount }) {
    const amt = Number(amount || 0)
    if (!amt || amt <= 0) return show('Enter a valid amount.')
    let nextAccounts = applyAccountDelta(allAccounts, accountId, fromSubId, -amt)
    nextAccounts = applyAccountDelta(nextAccounts, accountId, toSubId, amt)
    persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns: allAccountTxns })
    show('Reallocated.')
  }

  const clients = vault.clients || []

  // Context value
  const value = {
    // State
    stage, setStage,
    tab, setTab,
    month, setMonth,
    vault, setVaultState,
    currentBookId, book, groups,
    accounts, allAccounts,
    accountTxns, allAccountTxns,
    txns, filteredTxns,
    categories, categoryMeta,
    expenseCats, incomeCats,
    kpis,
    clients,
    settings: vault.settings || {},
    transactionBookTxns: vault.transaction?.txns,

    // UI State
    selectedCategory, setSelectedCategory: handleSelectCategory,
    showAddForm, setShowAddForm,
    highlightId, setHighlightId,
    focusAccountId, setFocusAccountId,
    toast, show,

    // Controls
    ...vaultControls,
    ...backupControls,
    shiftMonth,
    formatMonthLabel,

    // Account Helpers
    upsertAccount,
    deleteAccount,
    mergeAccounts,
    addAccountTxn,
    issueLoan,
    transferAccount,
    saveBucketOpening,
    payCreditBack,
    updateAccountTxn,
    deleteAccountTxn,
    reallocateBuckets,
    markDueFrom,
    unmarkDueFrom,
    settleDueFrom,

    // Transaction Helpers
    addQuickTxn,
    updateTxn,
    delTxn,
    addReimbursement,
    updateAccountGroups,
    updateAccounts,

    // Persistence
    persist,
    persistBook,
    persistBookAndAccounts,
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useAppContext() {
  const context = useContext(AppContext)
  if (!context) throw new Error('useAppContext must be used within AppProvider')
  return context
}
