import { useEffect, useState } from 'react'
import { refreshCurves } from '../../api/marketData.js'
import { getIrsQuote } from '../../api/pricing.js'
import { useCurves } from '../../context/MarketDataContext.jsx'

const QUOTE_DEBOUNCE_MS = 300
const NO_QUOTE = { data: null, error: null, loading: false }

const describeError = (err, service) => {
  if (err.kind === 'unavailable') return `${service} is down or not responding.`
  if (err.kind === 'not-found') return `${err.message} – press Refresh Curves.`
  return err.message
}

// Query of GET /irs/quote for the form, or null while the swap is incomplete (the server prices it on its curves)
function quoteParams(form, options) {
  const discountCurves = options?.irs_discount_curves?.[form.trade_currency]
  const forwardCurves = options?.irs_forward_curves?.[form.trade_currency]
  const maturity = Number(form.maturity_years)
  const paymentsPerYear = Number(form.payments_per_year)
  if (!discountCurves?.includes(form.discount_curve) || !forwardCurves?.includes(form.forward_curve)) return null
  if (!options.irs_maturity_years?.includes(maturity) || !options.irs_payments_per_year?.includes(paymentsPerYear)) return null
  const notional = Number(form.notional)
  const fixedPct = Number(form.fixed_rate)
  return {
    currency: form.trade_currency,
    discount_curve: form.discount_curve,
    forward_curve: form.forward_curve,
    maturity_years: maturity,
    payments_per_year: paymentsPerYear,
    direction: form.direction,
    notional: form.notional !== '' && Number.isFinite(notional) && notional > 0 ? notional : 1,
    ...(form.fixed_rate !== '' && Number.isFinite(fixedPct) && { fixed_rate: fixedPct / 100 }),
  }
}

// IRS ticket market data: discount / forward curves of market-data-service and an indicative par / leg PV quote of pricing
export default function useIrsTicket(enabled, form, options) {
  const { rateCurves, error: curvesError, reloadCurves } = useCurves()

  const params = enabled ? quoteParams(form, options) : null
  const paramsKey = params ? JSON.stringify(params) : ''
  // Re-quote when a chosen curve is republished
  const curveVersion = `${rateCurves[form.discount_curve]?.event_id}:${rateCurves[form.forward_curve]?.event_id}`
  const [quote, setQuote] = useState(NO_QUOTE)
  useEffect(() => {
    if (!paramsKey) {
      setQuote(NO_QUOTE)
      return undefined
    }
    let cancelled = false
    setQuote((prev) => ({ ...prev, loading: true }))
    const timer = setTimeout(async () => {
      try {
        const data = await getIrsQuote(JSON.parse(paramsKey))
        if (!cancelled) setQuote({ data, error: null, loading: false })
      } catch (err) {
        if (!cancelled) setQuote({ data: null, error: describeError(err, 'Pricing Service'), loading: false })
      }
    }, QUOTE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [paramsKey, curveVersion])

  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState(null)
  const refresh = async () => {
    setRefreshing(true)
    setRefreshError(null)
    try {
      await refreshCurves()
      await reloadCurves()
    } catch (err) {
      setRefreshError(describeError(err, 'Market Data Service'))
    } finally {
      setRefreshing(false)
    }
  }

  return {
    rateCurves,
    curvesError: enabled && curvesError ? describeError(curvesError, 'Market Data Service') : null,
    quote,
    refresh,
    refreshing,
    refreshError,
  }
}
