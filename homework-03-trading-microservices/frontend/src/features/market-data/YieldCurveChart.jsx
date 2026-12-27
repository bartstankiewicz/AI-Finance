import { useState } from 'react'
import { EmptyChartGrid } from './PriceChart.jsx'
import './PriceChart.scss'
import './YieldCurveChart.scss'

const Y_TICK_COUNT = 5
const Y_PADDING = 0.12
const X_MARGIN = 4 // keep edge tenor markers and labels clear of borders

function niceStep(range, count) {
  const raw = range / count
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const normalized = raw / magnitude
  const nice = normalized < 1.5 ? 1 : normalized < 3 ? 2 : normalized < 7 ? 5 : 10
  return nice * magnitude
}

export default function YieldCurveChart({ points }) {
  const [yZoom, setYZoom] = useState(1)
  const [hovered, setHovered] = useState(null)

  const activePoint = hovered !== null ? points[hovered] : null

  const controls = (
    <div className="price-chart__controls yield-curve-chart__controls">
      <span className="price-chart__axis-name">Y</span>
      <button className="btn" title="Zoom out" onClick={() => setYZoom((z) => z / 2)}>−</button>
      <button className="btn" title="Zoom in" onClick={() => setYZoom((z) => z * 2)}>+</button>
      <button className="btn" disabled={yZoom === 1} onClick={() => setYZoom(1)}>Auto</button>
      {activePoint && (
        <span className="yield-curve-chart__readout">
          <strong>{activePoint.tenor}</strong>: {(activePoint.rate * 100).toFixed(3)}%
          {activePoint.as_of_date && <span className="muted"> · as of {activePoint.as_of_date}</span>}
        </span>
      )}
    </div>
  )

  if (points.length < 2) {
    return (
      <div className="price-chart yield-curve-chart">
        {controls}
        <EmptyChartGrid message="Waiting for curve data..." />
      </div>
    )
  }

  const rates = points.map((p) => p.rate)
  const min = Math.min(...rates)
  const max = Math.max(...rates)
  const mid = (min + max) / 2
  const span = ((max - min || Math.abs(mid) * 0.05 || 0.01) * (1 + 2 * Y_PADDING)) / yZoom
  const yMin = mid - span / 2
  const yMax = mid + span / 2

  const toX = (i) => X_MARGIN + (i / (points.length - 1)) * (100 - 2 * X_MARGIN)
  const toY = (rate) => (1 - (rate - yMin) / (yMax - yMin)) * 100

  const step = niceStep(yMax - yMin, Y_TICK_COUNT)
  const decimals = Math.max(0, -Math.floor(Math.log10(step)))
  const yLabel = (v) => `${(v * 100).toFixed(Math.max(1, decimals - 2))}%`
  const yTicks = []
  for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step) yTicks.push(v)

  const line = points.map((p, i) => `${toX(i)},${toY(p.rate)}`).join(' ')

  return (
    <div className="price-chart yield-curve-chart">
      {controls}
      <div className="price-chart__body">
        <div className="price-chart__y-axis">
          {yTicks.map((v) => (
            <span key={v} style={{ top: `${toY(v)}%` }}>{yLabel(v)}</span>
          ))}
        </div>

        <svg className="price-chart__plot yield-curve-chart__plot" viewBox="0 0 100 100" preserveAspectRatio="none">
          {yTicks.map((v) => (
            <line key={`y${v}`} x1="0" x2="100" y1={toY(v)} y2={toY(v)} vectorEffect="non-scaling-stroke" />
          ))}
          {points.map((p, i) => (
            <line key={`x${p.tenor}`} x1={toX(i)} x2={toX(i)} y1="0" y2="100" vectorEffect="non-scaling-stroke" />
          ))}
          <polyline points={line} vectorEffect="non-scaling-stroke" />
        </svg>

        <div className="yield-curve-chart__points" onMouseLeave={() => setHovered(null)}>
          {points.map((p, i) => {
            const top = toY(p.rate)
            if (top < 0 || top > 100) return null
            return (
              <button
                key={p.tenor}
                type="button"
                className={hovered === i ? 'yield-curve-chart__dot is-active' : 'yield-curve-chart__dot'}
                style={{ left: `${toX(i)}%`, top: `${top}%` }}
                title={`${p.tenor}: ${(p.rate * 100).toFixed(3)}%${p.as_of_date ? ` (${p.as_of_date})` : ''}`}
                aria-label={`${p.tenor}: ${(p.rate * 100).toFixed(3)}%`}
                onMouseEnter={() => setHovered(i)}
                onFocus={() => setHovered(i)}
              />
            )
          })}
        </div>

        <div className="price-chart__x-axis">
          {points.map((p, i) => (
            <span key={p.tenor} style={{ left: `${toX(i)}%` }}>{p.tenor}</span>
          ))}
        </div>
      </div>
    </div>
  )
}
