import { getJson } from './http.js'

const BASE = '/api/trade-action'

export const getQueueStatus = () => getJson(`${BASE}/queue/status`)

export const getStats = () => getJson(`${BASE}/stats`)

// { client_request_id, trade_id, outcome, message, finished_at }; 404 = still queued
export const getActionOutcome = (clientRequestId) =>
  getJson(`${BASE}/trade-actions/${encodeURIComponent(clientRequestId)}`)
