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
import { BOND_PAYMENTS_PER_YEAR, resolveBondYield } from './validateTicket.js'

const describeError = (err) =>
  err.kind === 'unavailable' ? 'Market Data Service is down or not responding.' : err.message

// Bond yield-curve quotes for the selected currency across all cash-flow periods up to maturity (1Y default preview).
export default function useBondTicketQuotes(enabled, currency, maturityYears, paymentsPerYear) {
  const { curves, sources, error: curvesError, reloadCurves } = useCurves()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const curveSources = useMemo(() => getYieldCurveSources(sources), [sources])
  const maturity = Number(maturityYears)
  const validMaturity = maturityYears !== '' && maturityYears != null && Number.isInteger(maturity) && maturity > 0
  const freq = BOND_PAYMENTS_PER_YEAR.includes(Number(paymentsPerYear)) ? Number(paymentsPerYear) : 1
  const tenor = validMaturity ? `${maturity}Y` : DEFAULT_BOND_TENOR
  const years = tenorToYears(tenor)
  const totalPeriods = years * freq

  const rows = useMemo(() => {
    if (!enabled || !currency || !curveSources) return []
    return curveSources
      .filter(({ source }) => getSupportedCurrencies(source, curves).includes(currency))
      .map(({ source, enabled: sourceEnabled }) => {
        const points = getYieldCurvePoints(curves, source, currency)
        const curve = points.map((p) => ({ years: tenorToYears(p.tenor), rate: p.rate, tenor: p.tenor }))
        // One yield per cash-flow period; interpolated inside the curve and flat-extrapolated at curve ends
        const yieldEntries = points.length
          ? Array.from({ length: totalPeriods }, (_, i) => resolveBondYield(curve, (i + 1) / freq))
          : null
        const covered = Boolean(yieldEntries?.length) && !yieldEntries.some((e) => !e || e.rate == null)
        const lastEntry = covered ? yieldEntries[yieldEntries.length - 1] : null
        const curveRange = points.length ? `${points[0].tenor}–${points[points.length - 1].tenor}` : null
        const latest = points.reduce((a, b) => ((b.received_at ?? '') > (a?.received_at ?? '') ? b : a), null)
        const status = !sourceEnabled ? 'DISABLED' : covered ? 'LIVE' : 'NO_QUOTE'
        const note = !sourceEnabled
          ? 'API key is not set'
          : covered
            ? (lastEntry.method === 'CURVE' ? null : `${tenor} ${lastEntry.method.toLowerCase()}`)
            : 'No curve data yet – press Refresh Curves'

        return {
          source,
          currency,
          curve_name: latest?.curve_name ?? null,
          curve_range: curveRange,
          maturity_years: years,
          payments_per_year: freq,
          yield_entries: covered ? yieldEntries : null,
          yields: covered ? yieldEntries.map((e) => e.rate) : null,
          yield: lastEntry?.rate ?? null,
          yield_method: lastEntry?.method ?? null,
          as_of_date: latest?.as_of_date ?? null,
          timestamp: latest?.received_at ?? null,
          status,
          error: note,
        }
      })
  }, [enabled, currency, curveSources, curves, tenor, years, freq, totalPeriods])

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
