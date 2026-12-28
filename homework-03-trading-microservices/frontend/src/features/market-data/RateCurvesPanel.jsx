import { useState } from 'react'
import { refreshCurves } from '../../api/marketData.js'
import DataTable from '../../components/DataTable.jsx'
import { useCurves } from '../../context/MarketDataContext.jsx'
import usePersistentState from '../../hooks/usePersistentState.js'
import { formatNumber } from '../../utils/format.js'
import { RATE_SOURCE_LABELS, rateCurveRows } from './rateCurves.js'
import YieldCurveChart from './YieldCurveChart.jsx'

const formatPct = (v) => (v == null ? '—' : `${(v * 100).toFixed(3)}%`)

const COLUMNS = [
  { key: 'tenor', label: 'Tenor' },
  { key: 'discount_factor', label: 'Discount Factor (DF)', numeric: true, format: (v) => formatNumber(v, 6) },
  { key: 'zero_rate', label: 'Zero Rate', numeric: true, format: formatPct },
  { key: 'forward_rate', label: 'Forward Rate (1M)', numeric: true, format: formatPct },
]

// Discount and forward curve of one source curve, as published by market-data-service
export default function RateCurvesPanel() {
  const { rateCurves, error, reloadCurves } = useCurves()
  const sourceNames = [...new Set(Object.values(rateCurves).map((c) => c.source_curve))].sort()
  const [saved, setSaved] = usePersistentState('marketData.rateCurve', 'USD_TREASURY')
  const source = sourceNames.includes(saved) ? saved : sourceNames[0]
  const discount = rateCurves[`${source}_DISCOUNT`]
  const forward = rateCurves[`${source}_FORWARD`]
  const rows = rateCurveRows(discount, forward)

  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState(null)
  const refresh = async () => {
    setRefreshing(true)
    setRefreshError(null)
    try {
      await refreshCurves()
      await reloadCurves()
    } catch (err) {
      setRefreshError(err.kind === 'unavailable' ? 'Market Data Service is down or not responding.' : err.message)
    } finally {
      setRefreshing(false)
    }
  }

  const chartPoints = (key) => rows
    .filter((row) => row[key] != null)
    .map((row) => ({ tenor: row.tenor, rate: row[key], as_of_date: discount?.as_of_date }))

  return (
    <>
      <div className="ticks-toolbar">
        <label>
          Curve{' '}
          <select className="input" value={source ?? ''} onChange={(e) => setSaved(e.target.value)} disabled={!sourceNames.length}>
            {sourceNames.map((name) => <option key={name} value={name}>{RATE_SOURCE_LABELS[name] ?? name}</option>)}
          </select>
        </label>
        {discount && <span className="muted">{discount.currency} · {discount.provider} · as of {discount.as_of_date}</span>}
        <div className="ticks-toolbar__actions">
          <button className="btn" disabled={refreshing} onClick={refresh}>{refreshing ? 'Refreshing…' : 'Refresh Curves'}</button>
        </div>
      </div>
      {error && <p className="error">Curves unavailable – {error.message}</p>}
      {refreshError && <p className="error">{refreshError}</p>}
      <div className="rate-curves">
        <div>
          <h3>Discount Curve (Zero Rate)</h3>
          <YieldCurveChart points={chartPoints('zero_rate')} />
        </div>
        <div>
          <h3>Forward Curve (1M)</h3>
          <YieldCurveChart points={chartPoints('forward_rate')} />
        </div>
      </div>
      <DataTable
        columns={COLUMNS}
        rows={rows}
        rowKey="tenor"
        emptyMessage="No discount / forward curves yet – they are built after the first curve poll."
      />
    </>
  )
}
