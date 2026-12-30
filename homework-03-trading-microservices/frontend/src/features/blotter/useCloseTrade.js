import { useCallback, useEffect, useRef, useState } from 'react'
import { getActionOutcome } from '../../api/tradeAction.js'
import { closeTrade } from '../../api/tradeGeneration.js'

// trade-action worker takes a queued action within ~1 s (queue get timeout)
const OUTCOME_POLL_MS = 1000
const OUTCOME_GIVE_UP_MS = 30_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Manual close of active trades: { closes: { [trade_id]: { pending, error } }, close(tradeId) }
// onClosed runs once the worker has closed the trade (the blotter list is reloaded there)
export default function useCloseTrade(onClosed) {
  const [closes, setCloses] = useState({})
  const alive = useRef(true)
  const onClosedRef = useRef(onClosed)
  onClosedRef.current = onClosed

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const close = useCallback(async (tradeId) => {
    const set = (state) => alive.current && setCloses((prev) => {
      const { [tradeId]: _, ...rest } = prev
      return state ? { ...rest, [tradeId]: state } : rest
    })
    set({ pending: true })
    try {
      const { client_request_id: requestId } = await closeTrade(tradeId)
      const giveUpAt = Date.now() + OUTCOME_GIVE_UP_MS
      while (alive.current) {
        await sleep(OUTCOME_POLL_MS)
        // 404 = still queued; other errors are retried until the give-up time
        const result = await getActionOutcome(requestId).catch(() => null)
        if (result) {
          if (result.outcome === 'CLOSED') {
            set(null)
            onClosedRef.current()
          } else {
            set({ error: result.message || result.outcome })
          }
          return
        }
        if (Date.now() > giveUpAt) {
          set({ error: 'No worker result – check the blotter' })
          return
        }
      }
    } catch (err) {
      set({ error: err.message })
    }
  }, [])

  return { closes, close }
}
