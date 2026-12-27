import React, { useMemo, useState } from 'react'
import { useAppContext } from '../context/AppContext'
import { fmtTZS, todayISO, uid, computeAccountBalance } from '../money'
import { computeIncome } from '../utils/pipeline'
import { computeEnvelopeSummary } from '../utils/envelopes'
import { planOpeningHeldIn, describeOpeningHeldIn } from '../utils/openingHeldIn'
import { withGrowthPercentForMonth, getGrowthPercentForMonth, withBudgetForMonth, getUpkeepGoalPercentForMonth, withUpkeepGoalPercentForMonth } from '../utils/ledger'
import { GapBreakdown } from '../components/GapBreakdown'
import { TransactionDetail } from '../components/TransactionDetail'
import { getOpenLoans, loanOutstanding, shiftOpening, bucketLoanTotals } from '../utils/bucketLoans'

// Theme bases mirror the category-card colors HomeScreen assigns per section
// (Transactions tab), so a category opened from Flow gets the same header
// color as it would opening the same category from Transactions.
const THEME_BASE = { expense: 1, allocation: 2, collection: 4, growth: 4 }

// A new transaction started from a Flow row defaults to the period Flow is
// viewing, not necessarily today — browsing March's report and tapping
// "spend" should log into March. Year view has no month to anchor to, so it
// only carries the current-year/today link; a past year falls back to
// December of that year, same clamped-day rule as month view.
function defaultTxnDateForPeriod(viewGranularity, statPeriod) {
  const today = new Date()
  const clampedDay = (year, month) => Math.min(today.getDate(), new Date(year, month, 0).getDate())
  if (viewGranularity === 'year') {
    if (String(statPeriod) === String(today.getFullYear())) return todayISO()
    const day = clampedDay(Number(statPeriod), 12)
    return `${statPeriod}-12-${String(day).padStart(2, '0')}`
  }
  const [y, m] = statPeriod.split('-').map(Number)
  const day = clampedDay(y, m)
  return `${statPeriod}-${String(day).padStart(2, '0')}`
}

function formatCommas(str) {
  if (!str) return ''
  const parts = str.toString().split('.')
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return parts.join('.')
}

const UPKEEP_COLOR = '#fb923c'
const LIFESTYLE_PALETTE = ['#a87dfb', '#38bdf8', '#f472b6', '#fbbf24', '#818cf8', '#fb7185']
const GROWTH_PALETTE = ['#2bb06a', '#22c55e', '#34d399', '#10b981', '#4ade80', '#059669']

// Pie split into one solid wedge per segment (Upkeep / Lifestyle / Growth), sized by
// each segment's share of this period's total Distributed amount. Each wedge carries
// its own % label, skipped when a slice is too thin to hold text.
function SegmentedPie({ segments, size = 132, showLabels = true }) {
  const cx = size / 2
  const cy = size / 2
  const r = size / 2
  const total = segments.reduce((s, seg) => s + Math.max(0, seg.value), 0)
  let cumulative = 0
  const layout = segments
    .map(seg => ({ ...seg, value: Math.max(0, seg.value) }))
    .filter(seg => seg.value > 0)
    .map(seg => {
      const fraction = total > 0 ? seg.value / total : 0
      const startFraction = total > 0 ? cumulative / total : 0
      cumulative += seg.value
      return { ...seg, fraction, startFraction }
    })

  const pointAt = (fraction, radius) => {
    const deg = -90 + fraction * 360
    const rad = (deg * Math.PI) / 180
    return [cx + radius * Math.cos(rad), cy + radius * Math.sin(rad)]
  }

  return (
    <div style={{ position: 'relative', width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        {layout.length === 1 ? (
          <circle cx={cx} cy={cy} r={r} fill={layout[0].color} />
        ) : layout.map(seg => {
          const [x1, y1] = pointAt(seg.startFraction, r)
          const [x2, y2] = pointAt(seg.startFraction + seg.fraction, r)
          const largeArc = seg.fraction > 0.5 ? 1 : 0
          return (
            <path
              key={seg.name}
              d={`M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`}
              fill={seg.color}
              stroke="#fff"
              strokeWidth={size > 140 ? 4 : 2}
              strokeLinejoin="round"
            />
          )
        })}
      </svg>
      {showLabels && layout.filter(seg => seg.fraction >= 0.06).map(seg => {
        const [x, y] = pointAt(seg.startFraction + seg.fraction / 2, r * 0.62)
        return (
          <div
            key={seg.name}
            style={{
              position: 'absolute', left: x, top: y, transform: 'translate(-50%, -50%)',
              fontSize: 12, fontWeight: 800, color: '#fff', textShadow: '0 1px 2px rgba(0,0,0,0.3)', pointerEvents: 'none'
            }}
          >
            {Math.round(seg.fraction * 100)}%
          </div>
        )
      })}
    </div>
  )
}

// Single-wedge ring for "how much of Upkeep's target has been funded so far"
// — the split ring (SegmentedPie) reads 100/0/0 for this whole phase (money
// hasn't reached Lifestyle/Growth yet), which is accurate for the legend but
// looks like a static, un-moving solid wedge; this instead visualizes the
// number that's actually changing as income comes in.
function UpkeepProgressRing({ percent, size = 132 }) {
  const cx = size / 2
  const cy = size / 2
  const r = size / 2
  const fraction = Math.max(0, Math.min(100, percent)) / 100
  const deg = -90 + fraction * 360
  const rad = (deg * Math.PI) / 180
  const x = cx + r * Math.cos(rad)
  const y = cy + r * Math.sin(rad)
  const largeArc = fraction > 0.5 ? 1 : 0

  return (
    <div style={{ position: 'relative', width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={cx} cy={cy} r={r} fill="#e2e8f0" />
        {fraction >= 1 ? (
          <circle cx={cx} cy={cy} r={r} fill={UPKEEP_COLOR} />
        ) : fraction > 0 ? (
          <path
            d={`M ${cx} ${cy} L ${cx} ${cy - r} A ${r} ${r} 0 ${largeArc} 1 ${x} ${y} Z`}
            fill={UPKEEP_COLOR}
            stroke="#fff"
            strokeWidth={2}
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
      <div style={{
        position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center', textAlign: 'center'
      }}>
        <div style={{ fontSize: 22, fontWeight: 800, color: '#1e293b' }}>
          {Math.round(Math.max(0, Math.min(100, percent)))}%
        </div>
        <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', marginTop: 1 }}>of Upkeep raised</div>
      </div>
    </div>
  )
}

// The pie (% inside each wedge) with each segment's name and amount sitting just
// outside its own wedge (at the wedge's mid-angle). While Upkeep is still being funded the ring isn't a split
// of the three, so the labels fall back to fixed spots around it instead.
function PieWithLabels({ segments, complete, progressPercent, size = 150 }) {
  const total = segments.reduce((s, seg) => s + Math.max(0, seg.value), 0)
  const FALLBACK = { Upkeep: 0.88, Lifestyle: 0.3, Growth: 0.62 }
  let cumulative = 0
  const labels = segments.map(seg => {
    const value = Math.max(0, seg.value)
    const fraction = total > 0 ? value / total : 0
    const mid = total > 0 ? (cumulative + value / 2) / total : 0
    cumulative += value
    return { ...seg, percent: fraction * 100, at: complete ? mid : FALLBACK[seg.name] ?? 0, show: complete ? value > 0 : true }
  }).filter(l => l.show)

  const padTop = 8
  const radius = size / 2 + 14
  // Only reserve room under the pie when a label actually sits below it.
  const hasBelowLabel = labels.some(l => {
    const rad = ((-90 + l.at * 360) * Math.PI) / 180
    return Math.abs(Math.cos(rad)) < 0.35 && Math.sin(rad) > 0
  })
  const padBottom = hasBelowLabel ? 46 : 6
  return (
    <div style={{ position: 'relative', height: size + padTop + padBottom, margin: '0 auto', maxWidth: 420 }}>
      <div style={{ position: 'absolute', left: '50%', top: padTop, transform: 'translateX(-50%)' }}>
        {complete
          ? <SegmentedPie segments={segments} size={size} />
          : <UpkeepProgressRing percent={progressPercent} size={size} />}
      </div>
      {labels.map(l => {
        const rad = ((-90 + l.at * 360) * Math.PI) / 180
        const dx = radius * Math.cos(rad)
        const dy = radius * Math.sin(rad)
        const right = dx >= 0
        // Wedges whose mid-angle is near the top/bottom would have their label
        // overlap the pie, so those sit centred just above/below it instead.
        const vertical = Math.abs(Math.cos(rad)) < 0.35
        const below = dy > 0
        const style = vertical
          ? {
            left: `calc(50% + ${dx}px)`,
            top: below ? padTop + size + 4 : padTop - 4,
            transform: `translate(-50%, ${below ? '0' : '-100%'})`,
            textAlign: 'center'
          }
          : {
            left: `calc(50% + ${dx}px)`, top: padTop + size / 2 + dy,
            transform: `translate(${right ? '0' : '-100%'}, -50%)`,
            textAlign: right ? 'left' : 'right'
          }
        return (
          <div
            key={l.name}
            style={{ position: 'absolute', whiteSpace: 'nowrap', ...style }}
          >
            <div style={{ fontSize: 12, color: '#64748b', display: 'flex', alignItems: 'center', gap: 5, justifyContent: vertical ? 'center' : right ? 'flex-start' : 'flex-end' }}>
              <span style={{ width: 8, height: 8, borderRadius: 4, background: l.color, flexShrink: 0 }} />
              {l.name}
            </div>
            <div style={{ fontSize: 15, fontWeight: 800, color: '#1e293b', marginTop: 2 }}>{fmtTZS(Math.max(0, l.value))}</div>
          </div>
        )
      })}
    </div>
  )
}

const MONEY_CARD = { padding: '12px 14px', marginTop: 10, borderRadius: 14, background: '#fff', border: '1px solid #e2e8f0' }

function MoneyList({ title, rows, total, emptyText, showBar, onRowClick }) {
  const positive = rows.filter(r => r.amount > 0)
  return (
    <div style={MONEY_CARD}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', paddingBottom: 8 }}>
        <div style={{ fontSize: 14, fontWeight: 700 }}>{title}</div>
        <div style={{ fontSize: 14, fontWeight: 700 }}>{fmtTZS(total)}</div>
      </div>
      {showBar && positive.length > 0 && (
        <div style={{ display: 'flex', gap: 2, height: 8, borderRadius: 4, overflow: 'hidden', marginBottom: 8 }}>
          {positive.map(r => <span key={r.key} style={{ flex: `${r.amount} 1 0`, background: r.color }} />)}
        </div>
      )}
      {rows.map(r => (
        <div
          key={r.key || r.id}
          onClick={onRowClick ? () => onRowClick(r) : undefined}
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontSize: 13, padding: '8px 0', borderTop: '1px solid #f1f5f9', cursor: onRowClick ? 'pointer' : 'default' }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            {r.color && <span style={{ width: 8, height: 8, borderRadius: 4, background: r.color, flexShrink: 0 }} />}
            {r.name}
          </span>
          <span style={{ fontWeight: 600, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 6, color: r.amount < 0 ? '#ef4444' : '#1e293b' }}>
            {fmtTZS(r.amount)}
            {onRowClick && <span style={{ fontSize: 15, color: '#94a3b8', fontWeight: 400 }}>›</span>}
          </span>
        </div>
      ))}
      {rows.length === 0 && emptyText && <div style={{ fontSize: 12, color: '#94a3b8' }}>{emptyText}</div>}
    </div>
  )
}

const TONE = { plus: '#16a34a', minus: '#ef4444' }

// Net change in a bucket over the period (money in minus money out), in brackets.
function ChangeNote({ value, style }) {
  if (Math.round(value) === 0) return null
  return (
    <em style={{ fontStyle: 'normal', fontSize: 12, fontWeight: 400, marginLeft: 5, color: value > 0 ? TONE.plus : TONE.minus, ...style }}>
      ({value > 0 ? '+' : '−'}{fmtTZS(Math.abs(value))})
    </em>
  )
}

// `info(name)` is optional — when given, each row shows spent-vs-budget under
// the category name (used for Upkeep, where that's the number that matters
// before you tap in; Income/Collections have no budget concept, so they skip it).
function CategoryPickList({ names, onPick, onAddNew, info }) {
  return (
    <div style={{ maxHeight: 280, overflowY: 'auto' }}>
      {names.length === 0 && (
        <div style={{ fontSize: 12, color: '#94a3b8', padding: '8px 0' }}>No categories yet.</div>
      )}
      {names.map(name => {
        const i = info?.(name)
        return (
          <button
            key={name}
            type="button"
            onClick={() => onPick(name)}
            style={{
              display: 'flex', width: '100%', alignItems: 'center', justifyContent: 'space-between',
              textAlign: 'left', padding: '10px 10px',
              border: 'none', borderBottom: '1px solid #f1f5f9', background: 'none',
              cursor: 'pointer'
            }}
          >
            <span style={{ fontSize: 14, fontWeight: 600, color: '#1e293b' }}>{name}</span>
            {i && (
              <span style={{ textAlign: 'right', flexShrink: 0, marginLeft: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: i.spent > i.budget ? '#ef4444' : '#1e293b' }}>{fmtTZS(i.spent)}</div>
                <div style={{ fontSize: 10, color: '#94a3b8' }}>of {fmtTZS(i.budget)}</div>
              </span>
            )}
          </button>
        )
      })}
      {onAddNew && (
        <button
          type="button"
          onClick={onAddNew}
          style={{
            display: 'block', width: '100%', textAlign: 'left', padding: '12px 10px',
            border: 'none', background: 'none',
            fontSize: 14, fontWeight: 700, color: '#6366f1', cursor: 'pointer'
          }}
        >
          + Add category
        </button>
      )}
    </div>
  )
}

// How the period's income was shared out: a split bar, then each group with the
// amount every bucket received. Income sent straight to a bucket is listed last.
function DistributionCard({ data, periodWord, goalNote, routedNotes }) {
  const pct = (v) => (data.total > 0 ? Math.round((v / data.total) * 100) : 0)
  return (
    <div style={MONEY_CARD}>
      <div style={{ fontSize: 15, fontWeight: 700 }}>How {fmtTZS(data.total)} was shared</div>
      {data.total <= 0 ? (
        <div style={{ fontSize: 12, color: '#94a3b8', padding: '8px 0 6px' }}>No income to share this {periodWord} yet.</div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 2, height: 10, borderRadius: 4, overflow: 'hidden', margin: '10px 0 4px' }}>
            {data.groups.filter(g => g.total > 0).map(g => <span key={g.key} style={{ flex: `${g.total} 1 0`, background: g.color }} />)}
          </div>
          <div style={{ fontSize: 12, color: '#64748b' }}>{data.groups.map(g => `${g.title} ${pct(g.total)}%`).join(' · ')}</div>
          {data.groups.map((g, gi) => (
            <div key={g.key}>
              <div style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '12px 0 4px',
                borderTop: '1px solid #f1f5f9', marginTop: gi === 0 ? 10 : 6
              }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b' }}>
                  <span style={{ width: 9, height: 9, borderRadius: 5, background: g.color }} />
                  {g.title} · {pct(g.total)}%
                </span>
                <span style={{ fontSize: 14, fontWeight: 700 }}>{fmtTZS(g.total)}</span>
              </div>
              {g.rows.map((r, i) => (
                <div key={r.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, padding: '8px 0 8px 17px', borderTop: i > 0 ? '1px solid #f1f5f9' : 'none', fontSize: 14 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, color: r.amount > 0 ? undefined : '#94a3b8' }}>
                    {r.name}
                    {(r.tags || []).map(t => (
                      <span key={t} style={{ fontSize: 11, background: '#f1f5f9', color: '#64748b', padding: '1px 7px', borderRadius: 8 }}>{t}</span>
                    ))}
                  </span>
                  <span style={{ color: r.amount > 0 ? undefined : '#94a3b8' }}>{fmtTZS(r.amount)}</span>
                </div>
              ))}
              {g.key === 'upkeep' && goalNote && (
                <div style={{ fontSize: 12, color: goalNote.over ? TONE.minus : TONE.plus, padding: '2px 0 6px 17px' }}>{goalNote.text}</div>
              )}
            </div>
          ))}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 14, fontWeight: 700, padding: '10px 0 6px', borderTop: '1px solid #f1f5f9', marginTop: 8 }}>
            <span>Total shared</span><span>{fmtTZS(data.total)}</span>
          </div>
          {routedNotes.length > 0 && (
            <div style={{ borderTop: '1px solid #f1f5f9', padding: '8px 0 6px' }}>
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b', paddingBottom: 4 }}>Sent straight to a bucket</div>
              {routedNotes.map(n => (
                <div key={n.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13, padding: '3px 0', color: '#64748b' }}>
                  <span>{n.label}</span><span>{fmtTZS(n.amount)}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// What every shilling in the family buckets is for: one split bar, then Upkeep,
// Lifestyle and Growth as groups. Each row is a bucket's balance with its net
// change for the viewed period in brackets; tap a row for the full breakdown.
function WhatItsFor({ groups, total, bar, buffers, periodWord, onOpen, onAdd }) {
  const positive = bar.filter(r => r.amount > 0)
  return (
    <div style={MONEY_CARD}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <div style={{ fontSize: 14, fontWeight: 700 }}>What it's for</div>
        <div style={{ fontSize: 14, fontWeight: 700 }}>{fmtTZS(total)}</div>
      </div>
      {positive.length > 0 && (
        <div style={{ display: 'flex', gap: 2, height: 8, borderRadius: 4, overflow: 'hidden', margin: '10px 0 2px' }}>
          {positive.map(r => <span key={r.key} style={{ flex: `${r.amount} 1 0`, background: r.color }} />)}
        </div>
      )}
      {groups.map((g, gi) => (
        <div key={g.key}>
          <div style={{
            display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '12px 0 4px',
            borderTop: gi > 0 ? '1px solid #f1f5f9' : 'none', marginTop: gi > 0 ? 6 : 0
          }}>
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b' }}>
              {g.title}
              {g.add && (
                <button type="button" onClick={() => onAdd(g.add)} style={{ fontSize: 12, fontWeight: 400, letterSpacing: 0, textTransform: 'none', color: '#64748b', background: 'none', border: 'none', padding: 0, marginLeft: 8, cursor: 'pointer' }}>+ Add</button>
              )}
            </span>
            <span style={{ fontSize: 12 }}>{g.rows.length !== 1 && <ChangeNote value={g.change} style={{ marginLeft: 0 }} />}</span>
          </div>
          {g.rows.map((r, i) => (
            <div key={r.key} style={{ borderTop: i > 0 ? '1px solid #f1f5f9' : 'none' }}>
            <div onClick={() => onOpen(r.sel)} role="button" style={{
              display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, padding: '9px 0',
              fontSize: 14, cursor: 'pointer'
            }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <span style={{ width: 9, height: 9, borderRadius: 5, background: r.color, flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                {(r.tags || []).map(t => (
                  <span key={t} style={{ fontSize: 11, background: '#f1f5f9', color: '#64748b', padding: '1px 7px', borderRadius: 8 }}>{t}</span>
                ))}
              </span>
              <span style={{ fontWeight: 700, textAlign: 'right', whiteSpace: 'nowrap', color: r.amount < 0 ? TONE.minus : undefined }}>
                <ChangeNote value={r.change} style={{ marginLeft: 0, marginRight: 8 }} />{fmtTZS(r.amount)}
              </span>
            </div>
            {r.lines && (
              <div onClick={() => onOpen(r.sel)} style={{ margin: '-2px 0 8px 17px', padding: '6px 10px', borderRadius: 10, background: '#f8fafc', cursor: 'pointer' }}>
                {r.lines.map(l => (
                  <div key={l.label} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, padding: '2px 0', color: '#64748b' }}>
                    <span>{l.label}</span>
                    <span style={{ color: l.value < 0 ? TONE.minus : l.signed && l.value > 0 ? TONE.plus : undefined }}>
                      {l.signed && l.value > 0 ? '+' : l.value < 0 ? '−' : ''}{fmtTZS(Math.abs(l.value))}
                    </span>
                  </div>
                ))}
              </div>
            )}
            </div>
          ))}
          {g.rows.length === 0 && <div style={{ fontSize: 12, color: '#94a3b8', padding: '2px 0 6px' }}>None yet.</div>}
        </div>
      ))}
      {buffers.map(p => (
        <div key={p.name} style={{ fontSize: 11, color: '#94a3b8', padding: '8px 0 4px', borderTop: '1px solid #f1f5f9', marginTop: 6 }}>
          {p.name} ({p.percent}%) funds Upkeep: +{fmtTZS(p.redirectedToUpkeepThisPeriod)} this {periodWord}
        </div>
      ))}
    </div>
  )
}

// Budget report + primary spend/income entry point for the Flow book:
// for each category (Upkeep lump, Lifestyle buckets, Growth pools) shows how
// much was Distributed this period and the running Balance (Distributed minus
// real spend, carried over month to month) — and tapping a row opens the
// transaction-entry screen (shared with Transactions, see HomeScreen), landing
// back here once you're done. Editing a target/%/opening balance is a separate
// action (the ✎ button), not a transaction.
export function FlowScreen() {
  const {
    formatMonthLabel, settings, updateSettings,
    txns, categories, categoryMeta, book, persistBook, show, setSelectedCategory,
    accounts, accountTxns, groups, clients, updateTxn, delTxn, transferAccount, saveBucketOpening, setTab, setFocusAccountId, transactionBookTxns
  } = useAppContext()

  // Budget/percent aren't transactions — they're just category settings — so
  // editing them here doesn't go through the same flow as adding a transaction.
  const [editTarget, setEditTarget] = useState(null) // { metaType: 'allocation'|'growth', name, field: 'budget'|'percent' }
  const [editValue, setEditValue] = useState('')
  const [editOpeningBalance, setEditOpeningBalance] = useState('')
  const [editHeldIn, setEditHeldIn] = useState('')
  const [editHeldInDate, setEditHeldInDate] = useState(todayISO())
  // Growth % changes take effect from this exact date (YYYY-MM-DD), so a change
  // made today doesn't reshuffle income already distributed earlier this month.
  const [editEffectiveDate, setEditEffectiveDate] = useState(todayISO())

  // The Family Goal (Upkeep as a % of income) is a Family-tab-only concept
  // stored flat on settings, not per-category — its own small modal rather
  // than reusing editTarget above, since it has no bucket/openingBalance.
  const [showGoalEdit, setShowGoalEdit] = useState(false)
  const [editGoalValue, setEditGoalValue] = useState('')

  // Transfer moves Balance between Lifestyle buckets and Growth pools by shifting
  // their openingBalance — the only term in each one's balance formula that isn't
  // derived from the cascade, so this is a pure move with no effect on other months.
  // Upkeep has no openingBalance term (its balance is cascade + funded-by-growth minus
  // spend only), so it can't participate as a transfer endpoint.
  const [showTransferModal, setShowTransferModal] = useState(false)
  const [showAcctTransfer, setShowAcctTransfer] = useState(false)
  const [acctFrom, setAcctFrom] = useState('')
  const [acctTo, setAcctTo] = useState('')
  const [acctAmount, setAcctAmount] = useState('')
  const [acctDate, setAcctDate] = useState(todayISO())
  const [acctNote, setAcctNote] = useState('')
  const [transferFrom, setTransferFrom] = useState('')
  const [transferTo, setTransferTo] = useState('')
  const [transferAmount, setTransferAmount] = useState('')
  const [transferIsLoan, setTransferIsLoan] = useState(false)
  const [transferDueDate, setTransferDueDate] = useState('')
  const [repayLoan, setRepayLoan] = useState(null)
  const [repayAmount, setRepayAmount] = useState('')
  const [repayDate, setRepayDate] = useState(todayISO())

  // Upkeep has no single category to spend against (it's every Expense
  // category lumped together), and Collections has no rows on this screen at
  // all — both need a quick "which category?" picker before landing on the
  // real transaction-entry screen. Lifestyle/Growth rows skip this since they
  // already map 1:1 to a category.
  const [showUpkeepPicker, setShowUpkeepPicker] = useState(false)
  const [showIncomePicker, setShowIncomePicker] = useState(false)

  // Tapping "Income this {period}" drills into the Collections that make up
  // that total (see incomeInfo.collectionRows below) — a separate flow from
  // the "+ Add Income" picker above, which is for logging a new one.
  const [showIncomeList, setShowIncomeList] = useState(false)
  const [selectedIncomeTxn, setSelectedIncomeTxn] = useState(null)

  // Same "+ Add" pattern as Transactions' category grid — Flow has
  // its own independent category list now, so it needs its own way to
  // add one, not just Transactions'.
  const addCategory = (type) => {
    const listKey = type === 'collection' ? 'income' : type
    const label = type === 'collection' ? 'income' : type
    const name = prompt(`New ${label} category name?`)
    if (!name?.trim()) return
    const trimmed = name.trim()
    const next = [...(categories?.[listKey] || []), trimmed]
    persistBook({
      categories: { ...categories, [listKey]: next },
      categoryMeta: { ...categoryMeta, [listKey]: { ...categoryMeta?.[listKey], [trimmed]: { budget: 0, subs: [] } } }
    })
  }

  // Opens the same transaction-entry screen Transactions uses, pre-dated to
  // whatever period Flow is currently viewing (see defaultTxnDateForPeriod)
  // rather than always defaulting to today.
  const openCategorySpend = (type, name, startOnLog = false) => {
    const listKey = type === 'collection' ? 'income' : type
    const list = categories?.[listKey] || []
    const i = Math.max(0, list.indexOf(name))
    setSelectedCategory({
      type,
      name,
      theme: `theme-${(i % 6) + THEME_BASE[type]}`,
      initialDate: defaultTxnDateForPeriod(viewGranularity, statPeriod),
      ...(startOnLog && { startOnLog: true })
    })
  }

  const openEdit = (metaType, name, field, currentValue) => {
    setEditTarget({ metaType, name, field })
    setEditValue(String(currentValue || 0))
    setEditOpeningBalance(String(categoryMeta[metaType]?.[name]?.openingBalance || 0))
    setEditHeldIn(categoryMeta[metaType]?.[name]?.openingAccountId || '')
    setEditHeldInDate(todayISO())
    // Today when viewing the current period, otherwise the first day of the
    // period being viewed (editing a past month shouldn't silently use today).
    const today = todayISO()
    setEditEffectiveDate(today.startsWith(statPeriod) ? today : `${statPeriod}${statPeriod.length === 4 ? '-01' : ''}-01`)
  }

  const saveEdit = () => {
    const { metaType, name, field } = editTarget
    const nextValue = Number(String(editValue).replace(/,/g, '')) || 0
    if (metaType === 'growth' && field === 'percent' && growthOverBy > 0) {
      show(`Growth pools would total ${projectedGrowthTotal}% — reduce this or another pool below 100% first.`)
      return
    }
    const existingMeta = categoryMeta[metaType]?.[name]
    // Growth percent and Lifestyle budget are both month-scoped: an edit takes
    // effect from the viewed period forward without rewriting earlier months.
    const nextMeta = {
      ...(metaType === 'growth' && field === 'percent'
        ? withGrowthPercentForMonth(existingMeta, editEffectiveDate || todayISO(), nextValue)
        : metaType === 'allocation' && field === 'budget'
          ? withBudgetForMonth(existingMeta, editMonthKey, nextValue)
          : { ...existingMeta, [field]: nextValue }),
      openingBalance: Number(String(editOpeningBalance).replace(/,/g, '')) || 0
    }
    // Optional "held in": add the opening balance to the account that holds it.
    const plan = planOpeningHeldIn({ meta: existingMeta, openingBalance: nextMeta.openingBalance, accountId: editHeldIn })
    Object.assign(nextMeta, plan.metaPatch)
    const bookUpdate = {
      categoryMeta: {
        ...categoryMeta,
        [metaType]: {
          ...categoryMeta[metaType],
          [name]: nextMeta
        }
      }
    }
    if (plan.moves.length > 0) saveBucketOpening({ bookUpdate, moves: plan.moves, bucketName: name, date: editHeldInDate })
    else persistBook(bookUpdate)
    show('Updated.')
    setEditTarget(null)
  }

  // Own period state, independent of the global month (same pattern Insights
  // uses) — Year and Month only, since the underlying cascade is computed per
  // calendar month and a weekly view wouldn't have anything meaningful to show.
  const [viewGranularity, setViewGranularity] = useState('month')
  const [statPeriod, setStatPeriod] = useState(() => new Date().toISOString().slice(0, 7))
  const [showGranularityMenu, setShowGranularityMenu] = useState(false)

  const shiftPeriod = (delta) => {
    if (viewGranularity === 'year') {
      setStatPeriod(String(Number(statPeriod) + delta))
    } else {
      const d = new Date(statPeriod + '-01')
      d.setMonth(d.getMonth() + delta)
      setStatPeriod(d.toISOString().slice(0, 7))
    }
  }

  const periodLabel = viewGranularity === 'year' ? statPeriod : formatMonthLabel(statPeriod)

  // Growth percentages should sum to 100% for the month being edited — this
  // computes what the other pools already claim so Save can warn/block before
  // a pool pushes the total over.
  const editMonthKey = viewGranularity === 'year' ? `${statPeriod}-01` : statPeriod
  const isEditingGrowthPercent = editTarget?.metaType === 'growth' && editTarget?.field === 'percent'
  const otherGrowthPercentTotal = isEditingGrowthPercent
    ? (categories.growth || [])
      .filter(n => n !== editTarget.name)
      .reduce((s, n) => s + getGrowthPercentForMonth(categoryMeta.growth?.[n], editEffectiveDate), 0)
    : 0
  const enteredGrowthPercent = Number(String(editValue).replace(/,/g, '')) || 0
  const projectedGrowthTotal = otherGrowthPercentTotal + enteredGrowthPercent
  const growthOverBy = isEditingGrowthPercent ? projectedGrowthTotal - 100 : 0

  const periodTxns = useMemo(
    () => (txns || []).filter(t => t.date && t.date.slice(0, statPeriod.length) === statPeriod),
    [txns, statPeriod]
  )
  const incomeInfo = useMemo(() => computeIncome(periodTxns), [periodTxns])
  const envelopeSummary = useMemo(
    () => computeEnvelopeSummary({ txns, categories, categoryMeta }, statPeriod),
    [txns, categories, categoryMeta, statPeriod]
  )

  // Per-category spend this period, for the "Spend from Upkeep" picker — Upkeep
  // itself is a lump sum of every Expense category, so seeing each one's own
  // spend-vs-budget here is what tells you which is actually eating the total.
  const expenseSpentTotals = useMemo(() => {
    const map = new Map()
    for (const t of periodTxns) {
      if (t.type !== 'expense') continue
      const key = t.category || 'Other'
      const reimbursed = (t.reimbursedBy || []).reduce((s, r) => s + Number(r.amount || 0), 0)
      map.set(key, (map.get(key) || 0) + Number(t.amount || 0) - reimbursed)
    }
    return map
  }, [periodTxns])
  const expenseCategoryInfo = (name) => ({
    spent: expenseSpentTotals.get(name) || 0,
    budget: Number(categoryMeta.expense?.[name]?.budget || 0)
  })

  const transferBuckets = useMemo(() => [
    ...envelopeSummary.lifestyle.map(b => ({ type: 'allocation', name: b.name, balance: b.balance })),
    ...envelopeSummary.growth.map(p => ({ type: 'growth', name: p.name, balance: p.balance }))
  ], [envelopeSummary])

  const openTransfer = () => {
    if (transferBuckets.length < 2) return show('Need at least two Lifestyle/Growth buckets to transfer between.')
    setTransferFrom(`${transferBuckets[0].type}::${transferBuckets[0].name}`)
    setTransferTo(`${transferBuckets[1].type}::${transferBuckets[1].name}`)
    setTransferAmount('')
    setTransferIsLoan(false)
    setTransferDueDate('')
    setShowTransferModal(true)
  }

  const transferFromBucket = transferBuckets.find(b => `${b.type}::${b.name}` === transferFrom)
  const enteredTransferAmount = Number(String(transferAmount).replace(/,/g, '')) || 0
  const transferExceedsBalance = !!transferFromBucket && enteredTransferAmount > transferFromBucket.balance

  const saveTransfer = () => {
    const amt = enteredTransferAmount
    if (!amt || amt <= 0) return show('Enter a valid amount.')
    if (!transferFrom || !transferTo || transferFrom === transferTo) return show('Choose two different buckets.')
    const [fromType, fromName] = transferFrom.split('::')
    const [toType, toName] = transferTo.split('::')
    const nextCategoryMeta = shiftOpening(categoryMeta, fromType, fromName, toType, toName, amt)
    // Transfers only ever moved money by nudging both buckets' openingBalance,
    // leaving no record either bucket's history could show. This appends a
    // lightweight log entry (not a real txns row — there's no "credit into a
    // bucket" transaction type) that both buckets' Activity tabs read from,
    // so a move shows up wherever the money went.
    const transferRecord = {
      id: uid(), date: todayISO(), amount: amt, fromType, fromName, toType, toName,
      ...(transferIsLoan && { isLoan: true, repaid: 0, ...(transferDueDate && { dueDate: transferDueDate }) })
    }
    persistBook({
      categoryMeta: nextCategoryMeta,
      transfers: [...(Array.isArray(book?.transfers) ? book.transfers : []), transferRecord]
    })
    show(transferIsLoan ? `Lent ${fmtTZS(amt)}.` : `Moved ${fmtTZS(amt)}.`)
    setShowTransferModal(false)
    setTransferAmount('')
  }

  // "Where the money sits": total of every bucket Balance (what the money is for)
  // against total of the ticked accounts (where it is). Which account holds which
  // bucket is deliberately not tracked — only the two totals need to match.
  const [showAccountPicker, setShowAccountPicker] = useState(false)
  const [showGap, setShowGap] = useState(false)
  const [flowTab, setFlowTab] = useState('status') // 'status' | 'distribution'
  const [showBucketHistory, setShowBucketHistory] = useState(false)
  const closeBucket = () => { setBucketSel(null); setShowBucketHistory(false) }
  const [bucketSel, setBucketSel] = useState(null) // { kind: 'upkeep'|'allocation'|'growth'|'unallocated', name }
  const moneyPosition = useMemo(() => {
    // Both sides are valued as of the end of the viewed period (or today, when
    // that's still in the future): buckets from the entries dated up to then,
    // accounts by undoing the entries dated after it.
    const periodEnd = statPeriod.length === 4
      ? `${statPeriod}-12-31`
      : new Date(Number(statPeriod.slice(0, 4)), Number(statPeriod.slice(5, 7)), 0).toLocaleDateString('en-CA')
    const today = todayISO()
    const asOf = periodEnd < today ? periodEnd : today
    // Balances run to the end of the viewed period; the net change is for the period itself.
    const summary = computeEnvelopeSummary(
      { txns: (txns || []).filter(t => (t.date || '') <= asOf), categories, categoryMeta },
      statPeriod
    )
    // A fundsUpkeep pool has no row of its own: its reserve is inside Upkeep's Balance.
    const upkeep = summary.upkeep
    const growthRows = [...summary.growth].filter(p => !p.fundsUpkeep).sort((a, b) => b.percent - a.percent)
      .map((p, i) => ({
        key: `growth::${p.name}`, sel: { kind: 'growth', name: p.name }, name: p.name, tags: [`${p.percent}%`],
        amount: p.balance, change: p.distributedThisPeriod - p.spentThisPeriod, color: GROWTH_PALETTE[i % GROWTH_PALETTE.length]
      }))
    if (Math.round(summary.growthUnallocated.balance) !== 0 || Math.round(summary.growthUnallocated.distributedThisPeriod) !== 0) {
      growthRows.push({
        key: 'unallocated', sel: { kind: 'unallocated' }, name: 'Unallocated', tags: [`${Math.round(summary.growthUnallocated.percent)}%`],
        amount: summary.growthUnallocated.balance, change: summary.growthUnallocated.distributedThisPeriod, color: '#94a3b8'
      })
    }
    const bucketGroups = [
      {
        key: 'upkeep', title: 'Upkeep',
        rows: [{
          key: 'upkeep', sel: { kind: 'upkeep' }, name: 'Upkeep', amount: upkeep.balance, color: UPKEEP_COLOR,
          // The change lives in the breakdown below the row instead of in brackets.
          change: 0,
          // How the balance is made up: carried in, spent, and gained (budget shared
          // plus any top-up from the Up buffer).
          lines: [
            { label: 'Brought forward', value: upkeep.broughtForward },
            { label: `Spent this ${viewGranularity}`, value: -upkeep.spentThisPeriod },
            { label: `Gained this ${viewGranularity}`, value: upkeep.distributedThisPeriod + upkeep.fundedByGrowthThisPeriod, signed: true }
          ]
        }]
      },
      {
        key: 'allocation', title: 'Lifestyle', add: 'allocation',
        rows: summary.lifestyle.map((b, i) => ({
          key: `allocation::${b.name}`, sel: { kind: 'allocation', name: b.name }, name: b.name, amount: b.balance,
          change: b.distributedThisPeriod - b.spentThisPeriod, color: LIFESTYLE_PALETTE[i % LIFESTYLE_PALETTE.length]
        }))
      },
      { key: 'growth', title: 'Growth', add: 'growth', rows: growthRows }
    ].map(g => ({ ...g, change: g.rows.reduce((t, r) => t + r.change, 0) }))
    const purposes = bucketGroups.flatMap(g => g.rows)
    const buffers = summary.growth.filter(p => p.fundsUpkeep)

    const eligible = accounts
      .filter(a => !a.archived)
      .filter(a => (a.accountType || (groups || []).find(g => g.id === a.groupId)?.type) !== 'credit')
      .map(a => ({ id: a.id, name: a.name, amount: computeAccountBalance(a, accountTxns || [], groups || [], 'current', false, asOf) }))

    // Until the user has ticked their own list, start from accounts that have
    // received income, plus any previously tagged as holding a bucket.
    const suggested = [
      ...(txns || []).filter(t => t.type === 'collection' || (t.type === 'income' && !t.reimbursementOf)).map(t => t.accountId),
      ...['allocation', 'growth'].flatMap(type => Object.values(categoryMeta[type] || {}).map(m => m?.heldIn))
    ]
    const selected = new Set(settings.familyAccountIds || suggested.filter(Boolean))
    const places = eligible.filter(a => selected.has(a.id)).sort((a, b) => b.amount - a.amount)

    const purposeTotal = purposes.reduce((s, r) => s + r.amount, 0)
    const placeTotal = places.reduce((s, r) => s + r.amount, 0)
    return { asOf, summary, bucketGroups, buffers, purposes, places, eligible, selected, purposeTotal, placeTotal, difference: Math.round(placeTotal - purposeTotal) }
  }, [categories, categoryMeta, accounts, accountTxns, groups, txns, settings.familyAccountIds, statPeriod])

  const openAcctTransfer = () => {
    const list = moneyPosition.eligible
    setAcctFrom(list[0]?.id || '')
    setAcctTo(list[1]?.id || '')
    setAcctAmount('')
    setAcctNote('')
    setAcctDate(todayISO())
    setShowAcctTransfer(true)
  }
  const acctFromAccount = moneyPosition.eligible.find(a => a.id === acctFrom)
  const acctAmountNum = Number(String(acctAmount).replace(/,/g, '')) || 0
  const saveAcctTransfer = async () => {
    if (!acctFrom || !acctTo || acctFrom === acctTo) { show('Choose two different accounts.'); return }
    if (acctAmountNum <= 0) { show('Enter an amount.'); return }
    await transferAccount({ fromId: acctFrom, toId: acctTo, amount: acctAmountNum, note: acctNote.trim() || 'Transfer', date: acctDate })
    setShowAcctTransfer(false)
  }

  const toggleFamilyAccount = (id) => {
    const next = new Set(moneyPosition.selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    updateSettings({ ...settings, familyAccountIds: [...next] })
  }

  const openLoans = useMemo(() => getOpenLoans(book?.transfers), [book])
  const enteredRepayAmount = Number(String(repayAmount).replace(/,/g, '')) || 0

  // A repayment is a plain reverse move (borrower -> lender) logged as its own
  // transfer row, plus a bump to the loan's `repaid` so outstanding shrinks.
  const saveRepay = () => {
    const loan = repayLoan
    if (!loan) return
    const amt = enteredRepayAmount
    const outstanding = loanOutstanding(loan)
    if (!amt || amt <= 0) return show('Enter a valid amount.')
    if (amt > outstanding) return show(`Only ${fmtTZS(outstanding)} is outstanding.`)
    const nextCategoryMeta = shiftOpening(categoryMeta, loan.toType, loan.toName, loan.fromType, loan.fromName, amt)
    const repayment = {
      id: uid(), date: repayDate || todayISO(), amount: amt,
      fromType: loan.toType, fromName: loan.toName, toType: loan.fromType, toName: loan.fromName,
      repaysLoanId: loan.id
    }
    persistBook({
      categoryMeta: nextCategoryMeta,
      transfers: [
        ...(Array.isArray(book?.transfers) ? book.transfers : []).map(tr => tr.id === loan.id ? { ...tr, repaid: Number(tr.repaid || 0) + amt } : tr),
        repayment
      ]
    })
    show(`Repaid ${fmtTZS(amt)}.`)
    setRepayLoan(null)
    setRepayAmount('')
  }

  const lifestyleDistributed = envelopeSummary.lifestyle.reduce((s, b) => s + b.distributedThisPeriod, 0)
  const growthDistributed = envelopeSummary.growth.reduce((s, p) => s + p.distributedThisPeriod, 0)
    + envelopeSummary.growthUnallocated.distributedThisPeriod
  const fundsUpkeepPoolName = envelopeSummary.growth.find(p => p.fundsUpkeep)?.name

  // History for the tapped bucket: what was distributed to it and spent from it
  // each month, the spending itself, and any income sent straight to it.
  const bucketHistory = (() => {
    if (!showBucketHistory || !bucketSel) return null
    const { kind, name } = bucketSel
    const upToNow = (txns || []).filter(t => (t.date || '') <= moneyPosition.asOf)
    const fundingPools = new Set(moneyPosition.summary.growth.filter(p => p.fundsUpkeep).map(p => p.name))
    const isSpend = (t) => kind === 'upkeep'
      ? (t.type === 'expense' || (t.type === 'growth' && fundingPools.has(t.category)))
      : (kind === 'allocation' || kind === 'growth') && t.type === kind && t.category === name
    const isIncome = (t) => t.type === 'collection' || (t.type === 'income' && !t.reimbursementOf)
    const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '')
    const spends = upToNow.filter(isSpend).sort(byDateDesc)
    const routed = upToNow.filter(t => isIncome(t) && t.routeTo && (kind === 'upkeep' ? t.routeTo.type === 'upkeep' : t.routeTo.type === kind && t.routeTo.name === name)).sort(byDateDesc)
    const monthKeys = [...new Set(upToNow.filter(t => isIncome(t) || isSpend(t)).map(t => (t.date || '').slice(0, 7)).filter(Boolean))].sort().reverse()
    const months = monthKeys.map(m => {
      const sm = computeEnvelopeSummary({ txns: upToNow, categories, categoryMeta }, m)
      let dist = 0, spent = 0
      if (kind === 'upkeep') { dist = sm.upkeep.distributedThisPeriod + sm.upkeep.fundedByGrowthThisPeriod; spent = sm.upkeep.spentThisPeriod }
      else if (kind === 'allocation') { const b = sm.lifestyle.find(x => x.name === name); dist = b?.distributedThisPeriod || 0; spent = b?.spentThisPeriod || 0 }
      else if (kind === 'growth') { const p = sm.growth.find(x => x.name === name); dist = (p?.fundsUpkeep ? p?.redirectedToUpkeepThisPeriod : p?.distributedThisPeriod) || 0; spent = p?.spentThisPeriod || 0 }
      else dist = sm.growthUnallocated.distributedThisPeriod
      return { month: m, dist, spent }
    }).filter(r => Math.round(r.dist) !== 0 || Math.round(r.spent) !== 0)
    // Money moved between buckets (and loans/repayments), from the book's transfer log.
    // Upkeep can't be a transfer endpoint, so it never has any.
    const moves = kind === 'upkeep' ? [] : (Array.isArray(book?.transfers) ? book.transfers : [])
      .filter(tr => (tr.date || '') <= moneyPosition.asOf)
      .flatMap(tr => {
        const mine = (type, nm) => type === kind && nm === name
        if (mine(tr.toType, tr.toName)) return [{ id: tr.id, date: tr.date, amount: tr.amount, dir: 'in', other: tr.fromName, loan: !!tr.isLoan, repay: !!tr.repaysLoanId }]
        if (mine(tr.fromType, tr.fromName)) return [{ id: tr.id, date: tr.date, amount: tr.amount, dir: 'out', other: tr.toName, loan: !!tr.isLoan, repay: !!tr.repaysLoanId }]
        return []
      })
      .sort(byDateDesc)
    return { months, spends, routed, moves }
  })()

  // How the viewed period's income was shared out, from the same figures as the Status tab.
  const distribution = (() => {
    const sm = moneyPosition.summary
    const buffer = sm.growth.find(p => p.fundsUpkeep)
    const upkeepRows = [
      { key: 'own', name: 'Upkeep budget', amount: sm.upkeep.distributedThisPeriod },
      ...(sm.upkeep.fundedByGrowthThisPeriod > 0 ? [{ key: 'buffer', name: `From ${buffer?.name || 'Growth'}`, tags: buffer ? [`${buffer.percent}% of Growth`] : [], amount: sm.upkeep.fundedByGrowthThisPeriod }] : [])
    ]
    const lifestyleRows = sm.lifestyle.map(b => ({ key: b.name, name: b.name, amount: b.distributedThisPeriod }))
    const growthRows = [...sm.growth].filter(p => !p.fundsUpkeep).sort((a, b) => b.percent - a.percent)
      .map(p => ({ key: p.name, name: p.name, tags: [`${p.percent}%`], amount: p.distributedThisPeriod }))
    if (sm.growthUnallocated.distributedThisPeriod > 0) growthRows.push({ key: 'unallocated', name: 'Unallocated', amount: sm.growthUnallocated.distributedThisPeriod })
    const sum = (rows) => rows.reduce((t, r) => t + r.amount, 0)
    const groups = [
      { key: 'upkeep', title: 'Upkeep', color: UPKEEP_COLOR, rows: upkeepRows },
      { key: 'lifestyle', title: 'Lifestyle', color: LIFESTYLE_PALETTE[0], rows: lifestyleRows },
      { key: 'growth', title: 'Growth', color: GROWTH_PALETTE[0], rows: growthRows }
    ].map(g => ({ ...g, total: sum(g.rows) }))
    return { groups, total: groups.reduce((t, g) => t + g.total, 0) }
  })()
  const routedNotes = incomeInfo.collectionRows
    .filter(t => t.routeTo && t.net > 0)
    .map(t => ({ id: t.id, label: `${t.category || 'Income'} → ${t.routeTo.type === 'upkeep' ? 'Upkeep' : t.routeTo.name}`, amount: t.net }))

  // Everything the tap-for-details sheet shows, looked up live so it stays
  // current after a spend or edit.
  const bucketDetail = (() => {
    if (!bucketSel) return null
    const { kind, name } = bucketSel
    if (kind === 'upkeep') {
      const u = moneyPosition.summary.upkeep
      return {
        title: 'Upkeep', color: UPKEEP_COLOR, balance: u.balance, bf: u.broughtForward, spent: u.spentThisPeriod,
        dist: u.distributedThisPeriod, funded: u.fundedByGrowthThisPeriod, fundedLabel: `From ${fundsUpkeepPoolName || 'Growth'}`,
        onSpend: () => setShowUpkeepPicker(true)
      }
    }
    if (kind === 'allocation') {
      const b = moneyPosition.summary.lifestyle.find(x => x.name === name)
      if (!b) return null
      return {
        title: b.name, color: moneyPosition.purposes.find(r => r.key === `allocation::${b.name}`)?.color || LIFESTYLE_PALETTE[0],
        balance: b.balance, bf: b.broughtForward, spent: b.spentThisPeriod, dist: b.distributedThisPeriod, target: b.budget,
        loans: bucketLoanTotals(book?.transfers, 'allocation', b.name, accountTxns),
        onSpend: () => openCategorySpend('allocation', b.name),
        onLog: () => openCategorySpend('allocation', b.name, true),
        onEdit: () => openEdit('allocation', b.name, 'budget', b.budget), editLabel: 'Edit target'
      }
    }
    if (kind === 'growth') {
      const p = moneyPosition.summary.growth.find(x => x.name === name)
      if (!p) return null
      return {
        title: p.name, tag: `${p.percent}% of surplus`, color: moneyPosition.purposes.find(r => r.key === `growth::${p.name}`)?.color || '#94a3b8',
        balance: p.fundsUpkeep ? null : p.balance, bf: p.broughtForward, spent: p.spentThisPeriod,
        dist: p.fundsUpkeep ? p.redirectedToUpkeepThisPeriod : p.distributedThisPeriod, distLabel: p.fundsUpkeep ? 'Sent to Upkeep' : null,
        loans: bucketLoanTotals(book?.transfers, 'growth', p.name, accountTxns),
        onSpend: () => openCategorySpend('growth', p.name),
        onLog: () => openCategorySpend('growth', p.name, true),
        onEdit: () => openEdit('growth', p.name, 'percent', p.percent), editLabel: 'Edit % and balance'
      }
    }
    const g = moneyPosition.summary.growthUnallocated
    return { title: `Unallocated (${Math.round(g.percent)}%)`, color: '#94a3b8', balance: g.balance, bf: g.broughtForward, spent: 0, dist: g.distributedThisPeriod }
  })()
  // Upkeep's own displayed "Distribution" line stays budget-only (see the Upkeep bucket row
  // below), but the pie/headline total still needs to account for every
  // shilling actually distributed this period, including what a fundsUpkeep
  // pool redirected in.
  const upkeepDistributedTotal = envelopeSummary.upkeep.distributedThisPeriod + envelopeSummary.upkeep.fundedByGrowthThisPeriod

  const ringSegments = [
    { name: 'Upkeep', value: upkeepDistributedTotal, color: UPKEEP_COLOR },
    { name: 'Lifestyle', value: lifestyleDistributed, color: LIFESTYLE_PALETTE[0] },
    { name: 'Growth', value: growthDistributed, color: GROWTH_PALETTE[0] }
  ]
  const ringTotal = ringSegments.reduce((s, seg) => s + Math.max(0, seg.value), 0)
  const percentOf = (v) => ringTotal > 0 ? (Math.max(0, v) / ringTotal) * 100 : 0

  // While this period's Upkeep budget isn't fully funded yet, the 3-way split
  // ring is misleading (it's always 100/0/0 until Upkeep's target is met) —
  // show single-wedge funding progress instead. No target at all (no Expense
  // budgets configured) counts as trivially covered, same as target === 0.
  const upkeepTargetThisPeriod = envelopeSummary.upkeep.targetThisPeriod
  const upkeepFundingComplete = upkeepTargetThisPeriod <= 0 || upkeepDistributedTotal >= upkeepTargetThisPeriod
  const upkeepFundingPercent = upkeepTargetThisPeriod > 0 ? (upkeepDistributedTotal / upkeepTargetThisPeriod) * 100 : 100

  // Family Goal: Upkeep's Distribution (not raw spend) as a share of this
  // period's income, checked against a month-scoped target — see
  // getUpkeepGoalPercentForMonth in ledger.js for why it's resolved per month
  // rather than a single flat setting.
  const upkeepGoalPercent = getUpkeepGoalPercentForMonth(settings.familyUpkeepGoal, editMonthKey)
  const upkeepActualPercent = incomeInfo.income > 0 ? (upkeepDistributedTotal / incomeInfo.income) * 100 : 0
  const upkeepGoalOver = upkeepActualPercent > upkeepGoalPercent
  // Goal is a ceiling (≤), so landing at or under it counts as met once there's income.
  const upkeepGoalMet = incomeInfo.income > 0 && !upkeepGoalOver
  const goalNote = incomeInfo.income > 0 ? (
    upkeepGoalOver
      ? { over: true, text: `Over your ${upkeepGoalPercent}% goal by ${Math.round((upkeepActualPercent - upkeepGoalPercent) * 10) / 10}%` }
      : { over: false, text: `Within your ${upkeepGoalPercent}% goal` }
  ) : null

  const openGoalEdit = () => {
    setEditGoalValue(String(upkeepGoalPercent))
    setShowGoalEdit(true)
  }

  const saveGoalEdit = () => {
    const nextValue = Number(String(editGoalValue).replace(/,/g, '')) || 0
    updateSettings({
      ...settings,
      familyUpkeepGoal: withUpkeepGoalPercentForMonth(settings.familyUpkeepGoal, editMonthKey, nextValue)
    })
    show('Updated.')
    setShowGoalEdit(false)
  }

  return (
    <div className="ledgerScreen">
      <div className="ledgerHeader">
        <div className="ledgerGhost" style={{ cursor: 'default' }}>Family</div>
        <div className="ledgerPeriod" style={{ position: 'relative' }}>
          <button className="ledgerNavBtn" onClick={() => shiftPeriod(-1)}>‹</button>
          <div className="ledgerPeriodLabel" style={{ cursor: 'pointer' }} onClick={() => setShowGranularityMenu(v => !v)}>{periodLabel}</div>
          <button className="ledgerNavBtn" onClick={() => shiftPeriod(1)}>›</button>

          {showGranularityMenu && (
            <>
              <div style={{ position: 'fixed', inset: 0, zIndex: 100 }} onClick={() => setShowGranularityMenu(false)} />
              <div style={{
                position: 'absolute', top: 35, left: '50%', transform: 'translateX(-50%)',
                background: '#fff', borderRadius: 12, boxShadow: '0 10px 25px rgba(0,0,0,0.1)',
                padding: 8, zIndex: 101, minWidth: 120, border: '1px solid #f1f5f9'
              }}>
                {['Year', 'Month'].map(g => (
                  <button
                    key={g}
                    type="button"
                    onClick={() => {
                      const low = g.toLowerCase()
                      setViewGranularity(low)
                      setShowGranularityMenu(false)
                      const now = new Date()
                      setStatPeriod(low === 'year' ? String(now.getFullYear()) : now.toISOString().slice(0, 7))
                    }}
                    style={{
                      display: 'block', width: '100%', padding: '10px 12px', border: 'none',
                      background: viewGranularity === g.toLowerCase() ? '#eff6ff' : 'transparent',
                      borderRadius: 8, textAlign: 'left', fontWeight: 600, fontSize: 13,
                      color: viewGranularity === g.toLowerCase() ? '#3b82f6' : '#64748b'
                    }}
                  >
                    {g}ly
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
        <div style={{ width: 40 }} />
      </div>

      <div style={{ textAlign: 'center', padding: '8px 16px 0' }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#1e293b' }}>Income</div>
        <div
          onClick={() => setShowIncomeList(true)}
          role="button"
          aria-label="View income transactions"
          style={{ fontSize: 38, fontWeight: 800, color: '#1e293b', lineHeight: 1.15, marginTop: 2, cursor: 'pointer' }}
        >
          {fmtTZS(incomeInfo.income)} <span style={{ fontSize: 20, color: '#94a3b8' }}>›</span>
        </div>
        <span
          onClick={openGoalEdit}
          role="button"
          aria-label="Edit Family Goal"
          style={{ display: 'inline-block', marginTop: 4, fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 8, cursor: 'pointer', background: upkeepGoalOver ? '#fee2e2' : upkeepGoalMet ? '#dcfce7' : '#f1f5f9', color: upkeepGoalOver ? '#ef4444' : upkeepGoalMet ? '#16a34a' : '#64748b' }}
        >
          Goal: Upkeep ≤{upkeepGoalPercent}% ✎
        </span>
      </div>

      {incomeInfo.isLegacyFallback && (
        <div style={{ padding: '4px 16px 0', fontSize: 11, color: '#8b90b2' }}>
          No Collections recorded yet this {viewGranularity} — Income includes legacy entries shown as already-clean.
        </div>
      )}

      <PieWithLabels segments={ringSegments} complete={upkeepFundingComplete} progressPercent={upkeepFundingPercent} />

      <div style={{ display: 'flex', justifyContent: 'center', padding: '0 16px' }}>
        <button className="miniBtn" type="button" onClick={() => setShowIncomePicker(true)}>+ Add Income</button>
      </div>

      <div style={{ display: 'flex', background: '#f1f5f9', borderRadius: 12, padding: 3, margin: '14px 16px 0' }}>
        {[['distribution', 'Distribution'], ['status', 'Status']].map(([key, label]) => (
          <button key={key} type="button" onClick={() => setFlowTab(key)} style={{
            flex: 1, padding: '8px 0', fontSize: 13, fontWeight: flowTab === key ? 700 : 500, borderRadius: 10, cursor: 'pointer',
            border: flowTab === key ? '1px solid #e2e8f0' : '1px solid transparent',
            background: flowTab === key ? '#fff' : 'transparent', color: flowTab === key ? '#1e293b' : '#64748b'
          }}>{label}</button>
        ))}
      </div>

      {flowTab === 'distribution' && (
        <>
          <div style={{ padding: '0 16px 40px' }}>
            <DistributionCard data={distribution} periodWord={viewGranularity} goalNote={goalNote} routedNotes={routedNotes} />
          </div>
        </>
      )}

      {flowTab === 'status' && (
      <div style={{ padding: '0px 16px 40px' }}>
        <div style={{ marginTop: -6 }}>
          <WhatItsFor groups={moneyPosition.bucketGroups} total={moneyPosition.purposeTotal} bar={moneyPosition.purposes} buffers={moneyPosition.buffers} periodWord={viewGranularity} onOpen={setBucketSel} onAdd={addCategory} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'center', padding: '14px 0 0' }}>
          <button className="miniBtn" type="button" onClick={openTransfer}>⇄ Transfer Between Buckets</button>
        </div>

        <div style={{ padding: '24px 0 0' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Your money</div>
            <button className="miniBtn" type="button" onClick={() => setShowAccountPicker(true)}>⚙ Accounts</button>
          </div>

          {moneyPosition.places.length === 0 ? (
            <div style={{ ...MONEY_CARD, textAlign: 'center', padding: '22px 16px' }}>
              <div style={{ fontSize: 14, fontWeight: 700 }}>See where your money is</div>
              <div style={{ fontSize: 12, color: '#64748b', margin: '4px 0 12px' }}>Choose the accounts that hold family money.</div>
              <button className="miniBtn" type="button" onClick={() => setShowAccountPicker(true)}>Choose accounts</button>
            </div>
          ) : (
            <div style={{ ...MONEY_CARD, textAlign: 'center', padding: 16 }}>
              <div style={{ fontSize: 12, color: '#64748b' }}>Family money in accounts {moneyPosition.asOf === todayISO() ? 'today' : `at ${moneyPosition.asOf}`}</div>
              <div style={{ fontSize: 30, fontWeight: 800, color: '#1e293b', lineHeight: 1.2, margin: '2px 0 6px' }}>{fmtTZS(moneyPosition.placeTotal)}</div>
              <span style={{
                display: 'inline-block', fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 8,
                background: moneyPosition.difference === 0 ? '#dcfce7' : '#fef3c7', color: moneyPosition.difference === 0 ? '#16a34a' : '#92400e'
              }}>
                {moneyPosition.difference === 0
                  ? '✓ Buckets and accounts match'
                  : `Accounts ${moneyPosition.difference < 0 ? 'short' : 'over'} by ${fmtTZS(Math.abs(moneyPosition.difference))}`}
              </span>
              {moneyPosition.difference !== 0 && (
                <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>Check the accounts you chose, entries with no account, and opening balances.</div>
              )}
              <div style={{ marginTop: 10 }}>
                <button className="miniBtn" type="button" onClick={() => setShowGap(true)}>See the gap month by month</button>
              </div>
            </div>
          )}

          {moneyPosition.places.length > 0 && <MoneyList title="Where it is" rows={moneyPosition.places} total={moneyPosition.placeTotal} onRowClick={r => { setFocusAccountId(r.id); setTab('accounts') }} />}
          {moneyPosition.eligible.length >= 2 && (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '14px 0 0' }}>
              <button className="miniBtn" type="button" onClick={openAcctTransfer}>⇄ Transfer Between Accounts</button>
            </div>
          )}
        </div>
        {openLoans.length > 0 && (
          <div style={{ padding: '24px 0 0' }}>
            <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.6, color: '#64748b', marginBottom: 8 }}>LOANS BETWEEN BUCKETS</div>
            {openLoans.map(loan => (
              <div key={loan.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', marginBottom: 6, borderRadius: 14, background: '#eef2ff', border: '0.5px dashed #c7d2fe' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700 }}>{loan.toName} owes {loan.fromName}</div>
                  <div style={{ fontSize: 11, color: '#64748b' }}>
                    {fmtTZS(loanOutstanding(loan))} outstanding{Number(loan.repaid) > 0 ? ` of ${fmtTZS(loan.amount)}` : ''}
                    {loan.dueDate ? ` · due ${loan.dueDate}` : ''}
                  </div>
                </div>
                <button className="miniBtn" type="button" onClick={() => { setRepayLoan(loan); setRepayAmount(String(loanOutstanding(loan))); setRepayDate(todayISO()) }}>Repay</button>
              </div>
            ))}
          </div>
        )}

      </div>
      )}

      {editTarget && (
        <div className="modalBackdrop" onClick={() => setEditTarget(null)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">{editTarget.name}</div>
            <div className="field">
              <label>{editTarget.field === 'percent' ? 'Target % of Surplus' : 'Monthly Target (TZS)'}</label>
              <input inputMode="decimal" value={editValue} onChange={e => setEditValue(e.target.value)} placeholder={editTarget.field === 'percent' ? 'e.g. 30' : 'e.g. 100000'} autoFocus />
              {editTarget.field === 'percent' && (
                <>
                  <label style={{ marginTop: 10, display: 'block' }}>Effective from</label>
                  <input type="date" value={editEffectiveDate} onChange={e => setEditEffectiveDate(e.target.value)} />
                  <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                    Income received on or after this date uses the new %. Anything before it keeps its existing %.
                  </div>
                </>
              )}
              {editTarget.field === 'budget' && (
                <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                  Applies from {periodLabel} onward — earlier months keep their existing target.
                </div>
              )}
              {isEditingGrowthPercent && (
                <div style={{ fontSize: 11, marginTop: 6, fontWeight: 700, color: growthOverBy > 0 ? '#ef4444' : '#94a3b8' }}>
                  {growthOverBy > 0
                    ? `Growth pools would total ${projectedGrowthTotal}% — ${growthOverBy}% over 100%.`
                    : projectedGrowthTotal < 100
                      ? `Growth pools would total ${projectedGrowthTotal}% — ${100 - projectedGrowthTotal}% left unallocated.`
                      : 'Growth pools total 100%.'}
                </div>
              )}
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Opening Balance (TZS)</label>
              <input inputMode="decimal" value={editOpeningBalance} onChange={e => setEditOpeningBalance(e.target.value)} placeholder="e.g. 0" />
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                One-time top-up added straight into Balance, for money this bucket already held before you started tracking it here.
              </div>
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Held in (optional)</label>
              <select value={editHeldIn} onChange={e => setEditHeldIn(e.target.value)}>
                <option value="">Not tracked</option>
                {moneyPosition.eligible.map(a => <option key={`hi-${a.id}`} value={a.id}>{a.name}</option>)}
              </select>
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                {describeOpeningHeldIn({ meta: categoryMeta[editTarget.metaType]?.[editTarget.name], openingBalance: Number(String(editOpeningBalance).replace(/,/g, '')) || 0, accountId: editHeldIn, accounts, fmt: fmtTZS })}
              </div>
            </div>
            {editHeldIn && (
              <div className="field" style={{ marginTop: 12 }}>
                <label>Date added to the account</label>
                <input type="date" value={editHeldInDate} onChange={e => setEditHeldInDate(e.target.value)} />
              </div>
            )}
            <div className="modalActions">
              <button className="btn" onClick={() => setEditTarget(null)}>Cancel</button>
              <button className="btn primary" onClick={saveEdit} disabled={growthOverBy > 0}>Save</button>
            </div>
          </div>
        </div>
      )}

      {showGoalEdit && (
        <div className="modalBackdrop" onClick={() => setShowGoalEdit(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">Family Goal</div>
            <div className="field">
              <label>Upkeep should not exceed (% of income)</label>
              <input inputMode="decimal" value={editGoalValue} onChange={e => setEditGoalValue(e.target.value)} placeholder="e.g. 50" autoFocus />
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                Applies from {periodLabel} onward — earlier months keep their existing goal.
              </div>
            </div>
            <div className="modalActions">
              <button className="btn" onClick={() => setShowGoalEdit(false)}>Cancel</button>
              <button className="btn primary" onClick={saveGoalEdit}>Save</button>
            </div>
          </div>
        </div>
      )}

      {bucketDetail && (
        <div className="modalBackdrop" onClick={() => closeBucket()}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span
                onClick={bucketDetail.onLog ? () => { const go = bucketDetail.onLog; closeBucket(); go() } : undefined}
                style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700, cursor: bucketDetail.onLog ? 'pointer' : 'default' }}
              >
                <span style={{ width: 8, height: 8, borderRadius: 4, background: bucketDetail.color }} />
                {bucketDetail.title}
                {bucketDetail.tag && <span style={{ fontSize: 11, fontWeight: 400, background: '#f1f5f9', color: '#64748b', padding: '1px 7px', borderRadius: 8 }}>{bucketDetail.tag}</span>}
                {bucketDetail.onLog && <span style={{ fontSize: 16, color: '#94a3b8', fontWeight: 400 }}>›</span>}
              </span>
              <button type="button" onClick={() => closeBucket()} style={{ background: 'none', border: 'none', fontSize: 16, cursor: 'pointer' }}>✕</button>
            </div>
            <div
              onClick={bucketDetail.onLog ? () => { const go = bucketDetail.onLog; closeBucket(); go() } : undefined}
              style={{ textAlign: 'center', margin: '14px 0 6px', cursor: bucketDetail.onLog ? 'pointer' : 'default' }}
            >
              <div style={{ fontSize: 12, color: '#64748b' }}>Balance</div>
              <div style={{ fontSize: 28, fontWeight: 800, color: bucketDetail.balance == null ? '#94a3b8' : bucketDetail.balance < 0 ? '#ef4444' : '#1e293b' }}>
                {bucketDetail.balance == null ? '—' : fmtTZS(bucketDetail.balance)}
              </div>
            </div>
            {[
              ['Brought forward', fmtTZS(bucketDetail.bf)],
              ['Spent this ' + viewGranularity, bucketDetail.spent > 0 ? `-${fmtTZS(bucketDetail.spent)}` : fmtTZS(0), bucketDetail.spent > 0 ? TONE.minus : undefined],
              ['Before distribution', fmtTZS(bucketDetail.bf - bucketDetail.spent), bucketDetail.bf - bucketDetail.spent < 0 ? TONE.minus : undefined],
              [bucketDetail.distLabel || 'Distributed this ' + viewGranularity, `+${fmtTZS(bucketDetail.dist)}`, TONE.plus],
              ...(bucketDetail.funded > 0 ? [[bucketDetail.fundedLabel, `+${fmtTZS(bucketDetail.funded)}`, TONE.plus]] : []),
              ...(bucketDetail.target != null ? [['Monthly target', fmtTZS(bucketDetail.target)]] : []),
              ...(bucketDetail.loans?.lent > 0 ? [['Lent out', fmtTZS(bucketDetail.loans.lent), '#047857']] : []),
              ...(bucketDetail.loans?.borrowed > 0 ? [['Owes', fmtTZS(bucketDetail.loans.borrowed), '#b91c1c']] : [])
            ].map(([label, value, color]) => (
              <div key={label} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '8px 0', borderTop: '1px solid #f1f5f9' }}>
                <span style={{ color: '#64748b' }}>{label}</span>
                <span style={{ fontWeight: 600, color }}>{value}</span>
              </div>
            ))}
            {(
              <div className="modalActions">
                <button className="btn" onClick={() => {
                  // Lifestyle and Growth buckets have a category page whose Activity tab is the log
                  // (spending, income sent here, bucket transfers). Upkeep and Unallocated don't, so they keep the History sheet.
                  if (bucketDetail.onLog) { const go = bucketDetail.onLog; closeBucket(); go() }
                  else setShowBucketHistory(true)
                }}>History</button>
                {bucketDetail.onSpend && <button className="btn" onClick={() => { const go = bucketDetail.onSpend; closeBucket(); go() }}>Add spend</button>}
                {bucketDetail.onEdit && <button className="btn" onClick={() => { const go = bucketDetail.onEdit; closeBucket(); go() }}>{bucketDetail.editLabel}</button>}
              </div>
            )}
          </div>
        </div>
      )}

      {bucketHistory && bucketDetail && (
        <div className="modalBackdrop" onClick={() => setShowBucketHistory(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()} style={{ maxHeight: '85vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700 }}>
                <span style={{ width: 8, height: 8, borderRadius: 4, background: bucketDetail.color }} />
                {bucketDetail.title} · History
              </span>
              <button type="button" onClick={() => setShowBucketHistory(false)} style={{ background: 'none', border: 'none', fontSize: 14, cursor: 'pointer' }}>← Back</button>
            </div>

            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b', margin: '14px 0 4px' }}>By month</div>
            {bucketHistory.months.length === 0 && <div style={{ fontSize: 12, color: '#94a3b8' }}>Nothing yet.</div>}
            {bucketHistory.months.map(r => (
              <div key={r.month} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 13, padding: '8px 0', borderTop: '1px solid #f1f5f9' }}>
                <span>{formatMonthLabel(r.month)}</span>
                <span style={{ textAlign: 'right' }}>
                  {r.dist > 0 && <span style={{ color: TONE.plus }}>+{fmtTZS(r.dist)}</span>}
                  {r.spent > 0 && <span style={{ color: TONE.minus, marginLeft: 10 }}>−{fmtTZS(r.spent)}</span>}
                  <ChangeNote value={r.dist - r.spent} />
                </span>
              </div>
            ))}

            {bucketHistory.routed.length > 0 && (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b', margin: '16px 0 4px' }}>Income sent here</div>
                {bucketHistory.routed.map(t => (
                  <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13, padding: '8px 0', borderTop: '1px solid #f1f5f9' }}>
                    <span style={{ minWidth: 0 }}>{t.category || 'Income'}<div style={{ fontSize: 11, color: '#94a3b8' }}>{t.date}{t.note ? ` · ${t.note}` : ''}</div></span>
                    <span style={{ fontWeight: 600, color: TONE.plus, flexShrink: 0 }}>+{fmtTZS(t.amount)}</span>
                  </div>
                ))}
              </>
            )}

            {bucketHistory.moves.length > 0 && (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b', margin: '16px 0 4px' }}>Moved between buckets</div>
                {bucketHistory.moves.map(m => (
                  <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13, padding: '8px 0', borderTop: '1px solid #f1f5f9' }}>
                    <span style={{ minWidth: 0 }}>
                      {m.repay ? (m.dir === 'in' ? `Repaid by ${m.other}` : `Repaid to ${m.other}`) : m.loan ? (m.dir === 'in' ? `Borrowed from ${m.other}` : `Lent to ${m.other}`) : (m.dir === 'in' ? `From ${m.other}` : `To ${m.other}`)}
                      <div style={{ fontSize: 11, color: '#94a3b8' }}>{m.date}</div>
                    </span>
                    <span style={{ fontWeight: 600, color: m.dir === 'in' ? TONE.plus : TONE.minus, flexShrink: 0 }}>{m.dir === 'in' ? '+' : '−'}{fmtTZS(m.amount)}</span>
                  </div>
                ))}
              </>
            )}

            {bucketSel?.kind !== 'unallocated' && (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: '#64748b', margin: '16px 0 4px' }}>Spending</div>
                {bucketHistory.spends.length === 0 && <div style={{ fontSize: 12, color: '#94a3b8' }}>No spending yet.</div>}
                {bucketHistory.spends.map(t => (
                  <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13, padding: '8px 0', borderTop: '1px solid #f1f5f9' }}>
                    <span style={{ minWidth: 0 }}>
                      {bucketSel?.kind === 'upkeep' ? (t.category || 'Expense') : (t.note || t.category)}
                      <div style={{ fontSize: 11, color: '#94a3b8' }}>
                        {t.date} · {accounts.find(a => a.id === t.accountId)?.name || 'No account'}{bucketSel?.kind === 'upkeep' && t.note ? ` · ${t.note}` : ''}
                      </div>
                    </span>
                    <span style={{ fontWeight: 600, color: TONE.minus, flexShrink: 0 }}>−{fmtTZS(t.amount)}</span>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      {showGap && (
        <GapBreakdown
          viewedMonth={moneyPosition.asOf.slice(0, 7)}
          formatMonthLabel={formatMonthLabel}
          data={{
            txns, otherTxns: transactionBookTxns, categories, categoryMeta, accounts, accountTxns, groups,
            familyAccountIds: new Set(moneyPosition.places.map(p => p.id)), today: todayISO()
          }}
          onOpenAccount={id => { setShowGap(false); setFocusAccountId(id); setTab('accounts') }}
          onClose={() => setShowGap(false)}
        />
      )}

      {showAccountPicker && (
        <div className="modalBackdrop" onClick={() => setShowAccountPicker(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()} style={{ maxHeight: '85vh', overflowY: 'auto' }}>
            <div className="modalTitle">Accounts holding family money</div>
            {moneyPosition.eligible.map(a => (
              <label key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', cursor: 'pointer' }}>
                <input type="checkbox" checked={moneyPosition.selected.has(a.id)} onChange={() => toggleFamilyAccount(a.id)} />
                <span style={{ flex: 1, fontSize: 13, fontWeight: 600 }}>{a.name}</span>
                <span style={{ fontSize: 12, color: '#64748b' }}>{fmtTZS(a.amount)}</span>
              </label>
            ))}
            <div className="modalActions">
              <button className="btn primary" onClick={() => setShowAccountPicker(false)}>Done</button>
            </div>
          </div>
        </div>
      )}

      {showAcctTransfer && (
        <div className="modalBackdrop" onClick={() => setShowAcctTransfer(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">Transfer Between Accounts</div>
            <div className="field">
              <label>From</label>
              <select value={acctFrom} onChange={e => setAcctFrom(e.target.value)}>
                {moneyPosition.eligible.map(a => <option key={`af-${a.id}`} value={a.id}>{a.name} — Balance: {fmtTZS(a.amount)}</option>)}
              </select>
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>To</label>
              <select value={acctTo} onChange={e => setAcctTo(e.target.value)}>
                {moneyPosition.eligible.map(a => <option key={`at-${a.id}`} value={a.id}>{a.name} — Balance: {fmtTZS(a.amount)}</option>)}
              </select>
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Amount (TZS)</label>
              <input inputMode="decimal" value={formatCommas(acctAmount)} onChange={e => setAcctAmount(e.target.value.replace(/,/g, ''))} placeholder="e.g. 100,000" autoFocus />
              {acctFromAccount && acctAmountNum > acctFromAccount.amount && (
                <div style={{ fontSize: 11, marginTop: 6, fontWeight: 700, color: '#ef4444' }}>
                  {acctFromAccount.name} only has {fmtTZS(acctFromAccount.amount)} — this will push it negative.
                </div>
              )}
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                Moves money between accounts only. Your income and buckets don't change.
              </div>
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Date</label>
              <input type="date" value={acctDate} onChange={e => setAcctDate(e.target.value)} />
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Note (optional)</label>
              <input value={acctNote} onChange={e => setAcctNote(e.target.value)} placeholder="Transfer" />
            </div>
            <div className="modalActions">
              <button className="btn" type="button" onClick={() => setShowAcctTransfer(false)}>Cancel</button>
              <button className="btn primary" type="button" onClick={saveAcctTransfer}>Move</button>
            </div>
          </div>
        </div>
      )}

      {showTransferModal && (
        <div className="modalBackdrop" onClick={() => setShowTransferModal(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">Transfer Between Buckets</div>
            <div className="field">
              <label>From</label>
              <select value={transferFrom} onChange={e => setTransferFrom(e.target.value)}>
                {transferBuckets.map(b => (
                  <option key={`from-${b.type}::${b.name}`} value={`${b.type}::${b.name}`}>
                    {b.name} — Balance: {fmtTZS(b.balance)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>To</label>
              <select value={transferTo} onChange={e => setTransferTo(e.target.value)}>
                {transferBuckets.map(b => (
                  <option key={`to-${b.type}::${b.name}`} value={`${b.type}::${b.name}`}>
                    {b.name} — Balance: {fmtTZS(b.balance)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Amount (TZS)</label>
              <input inputMode="decimal" value={formatCommas(transferAmount)} onChange={e => setTransferAmount(e.target.value.replace(/,/g, ''))} placeholder="e.g. 100,000" autoFocus />
              {transferExceedsBalance && (
                <div style={{ fontSize: 11, marginTop: 6, fontWeight: 700, color: '#ef4444' }}>
                  {transferFromBucket.name} only has {fmtTZS(transferFromBucket.balance)} — this will push it negative.
                </div>
              )}
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                Upkeep can't be a transfer endpoint — its Balance is fixed spend-vs-distributed and holds no movable top-up.
              </div>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, fontSize: 14, fontWeight: 600, color: '#1e293b', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={transferIsLoan}
                onChange={e => setTransferIsLoan(e.target.checked)}
                style={{ width: 20, height: 20, padding: 0, flexShrink: 0, accentColor: '#6366f1' }}
              />
              <span>Lend (expect repayment)</span>
            </label>
            {transferIsLoan && (
              <div className="field" style={{ marginTop: 8 }}>
                <label>Due date (optional)</label>
                <input type="date" value={transferDueDate} onChange={e => setTransferDueDate(e.target.value)} />
              </div>
            )}
            <div className="modalActions">
              <button className="btn" type="button" onClick={() => setShowTransferModal(false)}>Cancel</button>
              <button className="btn primary" type="button" onClick={saveTransfer}>{transferIsLoan ? 'Lend' : 'Move'}</button>
            </div>
          </div>
        </div>
      )}

      {repayLoan && (
        <div className="modalBackdrop" onClick={() => setRepayLoan(null)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">Repay Loan</div>
            <div style={{ fontSize: 12, color: '#64748b', marginBottom: 10 }}>
              {repayLoan.toName} repays {repayLoan.fromName} — {fmtTZS(loanOutstanding(repayLoan))} outstanding.
            </div>
            <div className="field">
              <label>Amount (TZS)</label>
              <input inputMode="decimal" value={formatCommas(repayAmount)} onChange={e => setRepayAmount(e.target.value.replace(/,/g, ''))} autoFocus />
            </div>
            <div className="field" style={{ marginTop: 12 }}>
              <label>Date</label>
              <input type="date" value={repayDate} onChange={e => setRepayDate(e.target.value)} />
            </div>
            <div className="modalActions">
              <button className="btn" type="button" onClick={() => setRepayLoan(null)}>Cancel</button>
              <button className="btn primary" type="button" onClick={saveRepay}>Repay</button>
            </div>
          </div>
        </div>
      )}

      {showUpkeepPicker && (
        <div className="modalBackdrop" onClick={() => setShowUpkeepPicker(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">Spend from Upkeep</div>
            <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>
              Upkeep covers every Expense category — pick which one this spend is for.
            </div>
            <CategoryPickList
              names={categories?.expense || []}
              onPick={name => { setShowUpkeepPicker(false); openCategorySpend('expense', name) }}
              onAddNew={() => addCategory('expense')}
              info={expenseCategoryInfo}
            />
            <div className="modalActions">
              <button className="btn" type="button" onClick={() => setShowUpkeepPicker(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showIncomePicker && (
        <div className="modalBackdrop" onClick={() => setShowIncomePicker(false)}>
          <div className="modalCard" onClick={e => e.stopPropagation()}>
            <div className="modalTitle">Add Income</div>
            <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>
              Pick which Collection this income belongs to.
            </div>
            <CategoryPickList
              names={categories?.income || []}
              onPick={name => { setShowIncomePicker(false); openCategorySpend('collection', name) }}
              onAddNew={() => addCategory('collection')}
            />
            <div className="modalActions">
              <button className="btn" type="button" onClick={() => setShowIncomePicker(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showIncomeList && (
        <div className="modalBackdrop" onClick={() => { setShowIncomeList(false); setSelectedIncomeTxn(null) }}>
          <div className="modalCard" onClick={e => e.stopPropagation()} style={{ maxHeight: '85vh', overflowY: 'auto' }}>
            {selectedIncomeTxn ? (
              <TransactionDetail
                txn={selectedIncomeTxn}
                accounts={accounts}
                expenseCats={categories?.expense || []}
                incomeCats={categories?.income || []}
                allocationCats={categories?.allocation || []}
                growthCats={categories?.growth || []}
                settings={settings}
                show={show}
                categoryMeta={categoryMeta}
                clients={clients}
                onSave={(next) => { updateTxn(selectedIncomeTxn.raw, next); setSelectedIncomeTxn(null) }}
                onClose={() => setSelectedIncomeTxn(null)}
                onDelete={() => { delTxn(selectedIncomeTxn.raw.id); setSelectedIncomeTxn(null) }}
              />
            ) : (
              <>
                <div className="modalTitle">Income this {viewGranularity} — {fmtTZS(incomeInfo.income)}</div>
                {incomeInfo.collectionRows.length === 0 ? (
                  <div style={{ fontSize: 12, color: '#94a3b8', padding: '8px 0' }}>No income recorded this {viewGranularity}.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {[...incomeInfo.collectionRows]
                      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
                      .map(t => (
                        <div
                          key={t.id}
                          onClick={() => setSelectedIncomeTxn({
                            id: `txn-${t.id}`,
                            date: t.date,
                            title: t.category || 'Income',
                            sub: t.note || '',
                            amount: Number(t.amount || 0),
                            direction: 'in',
                            type: t.type,
                            category: t.category || '',
                            accountId: t.accountId || '',
                            note: t.note || '',
                            kind: 'txn',
                            raw: t
                          })}
                          style={{
                            padding: '10px 12px', borderRadius: 14, background: '#f8fafc', border: '1px solid #f1f5f9',
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, cursor: 'pointer'
                          }}
                        >
                          <div>
                            <div style={{ fontSize: 13, fontWeight: 700, color: '#1e293b' }}>{t.category || 'Income'}</div>
                            <div style={{ fontSize: 11, color: '#94a3b8' }}>
                              {t.date}{t.note ? ` · ${t.note}` : ''}{t.pending ? ' · Pending compliance' : ''}{t.routeTo ? ` · → ${t.routeTo.type === 'upkeep' ? 'Upkeep' : t.routeTo.name}` : ''}
                            </div>
                          </div>
                          <div style={{ fontSize: 13, fontWeight: 800, color: '#16a34a', flexShrink: 0 }}>{fmtTZS(t.net)}</div>
                        </div>
                      ))}
                  </div>
                )}
                <div className="modalActions">
                  <button className="btn" type="button" onClick={() => setShowIncomeList(false)}>Close</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
