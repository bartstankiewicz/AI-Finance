import { useEffect, useMemo, useState } from 'react'
import { requestMarketDataQuotes } from '../../api/tradeGeneration.js'
import { tickKey, useMarketData } from '../../context/MarketDataContext.jsx'
import { parseTimestamp } from '../../utils/format.js'
import { supportsAssetClass } from './validateTicket.js'

// Same rule as QUOTE_LIVE_AFTER in trade-generation-service (= market-data MARKET_CLOSED_AFTER)
export const QUOTE_LIVE_AFTER_MS = 15 * 60_000
// LIVE -> STALE also happens without new ticks
const NOW_REFRESH_MS = 5_000

const describeError = (err) =>
  err.kind === 'unavailable' ? 'Trade Generation Service is down or not responding.' : err.message

// Quotes of one instrument from every ticket provider. "Get Quotes" sends one request to trade-generation-service,
// which probes market-data-service (without modifying the Market Data watchlist); ticks arrive over the shared SSE stream.
export default function useTicketQuotes(assetClass, symbol, sources, providers) {
  const { latest } = useMarketData()
  const [checks, setChecks] = useState({}) // tickKey -> { status: 'CHECKING' | 'WAITING' | 'ERROR', error? }
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), NOW_REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  const usable = (source) => {
    const provider = providers?.find((p) => p.source === source)
    return !providers || supportsAssetClass(provider, assetClass)
  }

  const rows = useMemo(() => {
    if (!assetClass || !symbol) return []
    return sources.map((source) => {
      const base = { source, asset_class: assetClass, symbol }
      const provider = providers?.find((p) => p.source === source)
      if (providers && !provider?.enabled) return { ...base, status: 'DISABLED', error: 'API key is not set' }
      if (!usable(source)) return { ...base, status: 'UNSUPPORTED', error: `Does not quote ${assetClass}` }

      const key = tickKey(base)
      const check = checks[key]
      if (check?.status === 'ERROR') return { ...base, ...check }
      const tick = latest[key]
      if (!tick) {
        const waiting = check?.status ?? 'NO_QUOTE'
        return { ...base, status: waiting, error: waiting === 'NO_QUOTE' ? 'Press Get Quotes' : null }
      }
      const age = now - parseTimestamp(tick.timestamp)
      // Exchange hours from the scheduler also mark a fresh closing quote as STALE; the quoted symbol need not be subscribed
      const closed = (provider?.closed_asset_classes?.includes(assetClass) || provider?.market_closed?.includes(`${assetClass}:${symbol}`)) ?? false
      const stale = closed || age > QUOTE_LIVE_AFTER_MS
      return {
        ...base,
        status: stale ? 'STALE' : 'LIVE',
        error: closed ? 'Market is closed' : stale ? 'Quote is delayed' : null,
        spot: tick.spot,
        currency: tick.currency,
        timestamp: tick.timestamp,
      }
    })
  }, [assetClass, symbol, sources, providers, checks, latest, now])

  const fetchQuotes = async () => {
    const targets = sources.filter(usable)
    setLoading(true)
    setError(null)
    setChecks((prev) => ({
      ...prev,
      ...Object.fromEntries(targets.map((source) => [tickKey({ source, asset_class: assetClass, symbol }), { status: 'CHECKING' }])),
    }))
    try {
      const results = await requestMarketDataQuotes(assetClass, symbol)
      setChecks((prev) => {
        const next = { ...prev }
        for (const res of results) {
          const key = tickKey({ source: res.source, asset_class: assetClass, symbol })
          next[key] = res.status === 'OK' ? { status: 'WAITING' } : { status: 'ERROR', error: res.error }
        }
        return next
      })
    } catch (err) {
      setError(describeError(err))
      setChecks((prev) => {
        const next = { ...prev }
        for (const source of targets) delete next[tickKey({ source, asset_class: assetClass, symbol })]
        return next
      })
    } finally {
      setLoading(false)
    }
  }

  return { rows, loading, error, fetchQuotes }
}
