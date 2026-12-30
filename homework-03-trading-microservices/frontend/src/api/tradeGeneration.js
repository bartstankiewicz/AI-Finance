import { getJson, postJson } from './http.js'

const BASE = '/api/trade-generation'
// Three sequential provider probes behind market-data's 7.5 s API throttle
const QUOTES_TIMEOUT_MS = 135_000

export const getGeneratorStatus = () => getJson(`${BASE}/status`)

export const startGenerator = () => postJson(`${BASE}/start`)

export const stopGenerator = () => postJson(`${BASE}/stop`)

export const generateOnce = () => postJson(`${BASE}/generate-once`)

export const getGeneratorConfigs = () => getJson(`${BASE}/configs`)

// Empty / null fields are left unchanged by the backend
export const updateGeneratorConfigs = (configs) => postJson(`${BASE}/configs`, configs)

export const openGeneratedActionsStream = () => new EventSource(`${BASE}/actions/stream`)

// { asset_classes, sides, currencies, providers } accepted by POST /trade-tickets
export const getTicketOptions = () => getJson(`${BASE}/trade-tickets/options`)

// 202 { client_request_id, trade_price, price_timestamp, ... } = validated and pushed to trade-action; 400 rejected, 503 dependency unavailable
export const submitTradeTicket = (ticket) => postJson(`${BASE}/trade-tickets`, ticket)

// 202 { client_request_id, trade_id, close_reason, closed_at } = CLOSE_TRADE pushed (pricing settles at the market price); 400 not an ACTIVE trade, 503 dependency unavailable
export const closeTrade = (tradeId) => postJson(`${BASE}/trades/${encodeURIComponent(tradeId)}/close`)

// [{ source, status: OK | ERROR, error }] - triggers one-shot market-data probes (no watchlist change); ticks arrive over SSE
export const requestMarketDataQuotes = (assetClass, symbol) =>
  postJson(`${BASE}/market-data/quotes`, { asset_class: assetClass, symbol }, { timeoutMs: QUOTES_TIMEOUT_MS })
    .then((res) => res.results)
