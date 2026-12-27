import { useEffect, useRef, useState } from 'react';
import { exportBackup, flushPendingWrites, openBackup, parseBackup } from '../cryptoVault.js';
import { normalizeVault, isVaultEmpty, BOOK_IDS } from '../utils/ledger.js';
import { todayISO } from '../money.js';
import { saveFile } from '../utils/saveFile.js';
import * as drive from '../utils/googleDrive.js';
import { CLOUD_BACKUP_WARN_DAYS_DEFAULT, CLOUD_BACKUP_LATEST_NAME, CLOUD_BACKUP_PREFIX } from '../constants.js';

const AUTO_BACKUP_MS = 5 * 60 * 1000

// Read once as the page loads, then used when the app is unlocked.
let signInResult = drive.readSignInResult()

// What a backup holds, so the person can tell it is the right one before it
// replaces their data.
function summarize(data) {
  const txns = BOOK_IDS.flatMap(id => data[id]?.txns || [])
  const dates = [...txns, ...data.accountTxns].map(t => t.date).filter(d => d && d <= todayISO()).sort()
  return { accounts: data.accounts.length, entries: txns.length, lastDate: dates[dates.length - 1] || '' }
}

export function useBackups({ stage, settings, patchSettings, replaceVault, show }) {
  const [cloudBusy, setCloudBusy] = useState(false)
  const [cloudError, setCloudError] = useState('')
  // Open restore: { files?, fileId?, backup?, pin, data?, summary?, error? }
  const [restore, setRestore] = useState(null)
  const lastAuto = useRef(0)

  const cloudBackup = settings.cloudBackup || {}
  const cloudGoogle = cloudBackup.google || {}
  const cloudConnected = !!cloudGoogle.connected
  const cloudWarnDays = cloudBackup.warnDays || CLOUD_BACKUP_WARN_DAYS_DEFAULT
  const cloudLastBackup = cloudGoogle.lastBackupAt ? new Date(cloudGoogle.lastBackupAt) : null
  const cloudStale = cloudConnected && (!cloudLastBackup || Date.now() - cloudLastBackup.getTime() > cloudWarnDays * 86400000)

  const patchGoogle = (fields) => patchSettings(current => ({
    ...current,
    cloudBackup: { ...current.cloudBackup, google: { ...current.cloudBackup?.google, ...fields } }
  }))

  // Coming back from Google: finish what the person tapped before leaving.
  useEffect(() => {
    if (stage !== 'app' || !signInResult) return
    const { error, next } = signInResult
    signInResult = null
    if (error) { show(error); return }
    patchGoogle({ connected: true })
    if (next === 'restore') openRestorePicker()
    else backupNow()
  }, [stage])

  useEffect(() => {
    if (stage !== 'app' || !cloudConnected) return
    const onHide = () => {
      if (document.visibilityState !== 'hidden' || !drive.isSignedIn()) return
      if (Date.now() - lastAuto.current < AUTO_BACKUP_MS) return
      lastAuto.current = Date.now()
      backupNow({ silent: true })
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [stage, cloudConnected])

  async function handleExport() {
    try {
      await flushPendingWrites()
      const saved = await saveFile(`kapapa-finance-backup-${todayISO()}.json`, exportBackup(), 'application/json')
      if (saved) show('Backup file created.')
    } catch {
      show('Could not create the backup file.')
    }
  }

  async function backupNow({ silent = false } = {}) {
    if (cloudBusy) return
    if (!drive.isSignedIn()) {
      if (!silent) drive.signIn('backup')
      return
    }
    setCloudBusy(true)
    setCloudError('')
    try {
      await flushPendingWrites()
      const content = exportBackup()
      const files = await drive.listFiles(CLOUD_BACKUP_PREFIX)
      // The latest copy, plus one dated copy per day to go back to.
      for (const name of [CLOUD_BACKUP_LATEST_NAME, `${CLOUD_BACKUP_PREFIX}${todayISO()}.json`]) {
        await drive.uploadFile({ name, content, fileId: files.find(f => f.name === name)?.id })
      }
      patchGoogle({ lastBackupAt: new Date().toISOString() })
      if (!silent) show('Backup complete.')
    } catch (e) {
      setCloudError(`Backup failed. ${e.message}`)
      if (!silent) show('Backup failed.')
    } finally {
      setCloudBusy(false)
    }
  }

  function disconnectDrive() {
    drive.signOut()
    patchGoogle({ connected: false })
    show('Disconnected.')
  }

  async function openRestorePicker() {
    if (!drive.isSignedIn()) return drive.signIn('restore')
    setCloudBusy(true)
    setCloudError('')
    try {
      const files = (await drive.listFiles(CLOUD_BACKUP_PREFIX)).sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime))
      if (!files.length) show('There are no backups in your Google Drive yet.')
      else setRestore({ files, fileId: files[0].id, pin: '' })
    } catch (e) {
      setCloudError(`Could not load backups. ${e.message}`)
    } finally {
      setCloudBusy(false)
    }
  }

  // Reads as far as it can: a backup made with a PIN waits for that PIN.
  async function openInto(base, backup, pin) {
    const next = { ...base, backup, pin, error: '' }
    if (backup.needsPin && !pin) return setRestore(next)
    try {
      const data = normalizeVault(await openBackup(backup, pin))
      if (isVaultEmpty(data)) throw new Error('This backup has no accounts or entries in it.')
      setRestore({ ...next, data, summary: summarize(data) })
    } catch (e) {
      setRestore({ ...next, error: e.message })
    }
  }

  async function handleImportLoad(file) {
    try {
      await openInto({}, parseBackup(await file.text()), '')
    } catch (e) {
      show(e.message)
    }
  }

  // The restore pop-up's main button: open the backup first, then replace.
  async function continueRestore() {
    setCloudBusy(true)
    try {
      if (restore.data) {
        await replaceVault(restore.data)
        setRestore(null)
        show('Restore complete.')
      } else {
        const backup = restore.backup || parseBackup(await drive.downloadFile(restore.fileId))
        await openInto(restore, backup, restore.pin)
      }
    } catch (e) {
      setRestore({ ...restore, error: e.message || 'Restore failed. Your data was not changed.' })
    } finally {
      setCloudBusy(false)
    }
  }

  return {
    handleExport, handleImportLoad,
    cloudBusy, cloudError, cloudStale, cloudLastBackup, cloudWarnDays, cloudConnected,
    backupNow, disconnectDrive, openRestorePicker,
    restore, setRestore, continueRestore
  }
}
