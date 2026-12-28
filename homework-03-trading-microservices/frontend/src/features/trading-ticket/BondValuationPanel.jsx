import { useMemo } from 'react'
import DataTable from '../../components/DataTable.jsx'
import KpiCard from '../../components/KpiCard.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { formatNumber } from '../../utils/format.js'
import { IRS_FREQUENCY_LABELS } from '../market-data/rateCurves.js'
import { providerLabel } from './validateTicket.js'

const QUOTE_TONES = { LIVE: 'UP', STALE: 'WARN', ERROR: 'DOWN', DISABLED: 'DOWN', NO_QUOTE: 'WARN' }
const formatYieldPct = (v) => (v == null ? '—' : `${(v * 100).toFixed(3)}%`)

function formatPeriodLabel(period, timeYears, paymentsPerYear) {
  if (paymentsPerYear === 1) return String(period)
  if (paymentsPerYear === 12) {
    const months = Math.round(timeYears * 12)
    const tenor = months % 12 === 0 ? `${months / 12}Y` : `${months}M`
    return `${period} (${tenor})`
  }
  return `${period} (${Number(timeYears.toFixed(2))}Y)`
}

const CURVE_COLUMNS = [
  { key: 'source', label: 'Provider', format: providerLabel },
  { key: 'curve_name', label: 'Curve' },
  { key: 'curve_range', label: 'Curve Range' },
  { key: 'yield', label: 'Maturity Yield', numeric: true, format: formatYieldPct },
  { key: 'currency', label: 'Ccy' },
  { key: 'as_of_date', label: 'As Of Date' },
  {
    key: 'status',
    label: 'Status',
    render: (row) => <StatusBadge status={QUOTE_TONES[row.status]}>{row.status}</StatusBadge>,
  },
  { key: 'error', label: 'Note', className: 'quote-cell--wrap' },
]

// Bond cash-flow schedule, curve discount factors, and target / present value summary for Trading Ticket
export default function BondValuationPanel({
  currency,
  quoteRows,
  selectedQuote,
  bondInputs,
  schedule,
  quantity,
  error,
}) {
  const paymentsPerYear = bondInputs?.paymentsPerYear ?? selectedQuote?.payments_per_year ?? 1
  const validQty = Number.isFinite(quantity) && quantity > 0 ? quantity : null
  const showPositionHint = validQty != null && validQty !== 1

  const couponLabel = paymentsPerYear === 1
    ? 'Annual Coupon'
    : `${IRS_FREQUENCY_LABELS[paymentsPerYear] ?? `${paymentsPerYear}×`} Coupon`
  const periodCoupon = schedule?.periodCoupon ?? bondInputs?.periodCoupon ?? null
  const annualCoupon = schedule?.annualCoupon ?? bondInputs?.annualCoupon ?? null
  const totalCashFlow = schedule?.totalCashFlow ?? bondInputs?.totalCashFlow ?? null
  const price = schedule?.price ?? null
  const priceToParPct = schedule?.priceToParPct ?? null

  const parTone = priceToParPct == null
    ? undefined
    : priceToParPct > 100.005
      ? 'up'
      : priceToParPct < 99.995
        ? 'down'
        : undefined
  const parHint = priceToParPct == null
    ? undefined
    : priceToParPct > 100.005
      ? 'Premium (above par)'
      : priceToParPct < 99.995
        ? 'Discount (below par)'
        : 'At par'

  const scheduleColumns = useMemo(() => {
    const maturityClass = (row) => (row.is_maturity ? 'bond-valuation__maturity-cell' : undefined)
    return [
      {
        key: 'period',
        label: paymentsPerYear === 1 ? 'Year' : 'Period (t)',
        className: maturityClass,
        render: (row) => formatPeriodLabel(row.period, row.time_years, paymentsPerYear),
      },
      {
        key: 'cash_flow',
        label: 'Cash Flow',
        numeric: true,
        className: maturityClass,
        format: (v) => formatNumber(v, 2),
      },
      {
        key: 'yield_rate',
        label: 'Yield',
        numeric: true,
        className: maturityClass,
        format: formatYieldPct,
      },
      {
        key: 'growth_factor',
        label: '(1 + y)^t',
        numeric: true,
        className: maturityClass,
        format: (v) => formatNumber(v, 4),
      },
      {
        key: 'discount_factor',
        label: 'Discount Factor',
        numeric: true,
        className: maturityClass,
        format: (v) => formatNumber(v, 4),
      },
      {
        key: 'present_value',
        label: 'Present Value',
        numeric: true,
        className: maturityClass,
        format: (v) => formatNumber(v, 2),
      },
      {
        key: 'cumulative_price',
        label: 'Cumulative Price',
        numeric: true,
        className: maturityClass,
        format: (v) => formatNumber(v, 2),
      },
    ]
  }, [paymentsPerYear])

  const scheduleEmptyMessage = !quoteRows.length
    ? `No yield curve provider supports ${currency || 'the selected currency'}.`
    : !bondInputs
      ? 'Enter maturity, coupon rate and face value to build the cash-flow schedule.'
      : selectedQuote?.error || 'No yield curve data yet – press Refresh Curves.'

  return (
    <div className="bond-valuation">
      {error && <p className="error">{error}</p>}

      <DataTable
        columns={CURVE_COLUMNS}
        rows={quoteRows}
        rowKey="source"
        emptyMessage={`No yield curve provider supports ${currency || 'the selected currency'}.`}
      />

      <div className="kpis">
        <KpiCard
          label={couponLabel}
          value={periodCoupon != null ? formatNumber(periodCoupon, 2) : null}
          hint={annualCoupon != null && paymentsPerYear > 1 ? `Annual: ${formatNumber(annualCoupon, 2)}` : undefined}
        />
        <KpiCard
          label="Total Cash Flow"
          value={totalCashFlow != null ? formatNumber(totalCashFlow, 2) : null}
          hint={totalCashFlow != null && showPositionHint
            ? `× ${formatNumber(validQty, 2)} = ${formatNumber(totalCashFlow * validQty, 2)}`
            : undefined}
        />
        <KpiCard
          label="Price (PV)"
          value={price != null ? formatNumber(price, 2) : null}
          hint={price != null
            ? (showPositionHint
                ? `× ${formatNumber(validQty, 2)} = ${formatNumber(price * validQty, 2)}`
                : `Trade price: ${formatNumber(price, 4)}`)
            : undefined}
        />
        <KpiCard
          label="Price / Par"
          value={priceToParPct != null ? `${priceToParPct.toFixed(2)}%` : null}
          tone={parTone}
          hint={parHint}
        />
      </div>

      <DataTable
        columns={scheduleColumns}
        rows={schedule?.rows ?? []}
        rowKey="period"
        emptyMessage={scheduleEmptyMessage}
      />
    </div>
  )
}
