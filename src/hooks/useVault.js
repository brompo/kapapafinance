import { useRef, useState } from 'react';
import { loadVault, saveVault, saveVaultPlain, isPinActive, lockWithPin, unlockForGood, resetAll } from '../cryptoVault.js';
import { SEED_KEY } from '../constants.js';
import { resolveDefaultTab, BOOK_IDS } from '../utils/ledger.js';

const WIPE_WARNING = 'This deletes every account and entry on this device, and it can\'t be undone unless you have a backup file. Delete everything?'

export function useVault({
  setStage,
  setTab,
  show,
  isVaultEmpty,
  normalizeVault,
  vault,
  setVaultState
}) {
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');

  // The newest data, also inside work that started before the last save (a backup
  // upload, say), so finishing it can't write older data over newer.
  const vaultRef = useRef(vault)
  vaultRef.current = vault

  const allAccounts = vault.accounts || [];
  const allAccountTxns = vault.accountTxns || [];

  async function handlePinToggle(nextEnabled) {
    if (nextEnabled) {
      setPin('')
      setPin2('')
      setStage('setpin')
      return
    }
    // The app is already unlocked here, so the data in memory is the data to keep.
    try {
      const nextVault = { ...vaultRef.current, settings: { ...vaultRef.current.settings, pinLockEnabled: false } }
      await unlockForGood(nextVault)
      setVaultState(nextVault)
      setPin('')
      show('PIN lock disabled.')
    } catch {
      show('Could not disable PIN lock.')
    }
  }

  function goToApp(data) {
    setPin2('')
    setStage('app')
    setTab(resolveDefaultTab(data))
  }

  function cancelSetPin() {
    setPin('')
    goToApp(vaultRef.current)
  }

  function handleSetPinNext() {
    if (!pin || pin.length < 4) return show('PIN must be at least 4 digits/characters.')
    setPin2('')
    setStage('setpin2')
  }

  async function handleSetPinConfirm() {
    if (pin !== pin2) {
      setPin2('')
      return show('PINs do not match.')
    }
    try {
      const data = { ...vaultRef.current, settings: { ...vaultRef.current.settings, pinLockEnabled: true } }
      await lockWithPin(pin, data)
      setVaultState(data)
      goToApp(data)
      show('PIN lock enabled.')
    } catch (e) {
      show(e.message || 'Failed to set PIN.')
    }
  }

  async function handleUnlock() {
    try {
      let data = normalizeVault(await loadVault(pin))
      if (!localStorage.getItem(SEED_KEY) && isVaultEmpty(data)) {
        localStorage.setItem(SEED_KEY, '0')
      }
      data = { ...data, settings: { ...data.settings, pinLockEnabled: true } }
      setVaultState(data)
      goToApp(data)
      show('Unlocked.')
    } catch {
      show('Wrong PIN or vault corrupted.')
    }
  }

  // Writes to whichever copy is live: encrypted with a PIN, plain without.
  async function save(nextVault) {
    if (isPinActive()) await saveVault(pin, nextVault)
    else saveVaultPlain(nextVault)
  }

  async function persist(nextVault) {
    if (!nextVault) return

    // Safety Lock: Prevent overwriting a populated vault with an empty one
    const hasTxns = (v) => BOOK_IDS.some(id => v?.[id]?.txns?.length > 0)
    const current = vaultRef.current
    const currentHasData = (current?.accounts?.length > 0 || hasTxns(current))
    const nextIsEmpty = (!nextVault?.accounts?.length && !hasTxns(nextVault))

    if (currentHasData && nextIsEmpty) {
      console.error('CRITICAL: Attempted to save an empty vault over an existing one. BLOCKED.')
      show('Data Safety: Save Blocked (Empty state detected)')
      return
    }

    vaultRef.current = nextVault
    setVaultState(nextVault)
    try {
      await save(nextVault)
    } catch {
      show('Could not save (are you locked?)')
    }
  }

  // Puts a backup's data in place of what is here now. It is saved first, so a
  // failure leaves the current data as it was. This device's own PIN lock and
  // Google Drive connection stay.
  async function replaceVault(data) {
    const { cloudBackup } = vaultRef.current.settings || {}
    const nextVault = {
      ...data,
      settings: { ...data.settings, pinLockEnabled: isPinActive(), cloudBackup }
    }
    await save(nextVault)
    vaultRef.current = nextVault
    setVaultState(nextVault)
  }

  // Empties accounts, entries and categories. Settings and the PIN stay.
  async function handleReset() {
    if (!window.confirm(WIPE_WARNING)) return
    try {
      await replaceVault({ ...normalizeVault(null), settings: vaultRef.current.settings })
      show('Reset complete.')
    } catch {
      show('Could not reset.')
    }
  }

  // Back to a new install. Also the way out for a forgotten PIN.
  function handleWipeAll() {
    if (!window.confirm(WIPE_WARNING)) return
    resetAll()
    localStorage.removeItem(SEED_KEY)
    setPin('')
    setPin2('')
    const empty = normalizeVault(null)
    vaultRef.current = empty
    setVaultState(empty)
    setStage('landing')
    show('All data cleared.')
  }

  function updateSettings(next) {
    return persist({ ...vault, settings: next })
  }

  // For work that finishes later: `change` gets the settings as they are then.
  function patchSettings(change) {
    const current = vaultRef.current
    return persist({ ...current, settings: change(current.settings || {}) })
  }

  function persistBook(bookId, nextBook, nextClients) {
    const vaultUpdate = { ...vault, [bookId]: nextBook }
    if (nextClients) vaultUpdate.clients = nextClients
    return persist(vaultUpdate)
  }

  function persistBookAndAccounts({ bookId, nextBook, nextAccounts, nextAccountTxns, nextClients }) {
    const vaultUpdate = {
      ...vault,
      accounts: nextAccounts ?? allAccounts,
      accountTxns: nextAccountTxns ?? allAccountTxns
    }
    if (nextBook) vaultUpdate[bookId] = nextBook
    if (nextClients) vaultUpdate.clients = nextClients
    return persist(vaultUpdate)
  }

  return {
    pin, setPin,
    pin2, setPin2,

    handlePinToggle,
    handleSetPinNext,
    handleSetPinConfirm,
    cancelSetPin,
    handleUnlock,
    handleReset,
    handleWipeAll,
    persist,
    replaceVault,
    updateSettings,
    patchSettings,
    persistBook,
    persistBookAndAccounts,

    allAccounts,
    allAccountTxns
  }
}
