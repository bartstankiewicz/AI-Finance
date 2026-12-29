import { useEffect, useState } from 'react'
import { getActionOutcome } from '../../api/tradeAction.js'

// trade-action worker takes a queued action within ~1 s (queue get timeout)
const OUTCOME_POLL_MS = 1000
const OUTCOME_GIVE_UP_MS = 30_000
const MAX_TICKETS = 20

// Tickets submitted in this page session (newest first) + polling of the worker outcome of pending ones
export default function useTradeTickets() {
  const [tickets, setTickets] = useState([])
  const [round, setRound] = useState(0)
  const pendingIds = tickets.filter((t) => !t.outcome).map((t) => t.client_request_id).join(',')

  useEffect(() => {
    if (!pendingIds) return undefined
    let cancelled = false
    const timer = setTimeout(async () => {
      const ids = pendingIds.split(',')
      // 404 = still queued; other errors are retried until OUTCOME_GIVE_UP_MS
      const results = await Promise.all(ids.map((id) => getActionOutcome(id).catch(() => null)))
      if (cancelled) return
      const byId = Object.fromEntries(ids.map((id, i) => [id, results[i]]))
      setTickets((prev) => prev.map((ticket) => {
        if (!(ticket.client_request_id in byId)) return ticket
        const result = byId[ticket.client_request_id]
        if (result) return { ...ticket, ...result }
        if (Date.now() - ticket.submittedAt > OUTCOME_GIVE_UP_MS) {
          return { ...ticket, outcome: 'UNKNOWN', message: 'No worker result – check the blotter' }
        }
        return ticket
      }))
      setRound((n) => n + 1)
    }, OUTCOME_POLL_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [pendingIds, round])

  const add = (ticket) =>
    setTickets((prev) => [{ ...ticket, submittedAt: Date.now() }, ...prev].slice(0, MAX_TICKETS))

  return { tickets, add }
}
