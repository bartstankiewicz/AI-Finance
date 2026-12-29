import { memo, useMemo } from 'react'
import PopupWindow from '../../components/PopupWindow.jsx'
import StreamStatusBadge from '../../components/StreamStatusBadge.jsx'
import {
  curveChartId,
  isCurveChartId,
  parseCurveChartId,
  plotValue,
  tickKey,
  useCurves,
  useMarketData,
  useMarketStream,
  useWatchlist,
} from '../../context/MarketDataContext.jsx'
import { DEFAULT_BOND_TENOR, getYieldCurvePoints } from './curves.js'
import PriceChart, { EmptyChartGrid } from './PriceChart.jsx'
import YieldCurveChart from './YieldCurveChart.jsx'
import './ChartWindow.scss'

const isYield = (tick) => tick?.spot == null && tick?.yield != null

export default function ChartWindow({ session, onClosed, onFocus, onToggle }) {
  const { id, title, win, symbols } = session
  return (
    <PopupWindow win={win} title={title} onClosed={() => onClosed(id)} onFocus={() => onFocus(id)}>
      <ChartSessionView symbols={symbols} onToggle={onToggle} />
    </PopupWindow>
  )
}

function ChartSessionView({ symbols, onToggle }) {
  const { latest, history } = useMarketData()
  const { status } = useMarketStream()
  const { watchlist } = useWatchlist()
  const { curves, bondWatchlist } = useCurves()

  // symbols = tickKeys or CURVE:<SOURCE>:<CURRENCY>. Only watched instruments/curves can be added
  const instrumentsId = Object.keys(latest).join('|')
  const available = useMemo(() => {
    const tickOptions = watchlist
      .map(tickKey)
      .filter((id) => latest[id] && !symbols.includes(id) && plotValue(latest[id]) !== undefined)
      .sort()
      .map((id) => ({ id, label: `${latest[id].symbol} · ${latest[id].asset_class} · ${latest[id].source}` }))
    const curveOptions = bondWatchlist
      .map((item) => ({ item, id: curveChartId(item) }))
      .filter(({ item, id }) => !symbols.includes(id) && getYieldCurvePoints(curves, item.source, item.currency).length > 0)
      .map(({ item, id }) => ({ id, label: `${item.currency} Yield Curve · BOND · ${item.source}` }))
      .sort((a, b) => a.label.localeCompare(b.label))
    return [...tickOptions, ...curveOptions]
  }, [instrumentsId, symbols, watchlist, bondWatchlist, curves])

  return (
    <div className="chart-window">
      <header className="chart-window__header">
        <StreamStatusBadge status={status} />
        <InstrumentPicker options={available} onPick={onToggle} />
      </header>

      {symbols.length === 0 ? (
        <EmptyChartGrid message="Click „Plot” in the main window or add an instrument above." />
      ) : (
        <div className="chart-window__grid">
          {symbols.map((id) =>
            isCurveChartId(id) ? (
              <CurveChartTile key={id} id={id} curves={curves} onRemove={onToggle} />
            ) : (
              <ChartTile key={id} id={id} tick={latest[id]} points={history[id]} onRemove={onToggle} />
            ),
          )}
        </div>
      )}
    </div>
  )
}

const InstrumentPicker = memo(function InstrumentPicker({ options, onPick }) {
  return (
    <select
      className="input chart-window__add"
      value=""
      disabled={options.length === 0}
      onChange={(e) => e.target.value && onPick(e.target.value)}
    >
      <option value="">+ Add instrument…</option>
      {options.map(({ id, label }) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </select>
  )
})

const EMPTY_POINTS = []

// Re-renders only when its own tick/history changes - other instruments ticking don't touch it
const ChartTile = memo(function ChartTile({ id, tick, points = EMPTY_POINTS, onRemove }) {
  const asPercent = isYield(tick)
  const symbol = tick?.symbol ?? id
  return (
    <article className="chart-window__item">
      <header className="chart-window__item-header">
        <strong>{symbol}</strong>
        <span className="muted">{tick?.asset_class} · {tick?.source}{asPercent && ' · yield'}</span>
        <span className="chart-window__price">
          {asPercent ? `${(tick.yield * 100).toFixed(3)}%` : tick?.spot}
        </span>
        <button className="btn chart-window__remove" title={`Remove ${symbol}`} onClick={() => onRemove(id)}>
          ×
        </button>
      </header>
      <PriceChart points={points} storageKey={`marketData.chart.${id}`} asPercent={asPercent} />
    </article>
  )
})

const CurveChartTile = memo(function CurveChartTile({ id, curves, onRemove }) {
  const { source, currency } = parseCurveChartId(id)
  const points = useMemo(() => getYieldCurvePoints(curves, source, currency), [curves, source, currency])
  const headline = points.find((p) => p.tenor === DEFAULT_BOND_TENOR) ?? points[0]
  const asOf = points.reduce((latest, p) => (p.as_of_date && p.as_of_date > latest ? p.as_of_date : latest), '')
  const title = `${currency} Yield Curve`
  return (
    <article className="chart-window__item">
      <header className="chart-window__item-header">
        <strong>{title}</strong>
        <span className="muted">
          BOND · {source}
          {headline?.curve_name && ` · ${headline.curve_name}`}
          {asOf && ` · as of ${asOf}`}
        </span>
        <span className="chart-window__price">
          {headline ? `${headline.tenor}: ${(headline.rate * 100).toFixed(3)}%` : '—'}
        </span>
        <button className="btn chart-window__remove" title={`Remove ${title}`} onClick={() => onRemove(id)}>
          ×
        </button>
      </header>
      <YieldCurveChart points={points} />
    </article>
  )
})
