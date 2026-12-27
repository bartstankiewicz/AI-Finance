import { useMemo, useState } from 'react'
import { refreshCurves } from '../../api/marketData.js'
import { useCurves } from '../../context/MarketDataContext.jsx'
import {
  DEFAULT_BOND_TENOR,
  getSupportedCurrencies,
  getYieldCurvePoints,
  getYieldCurveSources,
  tenorToYears,
} from '../market-data/curves.js'
import { interpolateRate } from './validateTicket.js'

const describeError = (err) =>
  err.kind === 'unavailable' ? 'Market Data Service is down or not responding.' : err.message

// Bond yield-curve quotes for the selected currency at the bond's maturity (1Y until a maturity is entered, like Market Data view).
export default function useBondTicketQuotes(enabled, currency, maturityYears) {
  const { curves, sources, error: curvesError, reloadCurves } = useCurves()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const curveSources = useMemo(() => getYieldCurveSources(sources), [sources])
  const maturity = Number(maturityYears)
  const validMaturity = maturityYears !== '' && maturityYears != null && Number.isInteger(maturity) && maturity > 0
  const tenor = validMaturity ? `${maturity}Y` : DEFAULT_BOND_TENOR
  const years = tenorToYears(tenor)

  const rows = useMemo(() => {
    if (!enabled || !currency || !curveSources) return []
    return curveSources
      .filter(({ source }) => getSupportedCurrencies(source, curves).includes(currency))
      .map(({ source, enabled: sourceEnabled }) => {
        const points = getYieldCurvePoints(curves, source, currency)
        const curve = points.map((p) => ({ years: tenorToYears(p.tenor), rate: p.rate }))
        // One yield per cash-flow year; tenors missing on the curve are interpolated
        const yields = Array.from({ length: years }, (_, i) => interpolateRate(curve, i + 1))
        const covered = points.length > 0 && !yields.includes(null)
        const latest = points.reduce((a, b) => ((b.received_at ?? '') > (a?.received_at ?? '') ? b : a), null)
        const status = !sourceEnabled ? 'DISABLED' : covered ? 'LIVE' : 'NO_QUOTE'
        const note = !sourceEnabled
          ? 'API key is not set'
          : covered
            ? (points.some((p) => p.tenor === tenor) ? null : `${tenor} interpolated`)
            : points.length
              ? `Curve does not cover ${tenor}`
              : 'No curve data yet – press Refresh Curves'

        return {
          source,
          currency,
          curve_name: latest?.curve_name ?? null,
          maturity_years: years,
          yields: covered ? yields : null,
          yield: covered ? yields[yields.length - 1] : null,
          as_of_date: latest?.as_of_date ?? null,
          timestamp: latest?.received_at ?? null,
          status,
          error: note,
        }
      })
  }, [enabled, currency, curveSources, curves, tenor, years])

  const refreshQuotes = async () => {
    setLoading(true)
    setError(null)
    try {
      await refreshCurves()
      await reloadCurves()
    } catch (err) {
      setError(describeError(err))
    } finally {
      setLoading(false)
    }
  }

  return {
    rows,
    curveSources,
    loading,
    error: error ?? (curvesError ? describeError(curvesError) : null),
    refreshQuotes,
  }
}
