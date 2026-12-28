import { useMemo } from 'react'
import DataTable from '../../components/DataTable.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { formatNumber } from '../../utils/format.js'
import { curveLabel, formatMonths, rateCurveRows } from '../market-data/rateCurves.js'
import { providerLabel } from './validateTicket.js'

const formatPct = (v) => (v == null ? '—' : `${(v * 100).toFixed(3)}%`)
const MAX_SWAP_MONTHS = 120 // IRS tickets go up to 10Y

const CURVE_COLUMNS = [
  { key: 'role', label: 'Role' },
  { key: 'applies_to', label: 'Used For' },
  { key: 'name', label: 'Curve', render: (row) => curveLabel(row.curve, row.name) },
  { key: 'provider', label: 'Provider', render: (row) => (row.curve ? providerLabel(row.curve.provider) : '—') },
  { key: 'as_of_date', label: 'As Of Date', render: (row) => row.curve?.as_of_date ?? '—' },
  {
    key: 'status',
    label: 'Status',
    render: (row) => (row.curve
      ? <StatusBadge status="UP">LIVE</StatusBadge>
      : <StatusBadge status="DOWN">NO DATA</StatusBadge>),
  },
]

// Current values of the discount and forward curves chosen for the swap, as published by market-data-service
export default function IrsCurvesPanel({
  rateCurves = {},
  curvesError,
  refreshError,
  discountCurve,
  forwardCurve,
  paymentsPerYear,
  maxMonths = MAX_SWAP_MONTHS,
}) {
  const discount = rateCurves[discountCurve]
  const forward = rateCurves[forwardCurve]
  const periodMonths = paymentsPerYear > 0 ? Math.max(1, Math.round(12 / paymentsPerYear)) : 1
  const periodLabel = formatMonths(periodMonths)

  const pointColumns = useMemo(() => [
    { key: 'tenor', label: 'Tenor' },
    { key: 'zero_rate', label: 'Discount Zero Rate', numeric: true, format: formatPct },
    { key: 'discount_factor', label: 'Discount Factor (DF)', numeric: true, format: (v) => formatNumber(v, 6) },
    { key: 'forward_rate', label: `Forward Rate (${periodLabel})`, numeric: true, format: formatPct },
  ], [periodLabel])

  const curveRows = [
    ['Discount', 'Both legs (DF)', discountCurve, discount],
    ['Forward', 'Floating leg coupons', forwardCurve, forward],
  ]
    .filter(([, , name]) => name)
    .map(([role, applies_to, name, curve]) => ({ role, applies_to, name, curve }))

  return (
    <>
      {curvesError && <p className="error">{curvesError.message ?? curvesError}</p>}
      {refreshError && <p className="error">{refreshError}</p>}
      <DataTable columns={CURVE_COLUMNS} rows={curveRows} rowKey="role" emptyMessage="Choose discount and forward curves." />
      <DataTable
        columns={pointColumns}
        rows={rateCurveRows(discount, forward, maxMonths, periodMonths)}
        rowKey="tenor"
        emptyMessage="No data for the chosen curves yet – press Refresh Curves."
      />
    </>
  )
}
