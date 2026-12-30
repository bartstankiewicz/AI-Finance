import ColumnSettings from '../../components/ColumnSettings.jsx'
import DataTable from '../../components/DataTable.jsx'
import QueryNotice from '../../components/QueryNotice.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import StreamNotice from '../../components/StreamNotice.jsx'
import StreamStatusBadge from '../../components/StreamStatusBadge.jsx'
import { NoMatches } from '../../components/TableFilters.jsx'
import useColumnLayout from '../../hooks/useColumnLayout.js'
import usePolling from '../../hooks/usePolling.js'
import useTableView from '../../hooks/useTableView.js'
import { getBooksSummary } from '../../api/blotter.js'
import { getBookMetrics } from '../../api/pricing.js'
import { formatAlpha, formatNumber, shortId } from '../../utils/format.js'
import { useBlotterSessions } from './BlotterSessions.jsx'
import { formatPnl } from './formatPnl.jsx'
import useLiveValuations from './useLiveValuations.js'
import './BlotterPage.scss'

const BOOKS_POLL_MS = 5000
// Half of TICK_INTERVAL - book metrics change once per tick round
const BOOK_METRICS_POLL_MS = 5000
const STORAGE_KEY = 'blotter.books'
const DEFAULT_COLUMNS = ['name', 'expected_asset_class', 'is_active', 'active_trades', 'realized_pnl', 'unrealized_pnl', 'total_pnl', 'alpha', 'beta', 'trades']
const DEFAULT_PINNED = ['name']

// Book unrealized PnL is live once every active trade of the book has a streamed valuation;
// until then (first seconds after opening) the DB aggregate from /books/summary is shown.
function withLiveBookPnl(books, liveByTrade) {
  const live = {}
  for (const v of Object.values(liveByTrade)) {
    const agg = (live[v.book_id] ??= { count: 0, unrealized: 0 })
    agg.count += 1
    agg.unrealized += v.unrealized_pnl
  }
  return books.map((book) => {
    const agg = live[book.book_id]
    const isLive = Boolean(agg) && agg.count >= book.active_trades
    const unrealized = isLive ? agg.unrealized : book.unrealized_pnl
    return { ...book, unrealized_pnl: unrealized, total_pnl: book.realized_pnl + unrealized }
  })
}

// alpha/beta stay null until pricing-service fills the rolling window for the book
function withBookMetrics(books, metrics) {
  const byBook = Object.fromEntries((metrics ?? []).map((m) => [m.book_id, m]))
  return books.map((book) => ({ ...book, alpha: byBook[book.book_id]?.alpha ?? null, beta: byBook[book.book_id]?.beta ?? null }))
}

// Trades are browsed in micro-session windows (TradesWindow) - one per book or for all books
export default function BlotterPage() {
  const { byTrade, status: streamStatus, lastEventAt } = useLiveValuations()
  const books = usePolling(getBooksSummary, BOOKS_POLL_MS)
  const metrics = usePolling(getBookMetrics, BOOK_METRICS_POLL_MS)
  const { sessions, blocked, openSession } = useBlotterSessions()

  const bookRows = withBookMetrics(withLiveBookPnl(books.data ?? [], byTrade), metrics.data?.book_metrics)
  const metricsCell = metrics.error ? 'is-stale' : undefined
  const openScopes = new Set(sessions.map((s) => s.bookId))

  // Silence is expected when nothing is open, so STALE only counts while there are active trades to value
  const hasActiveTrades = bookRows.some((book) => book.active_trades > 0)
  const status = streamStatus === 'STALE' && !hasActiveTrades ? 'CONNECTED' : streamStatus
  const isLive = status === 'CONNECTED' || status === 'CONNECTING'
  const liveCell = isLive ? undefined : 'is-stale'

  const bookColumns = [
    { key: 'name', label: 'Book', sortable: true, filter: 'text' },
    { key: 'book_id', label: 'Book ID', format: shortId, sortable: true },
    { key: 'expected_asset_class', label: 'Asset Class', sortable: true, filter: 'text' },
    {
      key: 'is_active',
      label: 'Status',
      sortable: true,
      filter: 'prefix',
      value: (row) => (row.is_active ? 'ACTIVE' : 'INACTIVE'),
      format: (v) => <StatusBadge status={v ? 'UP' : 'DOWN'}>{v ? 'ACTIVE' : 'INACTIVE'}</StatusBadge>,
    },
    { key: 'active_trades', label: 'Active Trades', sortable: true, numeric: true },
    { key: 'realized_pnl', label: 'Realized PnL', format: formatPnl, sortable: true, numeric: true },
    { key: 'unrealized_pnl', label: 'Unrealized PnL', format: formatPnl, className: liveCell, sortable: true, numeric: true },
    { key: 'total_pnl', label: 'Total PnL', format: formatPnl, className: liveCell, sortable: true, numeric: true },
    { key: 'alpha', label: 'Alpha', format: formatAlpha, className: metricsCell, sortable: true, numeric: true },
    { key: 'beta', label: 'Beta', format: (v) => formatNumber(v, 3), className: metricsCell, sortable: true, numeric: true },
    { key: 'currency', label: 'Ccy', sortable: true },
    {
      key: 'trades',
      label: 'Trades',
      render: (row) => (
        <button
          className={openScopes.has(row.book_id) ? 'btn btn--primary' : 'btn'}
          title={openScopes.has(row.book_id) ? 'Focus the open trades window' : 'Open trades in a new window'}
          onClick={() => openSession(row.book_id)}
        >
          Trades
        </button>
      ),
    },
  ]

  const layout = useColumnLayout(STORAGE_KEY, bookColumns, DEFAULT_COLUMNS, DEFAULT_PINNED)
  const view = useTableView(STORAGE_KEY, layout.columns, bookRows)
  const hasFilters = Object.values(view.filters).some(Boolean)

  return (
    <>
      <StreamNotice
        name="Live valuation stream"
        status={status}
        lastEventAt={lastEventAt}
        impact="PnL is NOT updating – highlighted values are the last known ones"
      />

      <section className="section">
        <div className="blotter-toolbar">
          <h2>
            Books
            <StreamStatusBadge status={status} />
          </h2>
          <button className={openScopes.has('') ? 'btn btn--primary' : 'btn'} onClick={() => openSession('')}>
            All trades
          </button>
        </div>
        {blocked && <p className="error">Popup blocked – allow popups for this site to open trade windows.</p>}
        <div className="blotter-toolbar blotter-toolbar--filters">
          <ColumnSettings layout={layout} />
        </div>
        <QueryNotice what="books" service="Blotter Service" error={books.error} updatedAt={books.updatedAt} />
        <QueryNotice what="book alpha/beta" service="Pricing Service" error={metrics.error} updatedAt={metrics.updatedAt} />
        <DataTable
          columns={layout.columns}
          rows={view.rows}
          rowKey="book_id"
          sort={view.sort}
          onSortChange={view.setSort}
          filters={view.filters}
          onFilterChange={view.setFilter}
          onMoveColumn={layout.move}
          loading={books.loading}
          emptyMessage={
            books.error ? 'Books unavailable'
              : hasFilters && bookRows.length > 0 ? <NoMatches onClear={() => view.setFilters({})} />
                : 'No books yet. Create one in the Books view.'
          }
        />
      </section>
    </>
  )
}
