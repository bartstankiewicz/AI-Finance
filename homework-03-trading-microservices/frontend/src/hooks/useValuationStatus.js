import { useCallback } from 'react'
import { getProviders } from '../api/marketData.js'
import { useMarketStream } from '../context/MarketDataContext.jsx'
import usePolling from './usePolling.js'

const PROVIDERS_POLL_MS = 30_000 // session open / close changes rarely; same period as the Market Data page
const FEED_DOWN = ['STALE', 'RECONNECTING']

// statusOf(valuation, valuationStreamStatus) -> 'SETTLED' | 'STALE' | 'MARKET CLOSED' | 'LIVE'
// Pricing revalues a trade only when its market data changes, so an old valuation is not stale by itself:
// STALE = the valuation or market data stream is down, MARKET CLOSED = the source's exchange is shut (from /providers)
export default function useValuationStatus() {
  const providers = usePolling(getProviders, PROVIDERS_POLL_MS)
  const { status: marketStatus } = useMarketStream()
  const data = providers.data

  return useCallback(
    (valuation, streamStatus) => {
      if (valuation.valuation_status !== 'LIVE') return valuation.valuation_status
      if (FEED_DOWN.includes(streamStatus) || FEED_DOWN.includes(marketStatus)) return 'STALE'
      const provider = data?.find((entry) => entry.source === valuation.market_data_source && entry.enabled)
      const closed =
        provider?.closed_asset_classes?.includes(valuation.asset_class) ||
        provider?.market_closed?.includes(`${valuation.asset_class}:${valuation.symbol}`)
      return closed ? 'MARKET CLOSED' : 'LIVE'
    },
    [data, marketStatus],
  )
}
