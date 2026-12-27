import React, { createContext, useContext, useState, useMemo, useEffect } from 'react'
import {
  uid, normalizeVault, isVaultEmpty, BOOK_IDS, resolveDefaultTab
} from '../utils/ledger.js'
import { collectionStatus } from '../utils/pipeline.js'
import { todayISO, monthsBetween, daysBetween, calculateAssetMetrics, monthKey, fmtTZS } from '../money.js'
import {
  SEED_KEY, PIN_FLOW_KEY, DEFAULT_TAB
} from '../constants.js'
import { findPairedEntry } from '../utils/pairedEntries.js'
import { adjustOpening, accountLoanOutstanding } from '../utils/bucketLoans.js'
import { useVault } from '../hooks/useVault.js'
import { useGoogleDrive } from '../hooks/useGoogleDrive.js'
import { loadVaultPlain, exportEncryptedBackup, importEncryptedBackup, resetAll, hasPin } from '../cryptoVault.js'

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
    setSelectedCategory: handleSelectCategory,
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
        const isPinned = localStorage.getItem(PIN_FLOW_KEY) === 'true'
        if (isPinned && hasPin()) {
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
    handleSetPin,
    handleUnlock,
    handlePinToggle,
    persist,
    persistBook: persistBookRaw,
    persistBookAndAccounts: persistBookAndAccountsRaw,
    updateSettings,
    allAccounts,
    allAccountTxns,
    pin, setPin, pin2, setPin2
  } = vaultControls

  const cloudGoogleControls = useGoogleDrive({
    vault,
    setVaultState,
    show,
    normalizeVault,
    settings: vault.settings || {},
    updateSettings,
    persist,
    setTab,
    DEFAULT_TAB,
    setStage
  })

  function handleReset() {
    if (window.confirm('Wipe all data and reset?')) {
      resetAll()
      setStage('landing')
    }
  }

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
    const d = new Date(month + '-01')
    d.setMonth(d.getMonth() + delta)
    setMonth(d.toISOString().slice(0, 7))
  }

  function formatMonthLabel(m) {
    const d = new Date(m + '-01')
    return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
  }

  function applyAccountDelta(nextAccounts, accountId, subAccountId, delta) {
    return nextAccounts.map(a => {
      if (a.id !== accountId) return a
      const subs = Array.isArray(a.subAccounts) ? a.subAccounts : []
      if (!subs.length) return { ...a, balance: Number(a.balance || 0) + delta }
      // No (or unknown) bucket given: land on Unallocated, else the first bucket,
      // so a transfer never silently drops its money.
      const targetId = subs.some(s => s.id === subAccountId)
        ? subAccountId
        : (subs.find(s => s.isUnallocated)?.id || subs[0].id)
      const nextSubs = subs.map(s => (
        s.id === targetId ? { ...s, balance: Number(s.balance || 0) + delta } : s
      ))
      return { ...a, subAccounts: nextSubs }
    })
  }

  function findAccountByIdOrName(idOrName) {
    if (!idOrName) return null
    return allAccounts.find(a => a.id === idOrName || a.name === idOrName) || null
  }

  function isInflowType(type) {
    return type === 'income' || type === 'collection'
  }

  async function addQuickTxn({ type, amount, category, note, accountId, toAccountId, date, subAccountId, clientId, recurring, pendingClient, updateDefaultAccount, needsCompliance, complianceAmount, projectId, expenditureId, routeTo }) {
    const amt = Number(amount || 0)
    if (!amt || amt <= 0) { show('Enter a valid amount.'); return false; }
    if (categoryMeta.requireAccountForTxns && !accountId) { show('Please select an account.'); return false; }

    const isRecurring = recurring && recurring.count > 1;
    const count = isRecurring ? recurring.count : 1;
    const freq = isRecurring ? recurring.freq : 'none';

    const newTxns = [];
    const newAcctTxns = [];
    const baseDate = new Date(date || todayISO());
    let totalDelta = 0;

    for (let i = 0; i < count; i++) {
      const iterId = uid();
      let iterDate = new Date(baseDate.getTime());

      if (i > 0) {
        if (freq === 'daily') iterDate.setDate(iterDate.getDate() + i);
        else if (freq === 'weekly') iterDate.setDate(iterDate.getDate() + (i * 7));
        else if (freq === 'monthly') iterDate.setMonth(iterDate.getMonth() + i);
        else if (freq === 'yearly') iterDate.setFullYear(iterDate.getFullYear() + i);
      }

      const iterDateStr = iterDate.toISOString().slice(0, 10);
      const iterNote = isRecurring
        ? `${note ? note.trim() + ' ' : ''}(${i + 1} of ${count})`
        : (note ? note.trim() : '');

      const t = {
        id: iterId,
        type,
        amount: amt,
        category,
        note: iterNote,
        date: iterDateStr,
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
      totalDelta += (isInflowType(t.type) ? amt : -amt);

      if (t.accountId) {
        const acct = allAccounts.find(a => String(a.id) === String(t.accountId) || a.name === t.accountId);
        if (acct) {
          const subs = Array.isArray(acct.subAccounts) ? acct.subAccounts : [];
          const targetSubId = subs.length
            ? (subAccountId && subs.find(s => s.id === subAccountId)
              ? subAccountId
              : (subs.find(s => s.isUnallocated)?.id || subs[0]?.id))
            : null;

          const entry = {
            id: `txn-${t.id}`,
            accountId: acct.id,
            subAccountId: targetSubId,
            amount: amt,
            direction: isInflowType(t.type) ? 'in' : 'out',
            kind: 'txn',
            relatedAccountId: t.toAccountId || null,
            note: t.note || t.category,
            date: t.date,
            clientId: t.clientId || ''
          };
          newAcctTxns.push(entry);
        }
      }

      if (t.toAccountId) {
        const acct = allAccounts.find(a => String(a.id) === String(t.toAccountId) || a.name === t.toAccountId);
        if (acct) {
          const subs = Array.isArray(acct.subAccounts) ? acct.subAccounts : [];
          const targetSubId = subs.length
            ? (subAccountId && subs.find(s => s.id === subAccountId)
              ? subAccountId
              : (subs.find(s => s.isUnallocated)?.id || subs[0]?.id))
            : null;

          const entry = {
            id: `txn-${t.id}-to`,
            accountId: acct.id,
            subAccountId: targetSubId,
            amount: amt,
            direction: 'in',
            kind: 'txn',
            relatedAccountId: t.accountId || null,
            note: t.note || t.category,
            date: t.date,
            clientId: t.clientId || ''
          };
          newAcctTxns.push(entry);
        }
      }
    }

    let nextAccounts = allAccounts
    let nextAccountTxns = allAccountTxns

    if (newAcctTxns.length > 0) {
      const activeTxnIds = new Set(newAcctTxns.map(e => String(e.accountId)));
      // Update account balances
      nextAccounts = allAccounts.map(a => {
        let delta = 0;
        if (activeTxnIds.has(String(a.id)) || activeTxnIds.has(a.name)) {
          // This account was involved in at least one of the new transactions
          const relatedEntries = newAcctTxns.filter(e => String(e.accountId) === String(a.id) || e.accountName === a.name);
          delta = relatedEntries.reduce((s, e) => s + (e.direction === 'in' ? e.amount : -e.amount), 0);
        }
        if (!delta) return a;

        const subs = Array.isArray(a.subAccounts) ? a.subAccounts : [];
        if (!subs.length) return { ...a, balance: Number(a.balance || 0) + delta };

        // For simplicity, apply to first sub if not specified, otherwise specific sub
        const targetSubId = subAccountId || subs[0]?.id;
        const nextSubs = subs.map(s => (
          s.id === targetSubId ? { ...s, balance: Number(s.balance || 0) + delta } : s
        ));
        return { ...a, subAccounts: nextSubs };
      });

      nextAccountTxns = [...newAcctTxns.reverse(), ...allAccountTxns];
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

  async function updateTxn(original, next) {
    const nextTxns = txns.map(t => (t.id === original.id ? next : t))

    let nextAccounts = allAccounts
    const oldAccount = findAccountByIdOrName(original.accountId)
    const newAccount = findAccountByIdOrName(next.accountId)

    const oldDelta = isInflowType(original.type) ? Number(original.amount || 0) : -Number(original.amount || 0)
    const newDelta = isInflowType(next.type) ? Number(next.amount || 0) : -Number(next.amount || 0)

    if (oldAccount) {
      nextAccounts = nextAccounts.map(a => {
        if (a.id !== oldAccount.id) return a
        const subs = Array.isArray(a.subAccounts) ? a.subAccounts : []
        if (!subs.length) return { ...a, balance: Number(a.balance || 0) - oldDelta }
        const targetSubId = subs[0]?.id
        const nextSubs = subs.map(s => (
          s.id === targetSubId ? { ...s, balance: Number(s.balance || 0) - oldDelta } : s
        ))
        return { ...a, subAccounts: nextSubs }
      })
    }
    if (newAccount) {
      nextAccounts = nextAccounts.map(a => {
        if (a.id !== newAccount.id) return a
        const subs = Array.isArray(a.subAccounts) ? a.subAccounts : []
        if (!subs.length) return { ...a, balance: Number(a.balance || 0) + newDelta }
        const targetSubId = subs[0]?.id
        const nextSubs = subs.map(s => (
          s.id === targetSubId ? { ...s, balance: Number(s.balance || 0) + newDelta } : s
        ))
        return { ...a, subAccounts: nextSubs }
      })
    }

    // Only this book's own entries are rebuilt below. Transfers, opening balances,
    // adjustments and the other book's entries share kind 'txn' and must be kept.
    const rebuiltIds = new Set(txns.flatMap(t => [`txn-${t.id}`, `txn-${t.id}-to`]))
    const nonTxnEntries = allAccountTxns.filter(t => t.kind !== 'txn')
    const otherTxnEntries = allAccountTxns.filter(t => t.kind === 'txn' && !rebuiltIds.has(t.id))
    const txnEntries = []
    nextTxns.forEach(t => {
      if (t.accountId) {
        const acct = findAccountByIdOrName(t.accountId)
        if (acct) {
          const subs = Array.isArray(acct.subAccounts) ? acct.subAccounts : []
          const targetSubId = subs.length ? subs[0]?.id : null
          txnEntries.push({
            id: `txn-${t.id}`,
            accountId: acct.id,
            subAccountId: targetSubId,
            amount: Number(t.amount || 0),
            direction: isInflowType(t.type) ? 'in' : 'out',
            kind: 'txn',
            relatedAccountId: t.toAccountId || null,
            note: t.note || t.category,
            date: t.date || todayISO(),
            clientId: t.clientId || ''
          })
        }
      }
      if (t.toAccountId) {
        const acct = findAccountByIdOrName(t.toAccountId)
        if (acct) {
          const subs = Array.isArray(acct.subAccounts) ? acct.subAccounts : []
          const targetSubId = subs.length ? subs[0]?.id : null
          txnEntries.push({
            id: `txn-${t.id}-to`,
            accountId: acct.id,
            subAccountId: targetSubId,
            amount: Number(t.amount || 0),
            direction: 'in',
            kind: 'txn',
            relatedAccountId: t.accountId || null,
            note: t.note || t.category,
            date: t.date || todayISO(),
            clientId: t.clientId || ''
          })
        }
      }
    })

    persistBookAndAccounts({
      bookId: currentBookId,
      nextBook: { ...book, txns: nextTxns },
      nextAccounts,
      nextAccountTxns: [...txnEntries, ...otherTxnEntries, ...nonTxnEntries]
    })
    show('Updated.')
  }

  async function delTxn(id) {
    const t = txns.find(x => x.id === id)
    if (!t) return

    let nextAccounts = allAccounts
    let nextAccountTxns = allAccountTxns

    if (t.accountId) {
      const acct = findAccountByIdOrName(t.accountId)
      if (acct) {
        const entryId = `txn-${t.id}`
        const entry = allAccountTxns.find(at => at.id === entryId)

        if (entry) {
          const delta = isInflowType(t.type) ? -Number(t.amount || 0) : Number(t.amount || 0)
          const subs = Array.isArray(acct.subAccounts) ? acct.subAccounts : []
          const subId = entry.subAccountId || t.subAccountId || (subs.length ? subs[0].id : null)
          nextAccounts = applyAccountDelta(nextAccounts, acct.id, subId, delta)
          nextAccountTxns = nextAccountTxns.filter(at => at.id !== entryId)
        }
      }
    }

    if (t.toAccountId) {
      const acct = findAccountByIdOrName(t.toAccountId)
      if (acct) {
        const entryId = `txn-${t.id}-to`
        const entry = allAccountTxns.find(at => at.id === entryId)

        if (entry) {
          const delta = -Number(t.amount || 0) // Reverse 'in'
          const subs = Array.isArray(acct.subAccounts) ? acct.subAccounts : []
          const subId = entry.subAccountId || t.subAccountId || (subs.length ? subs[0].id : null)
          nextAccounts = applyAccountDelta(nextAccounts, acct.id, subId, delta)
          nextAccountTxns = nextAccountTxns.filter(at => at.id !== entryId)
        }
      }
    }

    const nextTxns = txns.filter(x => x.id !== id)

    persistBookAndAccounts({
      bookId: currentBookId,
      nextBook: { ...book, txns: nextTxns },
      nextAccounts,
      nextAccountTxns
    })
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

    let nextAccounts = applyAccountDelta(allAccounts, accountId, subAccountId, amt)
    const entry = {
      id: `txn-${reimbTxn.id}`,
      accountId,
      subAccountId,
      amount: amt,
      direction: 'in',
      kind: 'txn',
      relatedAccountId: null,
      note: reimbTxn.note,
      date: reimbTxn.date,
      clientId: ''
    }
    const nextAccountTxns = [entry, ...allAccountTxns]

    persistBookAndAccounts({
      bookId: currentBookId,
      nextBook: { ...book, txns: nextTxns },
      nextAccounts,
      nextAccountTxns
    })
    show('Reimbursement saved.')
  }

  async function upsertAccount(acc) {
    const exists = allAccounts.find(a => a.id === acc.id)
    const nextAccounts = exists
      ? allAccounts.map(a => a.id === acc.id ? acc : a)
      : [...allAccounts, acc]

    persistBookAndAccounts({ bookId: currentBookId, nextAccounts })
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

    const amt = Number(fromAcc.balance || 0)
    const today = todayISO()
    const newEntries = amt ? [
      {
        id: `txn-${uid()}`, accountId: fromAcc.id, subAccountId: null,
        amount: Math.abs(amt), direction: amt > 0 ? 'out' : 'in', kind: 'adjust',
        note: `Merged into ${intoAcc.name}`, date: today
      },
      {
        id: `txn-${uid()}`, accountId: intoAcc.id, subAccountId: null,
        amount: Math.abs(amt), direction: amt > 0 ? 'in' : 'out', kind: 'adjust',
        note: `Merged from ${fromAcc.name}`, date: today
      }
    ] : []

    const nextAccounts = allAccounts.map(a => {
      if (a.id === intoAcc.id) return { ...a, balance: Number(a.balance || 0) + amt }
      if (a.id === fromAcc.id) return { ...a, balance: 0, archived: true }
      return a
    })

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
  async function saveBucketOpening({ bookUpdate, moves, bucketName, date }) {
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
    persistBookAndAccounts({ nextBook: bookUpdate, nextAccounts, nextAccountTxns: [...entries, ...allAccountTxns] })
  }

  async function transferAccount(params) {
    const { fromId, toId, amount, note, fromSubAccountId, toSubAccountId, date, patchTxn, bucketRestore } = params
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

    const baseTxns = patchTxn
      ? allAccountTxns.map(t => t.id === patchTxn.id ? { ...t, ...patchTxn.fields } : t)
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

  async function payCreditBack({ creditAccountId, creditSubAccountId, fromAccountId, fromSubAccountId, amount, note, date, patchTxn }) {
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

    const baseTxns = patchTxn
      ? allAccountTxns.map(t => t.id === patchTxn.id ? { ...t, ...patchTxn.fields } : t)
      : allAccountTxns

    persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns: [creditOutEntry, walletOutEntry, ...baseTxns] })
    show('Payback saved.')
  }

  async function updateAccountTxn(id, fields) {
    const original = allAccountTxns.find(t => t.id === id)
    if (!original) return

    // Transfers, loans and paybacks are saved as two entries, one per account. The
    // other side is edited with this one so the amounts and dates can't drift apart.
    const { otherAccountId, otherSubAccountId, ...ownFields } = fields
    const other = findPairedEntry(original, allAccountTxns)
    const next = { ...original, ...ownFields }
    let nextOther = null
    if (other) {
      const accountId = otherAccountId || other.accountId
      nextOther = {
        ...other,
        amount: next.amount,
        date: next.date,
        ...(other.note === original.note && { note: next.note }),
        accountId,
        subAccountId: otherAccountId ? (otherSubAccountId || null) : other.subAccountId,
      }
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
    }

    const oldDelta = original.direction === 'in' ? Number(original.amount || 0) : -Number(original.amount || 0)
    const newDelta = next.direction === 'in' ? Number(next.amount || 0) : -Number(next.amount || 0)

    let nextAccounts = applyAccountDelta(allAccounts, original.accountId, original.subAccountId, -oldDelta)
    nextAccounts = applyAccountDelta(nextAccounts, next.accountId, next.subAccountId, newDelta)
    if (nextOther) {
      const signed = (t) => t.direction === 'in' ? Number(t.amount || 0) : -Number(t.amount || 0)
      nextAccounts = applyAccountDelta(nextAccounts, other.accountId, other.subAccountId, -signed(other))
      nextAccounts = applyAccountDelta(nextAccounts, nextOther.accountId, nextOther.subAccountId, signed(nextOther))
    }

    const nextAccountTxns = allAccountTxns.map(t => t.id === id ? next : t.id === other?.id ? nextOther : t)

    // If this entry is linked to a book transaction, sync date/amount/note there too
    let nextBook
    if (original.kind === 'txn') {
      const catId = id.replace(/^txn-/, '').replace(/-to$/, '')
      const bookTxn = txns.find(t => t.id === catId)
      if (bookTxn) {
        const updatedBookTxn = {
          ...bookTxn,
          ...(fields.date !== undefined && { date: fields.date }),
          ...(fields.amount !== undefined && { amount: fields.amount }),
          ...(fields.note !== undefined && { note: fields.note }),
        }
        nextBook = { ...book, txns: txns.map(t => t.id === catId ? updatedBookTxn : t) }
      }
    }

    // Changing a loan's bucket or amount re-books what the bucket is owed:
    // the old bucket gets its unpaid part back, the new one is charged the new unpaid part.
    const oldBucket = original.kind === 'credit' ? original.bucket : null
    const newBucket = next.kind === 'credit' ? next.bucket : null
    if (oldBucket || newBucket) {
      let vaultUpdate = { ...vault, accounts: nextAccounts, accountTxns: nextAccountTxns }
      if (nextBook) vaultUpdate[currentBookId] = { ...book, ...nextBook }
      if (oldBucket) vaultUpdate = withBucketAdjust(vaultUpdate, oldBucket, accountLoanOutstanding(original))
      if (newBucket) vaultUpdate = withBucketAdjust(vaultUpdate, newBucket, -accountLoanOutstanding(next))
      persist(vaultUpdate)
    } else {
      persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns, nextBook })
    }
    show('Updated.')
  }

  async function deleteAccountTxn(txnId) {
    const t = allAccountTxns.find(x => x.id === txnId)
    if (!t) return

    // Loan and payback entries are created in pairs sharing a base id, e.g.
    // txn-abc-loan / txn-abc-out  or  txn-abc-out / txn-abc-in
    const baseMatch = txnId.match(/^(.+)-(loan|out|in)$/)
    const toDelete = baseMatch
      ? new Set(allAccountTxns.filter(x => x.id.startsWith(baseMatch[1] + '-')).map(x => x.id))
      : new Set([txnId])

    let nextAccounts = allAccounts
    for (const id of toDelete) {
      const tx = allAccountTxns.find(x => x.id === id)
      if (!tx) continue
      const delta = tx.direction === 'in' ? -Number(tx.amount || 0) : Number(tx.amount || 0)
      nextAccounts = applyAccountDelta(nextAccounts, tx.accountId, tx.subAccountId, delta)
    }

    const nextAccountTxns = allAccountTxns.filter(x => !toDelete.has(x.id))

    // Derive category txn ids from account entries with kind 'txn' (id pattern: txn-<catId> or txn-<catId>-to)
    const catIdsToDelete = new Set(
      [...toDelete]
        .map(id => allAccountTxns.find(x => x.id === id))
        .filter(x => x?.kind === 'txn')
        .map(x => x.id.replace(/^txn-/, '').replace(/-to$/, ''))
    )
    const nextBook = catIdsToDelete.size > 0
      ? { ...book, txns: txns.filter(t => !catIdsToDelete.has(t.id)) }
      : undefined

    // Deleting a bucket-funded loan gives its still-unpaid part back to the bucket.
    const bucketRefunds = [...toDelete]
      .map(id => allAccountTxns.find(x => x.id === id))
      .filter(x => x?.kind === 'credit' && x.bucket)
    if (bucketRefunds.length) {
      let vaultUpdate = { ...vault, accounts: nextAccounts, accountTxns: nextAccountTxns }
      if (nextBook) vaultUpdate[currentBookId] = { ...book, ...nextBook }
      for (const x of bucketRefunds) vaultUpdate = withBucketAdjust(vaultUpdate, x.bucket, accountLoanOutstanding(x))
      persist(vaultUpdate)
    } else {
      persistBookAndAccounts({ bookId: currentBookId, nextAccounts, nextAccountTxns, nextBook })
    }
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
    ...cloudGoogleControls,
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

    // Auth & Security
    pin, setPin, pin2, setPin2,
    handleSetPin, handleUnlock, handleReset,
    handlePinToggle,
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useAppContext() {
  const context = useContext(AppContext)
  if (!context) throw new Error('useAppContext must be used within AppProvider')
  return context
}
