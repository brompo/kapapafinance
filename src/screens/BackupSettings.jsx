import React from 'react'
import { useAppContext } from '../context/AppContext'
import RestoreModal from '../components/RestoreModal'

export default function BackupRestoreSettings({ onClose }) {
  const {
    settings, handleExport, handleImportLoad,
    backupNow, disconnectDrive, openRestorePicker, handleReset, handleWipeAll,
    cloudBusy, cloudError, cloudLastBackup, cloudStale, cloudWarnDays, cloudConnected,
    restore
  } = useAppContext()

  return (
    <div className="subPageOverlay">
      <div className="subPageHeader">
        <button className="backBtn" onClick={onClose}>←</button>
        <h1 className="subPageTitle">Backup & Restore</h1>
      </div>
      <div className="subPageBody">
        <div className="card" style={{ margin: 0 }}>
          <div style={{ fontWeight: 600 }}>Backup file</div>
          <div className="small" style={{ margin: '4px 0 12px' }}>
            {settings.pinLockEnabled
              ? 'The file is locked with your PIN. You need that PIN to restore it.'
              : 'Anyone who opens the file can read it. Turn on PIN lock in General to protect it.'}
          </div>
          <div style={{ display: 'flex', gap: 10, marginBottom: 20 }}>
            <button className="btn" style={{ flex: 1 }} onClick={handleExport}>Export JSON</button>
            <label className="btn" style={{ flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
              Import JSON
              <input type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={e => {
                const file = e.target.files?.[0]
                e.target.value = '' // so the same file can be chosen again
                if (file) handleImportLoad(file)
              }} />
            </label>
          </div>

          <div className="hr" />

          <div style={{ padding: '16px 0' }}>
            <div style={{ fontWeight: 600 }}>Google Drive</div>
            <div className="small">
              Keeps a copy in a private folder that only this app can open. Google asks you to sign in again after an hour, so tap Backup Now whenever you want a new copy.
            </div>
            {cloudLastBackup && <div className="small">Last backup: {cloudLastBackup.toLocaleString()}</div>}
            {cloudStale && <div className="small" style={{ color: '#d97706' }}>Not backed up in {cloudWarnDays} days.</div>}
            {cloudError && <div className="small" style={{ color: '#dc2626' }}>{cloudError}</div>}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <button className="btn" onClick={() => backupNow()} disabled={cloudBusy}>
              {cloudBusy ? 'Working…' : cloudConnected ? 'Backup Now' : 'Connect Drive'}
            </button>
            <button className="btn" onClick={openRestorePicker} disabled={cloudBusy}>Restore</button>
            {cloudConnected && <button className="btn" onClick={disconnectDrive} disabled={cloudBusy}>Disconnect</button>}
          </div>

          <div className="hr" style={{ marginTop: 24, marginBottom: 24 }} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button className="btn danger" onClick={handleReset}>Reset Ledger (Empty)</button>
            <button className="btn danger" onClick={handleWipeAll} style={{ color: '#dc2626', background: '#fef2f2', border: '1px solid #fee2e2' }}>Wipe All App Data</button>
          </div>
        </div>
      </div>
      {restore && <RestoreModal />}
    </div>
  )
}
