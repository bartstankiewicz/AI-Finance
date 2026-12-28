import { getJson } from './http.js'

const BASE = '/api/pricing'

export const getTradeValuations = (tradeId, limit = 20) =>
  getJson(`${BASE}/valuations/${encodeURIComponent(tradeId)}?limit=${limit}`).then((res) => res.valuations)

// Newest persisted valuation (pushed to DB in batches, so it can lag the stream by a few seconds)
export const getLatestValuation = () => getJson(`${BASE}/valuations?limit=1`).then((res) => res.valuations[0] ?? null)

export const openValuationStream = () => new EventSource(`${BASE}/valuation-stream`)

// { benchmark_symbol, book_metrics: [{ book_id, alpha, beta, observations, updated_at }] }
export const getBookMetrics = () => getJson(`${BASE}/book-metrics`)

// { par_rate, pv_fixed_leg, pv_floating_leg, annuity, npv, curves_as_of, ... } of a new swap; no fixed_rate = at par;
// 404 = a curve has no data yet
export const getIrsQuote = (params) => getJson(`${BASE}/irs/quote?${new URLSearchParams(params)}`)

// ~3x the 30 s HEARTBEAT of /valuation-stream: the connection is alive even when no trade is revalued
export const VALUATION_STREAM_STALE_AFTER_MS = 90_000
