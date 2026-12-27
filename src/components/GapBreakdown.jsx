import React, { useMemo, useState } from 'react'
import { fmtTZS } from '../money'
import { computeGapBreakdown } from '../utils/gap'

const MAX_ROWS = 8
const gapText = (gap) => (gap === 0 ? 'Match' : `${gap < 0 ? 'Short' : 'Over'} by ${fmtTZS(Math.abs(gap))}`)
const signedText = (v) => `${v > 0 ? '+' : '−'}${fmtTZS(Math.abs(v))}`
const amountStyle = (v) => ({ fontWeight: 700, whiteSpace: 'nowrap', color: v > 0 ? '#16a34a' : '#ef4444' })
const ROW = { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: '1px solid #f1f5f9', fontSize: 13 }
const HINT = { fontSize: 11, color: '#64748b', marginTop: 2 }

// Lists, for every month, the entries that moved the family accounts and the
// buckets by different amounts, with the gap left at the end of that month.
export function GapBreakdown({ data, viewedMonth, formatMonthLabel, onOpenAccount, onClose }) {
  const { start, startAccounts, startBuckets, months } = useMemo(() => computeGapBreakdown(data), [data])
  const [expanded, setExpanded] = useState({})
  const shown = months.filter(m => m.month === viewedMonth || m.entries.length > 0 || m.other !== 0)

  return (
    <div className="modalBackdrop" onClick={onClose}>
      <div className="modalCard" onClick={e => e.stopPropagation()} style={{ maxHeight: '72vh', overflowY: 'auto', marginBottom: 80 }}>
        <div className="modalTitle">Gap month by month</div>
        <div style={{ fontSize: 12, color: '#64748b', marginBottom: 12 }}>
          Entries that changed your accounts and buckets by different amounts. A plus means accounts went up more than buckets.
        </div>

        {shown.map(m => {
          const rows = expanded[m.month] ? m.entries : m.entries.slice(0, MAX_ROWS)
          return (
            <div key={m.month} style={{ marginBottom: 12, padding: '10px 12px', borderRadius: 14, border: `1px solid ${m.month === viewedMonth ? '#818cf8' : '#e2e8f0'}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, paddingBottom: 8 }}>
                <div style={{ fontSize: 14, fontWeight: 700 }}>{formatMonthLabel(m.month)}</div>
                <div style={{ fontSize: 12, fontWeight: 700, color: m.gap === 0 ? '#16a34a' : '#92400e' }}>{gapText(m.gap)}</div>
              </div>
              {rows.map(e => (
                <div key={e.key} onClick={e.accountId ? () => onOpenAccount(e.accountId) : undefined} style={{ ...ROW, cursor: e.accountId ? 'pointer' : 'default' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{e.title}</div>
                    <div style={HINT}>{e.date}{e.accountName ? ` · ${e.accountName}` : ''}</div>
                    <div style={HINT}>{e.reason}</div>
                  </div>
                  <div style={amountStyle(e.amount)}>{signedText(e.amount)}{e.accountId ? ' ›' : ''}</div>
                </div>
              ))}
              {m.entries.length > rows.length && (
                <button className="miniBtn" type="button" onClick={() => setExpanded({ ...expanded, [m.month]: true })}>
                  Show {m.entries.length - rows.length} more
                </button>
              )}
              {m.other !== 0 && (
                <div style={ROW}>
                  <div>
                    <div style={{ fontWeight: 600 }}>Not from a single entry</div>
                    <div style={HINT}>For example price changes, or accounts split into buckets.</div>
                  </div>
                  <div style={amountStyle(m.other)}>{signedText(m.other)}</div>
                </div>
              )}
              {m.entries.length === 0 && m.other === 0 && <div style={{ ...ROW, color: '#64748b' }}>Nothing changed the gap this month.</div>}
              {m.change !== 0 && (
                <div style={{ ...ROW, fontWeight: 700 }}>
                  <span>Change this month</span><span style={amountStyle(m.change)}>{signedText(m.change)}</span>
                </div>
              )}
            </div>
          )
        })}

        <div style={{ padding: '10px 12px', borderRadius: 14, background: '#f8fafc', fontSize: 13 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontWeight: 700 }}>
            <span>Before your first entry</span><span>{gapText(start)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 6 }}><span>Bucket opening balances</span><span>{fmtTZS(startBuckets)}</span></div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 4 }}><span>Account money with no entry behind it</span><span>{fmtTZS(startAccounts)}</span></div>
          <div style={HINT}>These have no date, so they count in every month.</div>
        </div>

        <div className="modalActions">
          <button className="btn primary" type="button" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  )
}
