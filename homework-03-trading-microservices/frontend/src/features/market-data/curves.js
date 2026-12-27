// Helpers for bond yield curves published by market-data-service-v2 (GET /curves and CURVE_POINT SSE events)

export const DEFAULT_BOND_TENOR = '1Y'

// Official yield-curve sources and their supported currencies (short-rate-only sources like NBP are excluded)
const YIELD_CURVE_SPECS = {
  ECB: { EUR: 'EUR_YIELD' },
  FRED: { USD: 'USD_TREASURY' },
}

const TENOR_UNITS = { D: 1 / 365, W: 1 / 52, M: 1 / 12, Y: 1 }

export function tenorToYears(tenor) {
  const match = /^(\d+)([DWMY])$/i.exec(String(tenor ?? '').trim())
  if (!match) return Number.POSITIVE_INFINITY
  return Number(match[1]) * (TENOR_UNITS[match[2].toUpperCase()] ?? Number.POSITIVE_INFINITY)
}

const isYieldCurvePoint = (point) => {
  const expected = YIELD_CURVE_SPECS[point.provider]?.[point.currency]
  if (expected) return point.curve_name === expected
  return point.tenor !== '1D'
}

export function getYieldCurvePoints(curves, source, currency) {
  return Object.values(curves ?? {})
    .filter((p) => p.provider === source && p.currency === currency && isYieldCurvePoint(p))
    .sort((a, b) => tenorToYears(a.tenor) - tenorToYears(b.tenor))
}

export function getSupportedCurrencies(source, curves) {
  const known = Object.keys(YIELD_CURVE_SPECS[source] ?? {})
  const live = Object.values(curves ?? {})
    .filter((p) => p.provider === source && isYieldCurvePoint(p))
    .map((p) => p.currency)
  return [...new Set([...known, ...live])].sort()
}

// Sources reported by GET /curves that provide multi-tenor yield curves (excludes short-rate-only sources like NBP)
export function getYieldCurveSources(sources) {
  if (!sources) return null
  return Object.entries(sources)
    .filter(([name, info]) => Boolean(info?.health?.YIELD_CURVE || YIELD_CURVE_SPECS[name]))
    .map(([name, info]) => ({ source: name, enabled: Boolean(info.enabled) }))
    .sort((a, b) => a.source.localeCompare(b.source))
}

export function validateBondCurve(source, currency, sources, curves) {
  if (!sources) return 'Market data service unavailable – curve sources cannot be verified.'
  const info = sources[source]
  if (!info || (!info.health?.YIELD_CURVE && !YIELD_CURVE_SPECS[source])) {
    return `Source ${source} does not provide yield curves.`
  }
  if (!info.enabled) {
    return `Source ${source} is disabled (missing API key).`
  }
  const supported = getSupportedCurrencies(source, curves)
  if (!supported.includes(currency)) {
    return supported.length
      ? `Currency ${currency} is not supported by ${source}. Supported: ${supported.join(', ')}.`
      : `Currency ${currency} is not supported by ${source}.`
  }
  return null
}
