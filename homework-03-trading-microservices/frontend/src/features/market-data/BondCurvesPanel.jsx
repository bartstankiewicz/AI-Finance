import { useMemo, useState } from 'react'
import ColumnSettings from '../../components/ColumnSettings.jsx'
import DataTable from '../../components/DataTable.jsx'
import { NoMatches } from '../../components/TableFilters.jsx'
import { refreshCurves } from '../../api/marketData.js'
import { curveChartId, curveKey, useCurves } from '../../context/MarketDataContext.jsx'
import useColumnLayout from '../../hooks/useColumnLayout.js'
import usePersistentState from '../../hooks/usePersistentState.js'
import useTableView from '../../hooks/useTableView.js'
import { parseTimestamp } from '../../utils/format.js'
import { useChartSessions } from './ChartSessions.jsx'
import { DEFAULT_BOND_TENOR, getYieldCurvePoints, getYieldCurveSources, validateBondCurve } from './curves.js'

const STORAGE_KEY = 'marketData.bonds'
const DEFAULT_COLUMNS = ['currency', 'source', 'curve_name', 'tenor', 'rate', 'as_of_date', 'received_at', 'plot', 'remove']
const DEFAULT_PINNED = ['currency']

const formatRate = (v) => `${(v * 100).toFixed(3)}%`

const formatReceivedAt = (v) => {
  const date = parseTimestamp(v)
  const time = date.toLocaleTimeString([], { hour12: false })
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString()} ${time}`
}

export default function BondCurvesPanel({ loading }) {
  const { curves, sources, error: curvesError, bondWatchlist, addBond, removeBond, reloadCurves } = useCurves()
  const { active, blocked, openSession, plot } = useChartSessions()

  const [currencyInput, setCurrencyInput] = useState('')
  const [sourceInput, setSourceInput] = useState('')
  const [formError, setFormError] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshOutcome, setRefreshOutcome] = useState(null)
  const [selectedTenors, setSelectedTenors] = usePersistentState('marketData.bondTenors', {})

  const curveSources = useMemo(() => getYieldCurveSources(sources), [sources])
  const enabledSources = (curveSources ?? []).filter((s) => s.enabled)
  const canSubmit = currencyInput.trim().length > 0 && sourceInput.length > 0

  const submit = (e) => {
    e.preventDefault()
    const currency = currencyInput.trim().toUpperCase()
    const source = sourceInput.trim().toUpperCase()
    const validationError = validateBondCurve(source, currency, sources, curves)
    if (validationError) {
      setFormError(validationError)
      return
    }
    setFormError(null)
    addBond({ source, currency })
    setCurrencyInput('')
  }

  const handleRefresh = () => {
    setRefreshing(true)
    setRefreshOutcome(null)
    refreshCurves()
      .then(() => reloadCurves())
      .then(() => setRefreshOutcome({ ok: true }))
      .catch((err) =>
        setRefreshOutcome({
          error: err.kind === 'unavailable' ? 'Market data service unavailable – curves were not refreshed.' : err.message,
        }),
      )
      .finally(() => setRefreshing(false))
  }

  const setTenor = (id, tenor) => setSelectedTenors((prev) => ({ ...prev, [id]: tenor }))

  const rows = useMemo(
    () =>
      bondWatchlist.map((item) => {
        const id = curveKey(item)
        const points = getYieldCurvePoints(curves, item.source, item.currency)
        const tenors = points.map((p) => p.tenor)
        const preferred = selectedTenors[id] ?? DEFAULT_BOND_TENOR
        const activeTenor = tenors.includes(preferred)
          ? preferred
          : tenors.includes(DEFAULT_BOND_TENOR)
            ? DEFAULT_BOND_TENOR
            : tenors[0]
        const point = points.find((p) => p.tenor === activeTenor)
        return {
          id,
          chartId: curveChartId(item),
          source: item.source,
          currency: item.currency,
          curve_name: point?.curve_name,
          tenor: point?.tenor ?? preferred,
          tenors,
          rate: point?.rate,
          as_of_date: point?.as_of_date,
          received_at: point?.received_at,
          pointCount: points.length,
        }
      }),
    [bondWatchlist, curves, selectedTenors],
  )

  const columns = useMemo(
    () => [
      { key: 'currency', label: 'Currency', sortable: true, filter: 'text' },
      { key: 'source', label: 'Source', sortable: true, filter: 'text' },
      { key: 'curve_name', label: 'Curve', sortable: true },
      {
        key: 'tenor',
        label: 'Tenor',
        sortable: true,
        render: (row) =>
          row.tenors.length === 0 ? (
            row.tenor
          ) : (
            <select
              className="input bond-tenor-select"
              aria-label={`Tenor for ${row.currency} (${row.source})`}
              value={row.tenor}
              onChange={(e) => setTenor(row.id, e.target.value)}
            >
              {row.tenors.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          ),
      },
      { key: 'rate', label: 'Yield', sortable: true, numeric: true, format: formatRate },
      { key: 'as_of_date', label: 'As Of Date', sortable: true },
      { key: 'received_at', label: 'Received At', sortable: true, format: formatReceivedAt },
      {
        key: 'plot',
        label: 'Plot',
        className: 'action-cell',
        render: (row) => {
          if (row.pointCount === 0) return '—'
          const isPlotted = active?.symbols.includes(row.chartId) ?? false
          return (
            <button
              className={isPlotted ? 'btn btn--accent' : 'btn'}
              aria-pressed={isPlotted}
              title={`${active ? 'Toggle yield curve in the active chart window' : 'Open yield curve in a new chart window'} (Shift+click: new window)`}
              onClick={(e) => (e.shiftKey ? openSession([row.chartId]) : plot(row.chartId))}
            >
              {isPlotted ? 'Hide' : 'Plot'}
            </button>
          )
        },
      },
      {
        key: 'remove',
        label: '',
        className: 'action-cell',
        render: (row) => (
          <button
            className="btn btn--danger"
            title={`Stop watching ${row.currency} yield curve from ${row.source}`}
            onClick={() => removeBond({ source: row.source, currency: row.currency })}
          >
            Remove
          </button>
        ),
      },
    ],
    [active, openSession, plot, removeBond],
  )

  const layout = useColumnLayout(STORAGE_KEY, columns, DEFAULT_COLUMNS, DEFAULT_PINNED)
  const table = useTableView(STORAGE_KEY, layout.columns, rows, { key: 'currency', dir: 'asc' })
  const hasFilters = Object.values(table.filters).some(Boolean)

  return (
    <>
      <form className="watchlist-form" onSubmit={submit}>
        <input
          className="input"
          value={currencyInput}
          maxLength={8}
          placeholder="Currency, e.g. EUR, USD"
          size={24}
          onChange={(e) => {
            setCurrencyInput(e.target.value.toUpperCase())
            setFormError(null)
          }}
          aria-label="Currency"
        />
        <select
          className="input"
          value={sourceInput}
          onChange={(e) => {
            setSourceInput(e.target.value)
            setFormError(null)
          }}
          aria-label="Source"
        >
          <option value="">Source…</option>
          {(curveSources ?? []).map(({ source, enabled }) => (
            <option key={source} value={source} disabled={!enabled}>
              {source}
              {enabled ? '' : ' (disabled)'}
            </option>
          ))}
        </select>
        <button className="btn btn--primary" type="submit" disabled={!canSubmit}>
          Add to watchlist
        </button>
      </form>
      {formError && <p className="error">{formError}</p>}
      {curvesError && <p className="error">Market data service unavailable – yield curve sources cannot be listed.</p>}
      {!curvesError && curveSources && enabledSources.length === 0 && (
        <p className="error">No enabled yield curve source is available.</p>
      )}

      <div className="ticks-toolbar">
        <div className="ticks-toolbar__actions">
          <button
            className="btn"
            disabled={refreshing}
            title="Trigger curve refresh for all enabled curve sources"
            onClick={handleRefresh}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <ColumnSettings layout={layout} />
        </div>
      </div>
      {refreshOutcome?.error && <p className="error">{refreshOutcome.error}</p>}
      {refreshOutcome?.ok && <p className="muted">Curve refresh triggered – new points appear as they arrive.</p>}
      {blocked && <p className="error">Popup blocked – allow popups for this site to open chart windows.</p>}

      <div className="ticks-table">
        <DataTable
          columns={layout.columns}
          rows={table.rows}
          rowKey="id"
          sort={table.sort}
          onSortChange={table.setSort}
          filters={table.filters}
          onFilterChange={table.setFilter}
          onMoveColumn={layout.move}
          loading={loading}
          emptyMessage={
            rows.length && hasFilters ? (
              <NoMatches onClear={() => table.setFilters({})} />
            ) : (
              'No yield curves watched – pick a source and currency (e.g. ECB + EUR or FRED + USD) above.'
            )
          }
        />
      </div>
    </>
  )
}
