import React from 'react'
import { useAppContext } from '../context/AppContext'

export default function RestoreModal() {
  const { restore, setRestore, continueRestore, cloudBusy } = useAppContext()
  const { files, fileId, backup, pin, data, summary, error } = restore

  return (
    <div className="modalBackdrop" onClick={() => setRestore(null)}>
      <div className="modalCard" onClick={e => e.stopPropagation()}>
        <div className="modalTitle">Restore a backup</div>

        {files && !data && (
          <div className="field">
            <label>Backup</label>
            <select value={fileId} onChange={e => setRestore({ files, fileId: e.target.value, pin: '' })}>
              {files.map(f => <option key={f.id} value={f.id}>{new Date(f.modifiedTime).toLocaleString()}</option>)}
            </select>
          </div>
        )}

        {backup?.needsPin && !data && (
          <div className="field">
            <label htmlFor="restore-pin">PIN used when this backup was made</label>
            <input id="restore-pin" type="password" value={pin} autoFocus autoComplete="off"
              onChange={e => setRestore({ ...restore, pin: e.target.value, error: '' })} />
          </div>
        )}

        {data && (
          <div style={{ lineHeight: 1.5, margin: '12px 0' }}>
            <p style={{ margin: 0 }}>
              This backup has {summary.accounts} accounts and {summary.entries} transactions
              {summary.lastDate && <>, up to {new Date(`${summary.lastDate}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</>}.
            </p>
            <p style={{ margin: '8px 0 0', fontWeight: 600 }}>It replaces everything in the app now.</p>
          </div>
        )}

        {error && <div className="formError">{error}</div>}

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16 }}>
          <button className="btn" onClick={() => setRestore(null)}>Cancel</button>
          <button className={`btn ${data ? 'danger' : 'primary'}`} onClick={continueRestore}
            disabled={cloudBusy || (!data && backup?.needsPin && !pin)}>
            {data ? 'Replace my data' : 'Continue'}
          </button>
        </div>
      </div>
    </div>
  )
}
