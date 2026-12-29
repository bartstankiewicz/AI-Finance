import { useCallback, useState } from 'react'
import DataTable from '../../components/DataTable.jsx'
import DetailsList from '../../components/DetailsList.jsx'
import Pagination, { pageCountOf } from '../../components/Pagination.jsx'
import Panel from '../../components/Panel.jsx'
import QueryNotice from '../../components/QueryNotice.jsx'
import { useCurves } from '../../context/MarketDataContext.jsx'
import usePolling from '../../hooks/usePolling.js'
import { getTradeAuditLogs, getTradeDetails } from '../../api/blotter.js'
import { getTradeValuations } from '../../api/pricing.js'
import { formatAge, formatDateTime, formatNumber, secondsSince } from '../../utils/format.js'
import {
  curveLabel,
  DEFAULT_IRS_CURVES,
  formatCurvesAsOf,
  IRS_DIRECTION_LABELS,
  IRS_FREQUENCY_LABELS,
} from '../market-data/rateCurves.js'
import IrsCurvesPanel from '../trading-ticket/IrsCurvesPanel.jsx'
import { formatPnl } from './formatPnl.jsx'

const DETAILS_POLL_MS = 10000
const HISTORY_LIMIT = 50 // pricing-service keeps this many valuations per trade in memory
const PAGE_SIZE = 30
const formatRatePct = (v) => `${(v * 100).toFixed(4)}%`

const TRADE_FIELDS = [
  { key: 'trade_id', label: 'Trade ID' },
  { key: 'book_name', label: 'Book' },
  { key: 'asset_class', label: 'Asset class' },
  { key: 'symbol', label: 'Symbol' },
  { key: 'side', label: 'Side' },
  { key: 'quantity', label: 'Quantity' },
  { key: 'trade_price', label: 'Trade price' },
  { key: 'status', label: 'Status' },
]

const IRS_TRADE_FIELDS = [
  { key: 'trade_id', label: 'Trade ID' },
  { key: 'book_name', label: 'Book' },
  { key: 'symbol', label: 'Symbol' },
  { key: 'direction', label: 'Direction', format: (v) => IRS_DIRECTION_LABELS[v] ?? v },
  { key: 'notional', label: 'Notional', format: formatNumber },
  { key: 'fixed_rate', label: 'Fixed rate', format: formatRatePct },
  { key: 'maturity_years', label: 'Maturity', format: (v) => `${v}Y` },
  { key: 'payments_per_year', label: 'Payments', format: (v) => IRS_FREQUENCY_LABELS[v] ?? `${v} / year` },
  { key: 'discount_curve_name', label: 'Discount curve (DF)', format: (v) => curveLabel(null, v) },
  { key: 'forward_curve_name', label: 'Forward curve (Floating)', format: (v) => curveLabel(null, v) },
  { key: 'trade_currency', label: 'Currency' },
  { key: 'status', label: 'Status' },
]

const LIVE_FIELDS = [
  { key: 'fair_value', label: 'Fair value', format: formatNumber },
  { key: 'unrealized_pnl', label: 'Unrealized PnL', format: formatPnl },
  { key: 'realized_pnl', label: 'Realized PnL', format: formatPnl },
  { key: 'total_pnl', label: 'Total PnL', format: formatPnl },
  { key: 'received_at', label: 'Updated', format: (v) => formatAge(secondsSince(v)) },
]

const IRS_LIVE_FIELDS = [
  { key: 'fair_value', label: 'NPV (Fair value)', format: formatNumber },
  { key: 'pv_fixed_leg', label: 'PV fixed leg', format: formatNumber },
  { key: 'pv_floating_leg', label: 'PV floating leg', format: formatNumber },
  { key: 'par_rate', label: 'Current par rate', format: formatRatePct },
  {
    key: 'curves_as_of',
    label: 'Curves as of',
    render: (v) => formatCurvesAsOf(v.curves_as_of, v.discount_curve, v.forward_curve) ?? '—',
  },
  { key: 'unrealized_pnl', label: 'Unrealized PnL', format: formatPnl },
  { key: 'realized_pnl', label: 'Realized PnL', format: formatPnl },
  { key: 'total_pnl', label: 'Total PnL', format: formatPnl },
  { key: 'received_at', label: 'Updated', format: (v) => formatAge(secondsSince(v)) },
]

const HISTORY_COLUMNS = [
  { key: 'valuation_time', label: 'Time', format: formatDateTime },
  { key: 'fair_value', label: 'Fair Value', format: formatNumber, numeric: true },
  { key: 'unrealized_pnl', label: 'Unrealized', format: formatPnl, numeric: true },
  { key: 'realized_pnl', label: 'Realized', format: formatPnl, numeric: true },
  { key: 'total_pnl', label: 'Total', format: formatPnl, numeric: true },
]

const IRS_HISTORY_COLUMNS = [
  { key: 'valuation_time', label: 'Time', format: formatDateTime },
  { key: 'fair_value', label: 'NPV', format: formatNumber, numeric: true },
  { key: 'pv_fixed_leg', label: 'PV Fixed Leg', format: formatNumber, numeric: true },
  { key: 'pv_floating_leg', label: 'PV Floating Leg', format: formatNumber, numeric: true },
  { key: 'par_rate', label: 'Par Rate', format: formatRatePct, numeric: true },
  {
    key: 'curves_as_of',
    label: 'Curves As Of',
    render: (v) => formatCurvesAsOf(v.curves_as_of, v.discount_curve, v.forward_curve) ?? '—',
  },
  { key: 'unrealized_pnl', label: 'Unrealized', format: formatPnl, numeric: true },
  { key: 'realized_pnl', label: 'Realized', format: formatPnl, numeric: true },
  { key: 'total_pnl', label: 'Total', format: formatPnl, numeric: true },
]

const AUDIT_COLUMNS = [
  { key: 'created_at', label: 'Time', format: formatDateTime },
  { key: 'service_name', label: 'Service' },
  { key: 'event_type', label: 'Event' },
  { key: 'severity', label: 'Severity' },
  { key: 'message', label: 'Message' },
]

// Static trade data and valuation history come from the DB / pricing cache, the live valuation from SSE;
// audit log is paged on the server
export default function TradeDetails({ tradeId, row, live, isLive, bookNames, onClose }) {
  const { rateCurves, error: curvesError } = useCurves()
  const [historyPage, setHistoryPage] = useState(1)
  const [auditPage, setAuditPage] = useState(1)
  const fetchDetails = useCallback(
    () =>
      Promise.all([getTradeDetails(tradeId), getTradeValuations(tradeId, HISTORY_LIMIT)])
        .then(([details, valuations]) => ({ details, valuations })),
    [tradeId],
  )
  const { data, error, loading, updatedAt } = usePolling(fetchDetails, DETAILS_POLL_MS)

  const fetchAudit = useCallback(
    () => getTradeAuditLogs(tradeId, { limit: PAGE_SIZE, offset: (auditPage - 1) * PAGE_SIZE }),
    [tradeId, auditPage],
  )
  const audit = usePolling(fetchAudit, DETAILS_POLL_MS)
  const auditTotal = audit.data?.total ?? 0
  const auditCurrent = Math.min(auditPage, pageCountOf(auditTotal, PAGE_SIZE))
  const auditRows = (audit.data?.audit_logs ?? []).map((log, index) => ({ ...log, key: index }))

  const valuations = data?.valuations ?? []
  // Clamp, because a refresh can shrink the list below the current page
  const historyCurrent = Math.min(historyPage, pageCountOf(valuations.length, PAGE_SIZE))
  const historyRows = valuations.slice((historyCurrent - 1) * PAGE_SIZE, historyCurrent * PAGE_SIZE)

  // blotter returns { error } (HTTP 200) e.g. for trades without a cached valuation - fall back to the table row
  const trade = { ...row, ...data?.details?.trade, trade_id: tradeId }
  const isIrs = trade.asset_class === 'IRS'
  const defaultCurves = DEFAULT_IRS_CURVES[trade.trade_currency]
  const discountCurve = trade.discount_curve || defaultCurves?.discount
  const forwardCurve = trade.forward_curve || defaultCurves?.forward
  const tradeWithBook = {
    ...trade,
    book_name: bookNames[trade.book_id] ?? trade.book_id,
    discount_curve_name: discountCurve,
    forward_curve_name: forwardCurve,
  }
  const latestValuation = live ?? data?.details?.latest_valuation ?? valuations[0] ?? null

  return (
    <>
      <div className="trade-details__header">
        <h2>Trade details</h2>
        <button className="btn" onClick={onClose}>Close</button>
      </div>
      <QueryNotice what="trade details" service="Blotter or Pricing Service" error={error} updatedAt={updatedAt} />
      <QueryNotice what="audit log" service="Blotter Service" error={audit.error} updatedAt={audit.updatedAt} />

      <div className="panels">
        <Panel title="Trade">
          <DetailsList fields={isIrs ? IRS_TRADE_FIELDS : TRADE_FIELDS} data={tradeWithBook} />
        </Panel>

        <Panel title="Live valuation">
          {!isLive && <p className="error">Live valuation stream unavailable – values below are not updating.</p>}
          {latestValuation
            ? <DetailsList fields={isIrs ? IRS_LIVE_FIELDS : LIVE_FIELDS} data={latestValuation} />
            : <p className="muted">{isLive ? 'Waiting for the next valuation from the stream…' : 'No valuation received yet.'}</p>}
        </Panel>
      </div>

      {isIrs && (
        <Panel title={`Swap curves${trade.trade_currency ? ` – ${trade.trade_currency}` : ''}`}>
          <IrsCurvesPanel
            rateCurves={rateCurves}
            curvesError={curvesError}
            discountCurve={discountCurve}
            forwardCurve={forwardCurve}
            paymentsPerYear={trade.payments_per_year}
            maxMonths={trade.maturity_years ? Math.round(trade.maturity_years * 12) : undefined}
          />
        </Panel>
      )}

      <Panel title="Valuation history">
        <DataTable
          columns={isIrs ? IRS_HISTORY_COLUMNS : HISTORY_COLUMNS}
          rows={historyRows}
          rowKey="valuation_id"
          loading={loading}
          emptyMessage="No valuations stored yet"
          footer={
            valuations.length > 0 && (
              <Pagination page={historyCurrent} pageSize={PAGE_SIZE} total={valuations.length} onChange={setHistoryPage} />
            )
          }
        />
      </Panel>

      <Panel title="Audit log">
        <DataTable
          columns={AUDIT_COLUMNS}
          rows={auditRows}
          rowKey="key"
          loading={audit.loading}
          emptyMessage="No audit entries"
          footer={
            auditTotal > 0 && (
              <Pagination page={auditCurrent} pageSize={PAGE_SIZE} total={auditTotal} onChange={setAuditPage} />
            )
          }
        />
      </Panel>
    </>
  )
}
