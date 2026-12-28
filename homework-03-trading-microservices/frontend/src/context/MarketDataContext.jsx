import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import useSseStream from '../hooks/useSseStream.js'
import usePersistentState from '../hooks/usePersistentState.js'
import { getCurves, getHistory, getSnapshot, openStream, putWatchlist } from '../api/marketData.js'

const HISTORY_LENGTH = 500
const STALE_AFTER_MS = 90_000 // ~3x HEARTBEAT_INTERVAL of market-data-service-v2; real ticks can be hours apart
const NON_TICK_EVENTS = ['CURVE', 'CURVE_POINT', 'HEARTBEAT']
const RECEIVED_STORAGE_KEY = 'marketData.received'
// Watchlists saved in localStorage before the FOREX -> FX rename would fail backend validation and show a duplicate tab
const LEGACY_ASSET_CLASSES = { FOREX: 'FX' }

const loadCounted = () => JSON.parse(sessionStorage.getItem(RECEIVED_STORAGE_KEY) ?? '{}')

// Separate contexts: data changes per tick batch, stream status, watchlist and curves rarely - consumers re-render only for what they read
const MarketDataContext = createContext(null)
const MarketStreamContext = createContext(null)
const WatchlistContext = createContext(null)
const CurvesContext = createContext(null)

// What a chart plots: spot price, or yield for bonds (no spot); undefined = nothing to plot (options)
export const plotValue = (tick) => tick?.spot ?? tick?.yield

// Instrument id: the same symbol from two providers is two different quotes (same format as /market-data/history keys)
export const tickKey = (item) => `${item.source}:${item.asset_class}:${item.symbol}`

// Bond curve id: one yield curve per (source, currency), e.g. 'ECB:EUR', 'FRED:USD'
export const curveKey = (item) => `${item.source}:${item.currency}`
export const curveChartId = (item) => `CURVE:${item.source}:${item.currency}`
export const isCurveChartId = (id) => typeof id === 'string' && id.startsWith('CURVE:')
export const parseCurveChartId = (id) => {
  const [, source, currency] = id.split(':')
  return { source, currency }
}

const normalizeWatchlist = (items) => {
  const seen = new Set()
  const result = []
  for (const item of items) {
    const assetClass = LEGACY_ASSET_CLASSES[item.asset_class] ?? item.asset_class
    const normalized = assetClass === item.asset_class ? item : { ...item, asset_class: assetClass }
    const key = tickKey(normalized)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)
  }
  return result
}

// seq = backend event_id: unique and increasing, also across service restarts
// time = when the quote was polled: provider timestamps stay at the last trade (e.g. 21:00 UTC close) while the market is shut
const toPoint = (tick) => ({
  seq: tick.event_id,
  time: (tick.received_at ?? tick.timestamp).slice(11, 19),
  price: plotValue(tick),
})

// DB history and live ticks overlap (stream replays last ticks), so merge by seq
const mergePoints = (series, points) => {
  const bySeq = new Map([...series, ...points].map((p) => [p.seq, p]))
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-HISTORY_LENGTH)
}

// pointsByKey: { tickKey: [point, ...] }
const mergeHistory = (history, pointsByKey) => {
  const next = { ...history }
  for (const [key, points] of Object.entries(pointsByKey)) {
    next[key] = mergePoints(history[key] ?? [], points)
  }
  return next
}

// Lives above the pages (in App), so the stream, price history and watchlist survive page switches
export function MarketDataProvider({ children }) {
  const [latest, setLatest] = useState({})   // tickKey -> last tick
  const [history, setHistory] = useState({}) // tickKey -> [{ seq, time, price }, ...]
  // tickKey -> { count, seq }: ticks received over the stream in this tab (survives refresh); seq skips ticks the stream replays
  const [counted, setCounted] = useState(loadCounted)
  // Like the blotter watchlist the browser owns it (no users); localStorage so it is shared by tabs and survives restarts
  const [rawWatchlist, setStoredWatchlist] = usePersistentState('marketData.watchlist', [], localStorage)
  const watchlist = useMemo(() => normalizeWatchlist(rawWatchlist), [rawWatchlist])
  const [watchlistError, setWatchlistError] = useState(null)
  const watchlistRef = useRef(watchlist)
  watchlistRef.current = watchlist

  // Bond yield curves: { 'CURVE_NAME:TENOR': CURVE_POINT }, updated from GET /curves and live CURVE_POINT SSE events
  const [curves, setCurves] = useState({})
  // Discount / forward curves built by market-data: { curve_name: CURVE event }
  const [rateCurves, setRateCurves] = useState({})
  const [curveSources, setCurveSources] = useState(null)
  const [curvesError, setCurvesError] = useState(null)
  const [bondWatchlist, setBondWatchlist] = usePersistentState('marketData.bondWatchlist', [], localStorage)

  const loadCurves = useCallback(
    () =>
      getCurves()
        .then(({ curves: nextCurves, derived, sources }) => {
          setCurves((prev) => ({ ...prev, ...nextCurves }))
          setRateCurves((prev) => ({ ...prev, ...derived }))
          setCurveSources(sources)
          setCurvesError(null)
        })
        .catch((err) => {
          setCurvesError(err)
          console.error('curves failed', err)
        }),
    [],
  )

  useEffect(() => {
    getSnapshot()
      .then((quotes) => setLatest((prev) => ({ ...Object.fromEntries(quotes.map((tick) => [tickKey(tick), tick])), ...prev })))
      .catch((err) => console.error('snapshot failed', err))
    loadCurves()
  }, [loadCurves])

  const loadHistory = () =>
    getHistory(HISTORY_LENGTH)
      .then((stored) => {
        const points = Object.fromEntries(Object.entries(stored).map(([key, ticks]) => [key, ticks.map(toPoint)]))
        setHistory((prev) => mergeHistory(prev, points))
      })
      .catch((err) => console.error('history failed', err))

  // The service keeps the watchlist only in memory and polls only what is on it; resolves to true when the change is kept
  const saveWatchlist = (next) =>
    putWatchlist(next)
      .then((saved) => {
        setStoredWatchlist(saved)
        setWatchlistError(null)
        return true
      })
      .catch((err) => {
        // Service down: keep the change locally, it is resent on reconnect; rejected input is not kept
        const kept = err.kind === 'unavailable'
        if (kept) setStoredWatchlist(next)
        setWatchlistError(err)
        return kept
      })

  const { status, lastEventAt } = useSseStream(openStream, {
    staleAfterMs: STALE_AFTER_MS,
    // Also fires after an automatic reconnect (e.g. service restart) - refill what we missed and resend the watchlist
    onOpen: () => {
      loadHistory()
      loadCurves()
      saveWatchlist(watchlistRef.current)
    },
    onEvents: (events) => {
      const curvePoints = events.filter((e) => e.event_type === 'CURVE_POINT')
      if (curvePoints.length > 0) {
        setCurves((prev) => ({
          ...prev,
          ...Object.fromEntries(curvePoints.map((p) => [`${p.curve_name}:${p.tenor}`, p])),
        }))
      }

      // source_curve marks v2 discount / forward curves (the v1 simulator's CURVE events have none)
      const derivedCurves = events.filter((e) => e.event_type === 'CURVE' && e.source_curve)
      if (derivedCurves.length > 0) {
        setRateCurves((prev) => ({ ...prev, ...Object.fromEntries(derivedCurves.map((c) => [c.curve_name, c])) }))
      }

      const ticks = events.filter((e) => !NON_TICK_EVENTS.includes(e.event_type))
      if (ticks.length === 0) return

      const points = {}
      for (const tick of ticks) {
        if (plotValue(tick) !== undefined) (points[tickKey(tick)] ??= []).push(toPoint(tick))
      }
      setLatest((prev) => ({ ...prev, ...Object.fromEntries(ticks.map((t) => [tickKey(t), t])) }))
      setHistory((prev) => mergeHistory(prev, points))
      setCounted((prev) => {
        const next = { ...prev }
        for (const tick of ticks) {
          const key = tickKey(tick)
          const last = next[key]
          if (last && tick.event_id != null && tick.event_id <= last.seq) continue
          next[key] = { count: (last?.count ?? 0) + 1, seq: tick.event_id ?? last?.seq }
        }
        return next
      })
    },
  })

  useEffect(() => {
    sessionStorage.setItem(RECEIVED_STORAGE_KEY, JSON.stringify(counted))
  }, [counted])

  const received = useMemo(
    () => Object.fromEntries(Object.entries(counted).map(([key, { count }]) => [key, count])),
    [counted],
  )

  const data = useMemo(() => ({ latest, history, received }), [latest, history, received])
  const stream = useMemo(() => ({ status, lastEventAt }), [status, lastEventAt])
  const watched = useMemo(
    () => ({
      watchlist,
      error: watchlistError,
      add: (item) =>
        watchlist.some((w) => tickKey(w) === tickKey(item)) ? Promise.resolve(true) : saveWatchlist([...watchlist, item]),
      remove: (item) => saveWatchlist(watchlist.filter((w) => tickKey(w) !== tickKey(item))),
    }),
    [watchlist, watchlistError],
  )
  const curveData = useMemo(
    () => ({
      curves,
      rateCurves,
      sources: curveSources,
      error: curvesError,
      bondWatchlist,
      reloadCurves: loadCurves,
      addBond: (item) =>
        setBondWatchlist((prev) => (prev.some((w) => curveKey(w) === curveKey(item)) ? prev : [...prev, item])),
      removeBond: (item) => setBondWatchlist((prev) => prev.filter((w) => curveKey(w) !== curveKey(item))),
    }),
    [curves, rateCurves, curveSources, curvesError, bondWatchlist, loadCurves, setBondWatchlist],
  )

  return (
    <MarketStreamContext.Provider value={stream}>
      <WatchlistContext.Provider value={watched}>
        <CurvesContext.Provider value={curveData}>
          <MarketDataContext.Provider value={data}>{children}</MarketDataContext.Provider>
        </CurvesContext.Provider>
      </WatchlistContext.Provider>
    </MarketStreamContext.Provider>
  )
}

// { latest, history, received } - keyed by tickKey
export const useMarketData = () => useContext(MarketDataContext)

// { status, lastEventAt }
export const useMarketStream = () => useContext(MarketStreamContext)

// { watchlist: [{ asset_class, symbol, source }], error, add(item), remove(item) }
export const useWatchlist = () => useContext(WatchlistContext)

// { curves, rateCurves, sources, error, bondWatchlist, reloadCurves, addBond, removeBond }
export const useCurves = () => useContext(CurvesContext)
