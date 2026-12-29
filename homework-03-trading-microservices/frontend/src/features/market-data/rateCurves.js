// Discount and forward curves built by market-data-service-v2 (CURVE events, monthly grid)

// source curve -> readable label shown in curve selects and tables
export const RATE_SOURCE_LABELS = {
  USD_TREASURY: 'USD Treasury (Term 1M–30Y)',
  USD_SOFR: 'USD SOFR (1D Overnight)',
  EUR_YIELD: 'EUR Government (Term 3M–30Y)',
  EUR_ESTR: 'EUR €STR (1D Overnight)',
}

export const IRS_DIRECTION_LABELS = {
  PAY_FIXED: 'Pay fixed / receive floating',
  RECEIVE_FIXED: 'Receive fixed / pay floating',
}

export const IRS_FREQUENCY_LABELS = {
  1: 'Annual',
  2: 'Semi-annual',
  4: 'Quarterly',
  12: 'Monthly',
}

export const DEFAULT_IRS_CURVES = {
  USD: { discount: 'USD_TREASURY_DISCOUNT', forward: 'USD_TREASURY_FORWARD' },
  EUR: { discount: 'EUR_YIELD_DISCOUNT', forward: 'EUR_YIELD_FORWARD' },
}

// Tenors shown in tables and charts, in months
const GRID_MONTHS = [1, 3, 6, 12, 24, 36, 48, 60, 72, 84, 96, 108, 120, 180, 240, 360]

export const formatMonths = (months) => (months < 12 ? `${months}M` : `${months / 12}Y`)

export const sourceFromCurveName = (name) => name?.replace(/_(DISCOUNT|FORWARD)$/, '')

export const curveLabel = (curve, name) => {
  if (!curve && !name) return null
  const source = curve?.source_curve ?? sourceFromCurveName(name)
  return RATE_SOURCE_LABELS[source] ?? source ?? name
}

export function formatCurvesAsOf(curvesAsOf, discountCurve, forwardCurve) {
  if (!curvesAsOf || typeof curvesAsOf !== 'object') return null
  const ordered = [discountCurve && curvesAsOf[discountCurve], forwardCurve && curvesAsOf[forwardCurve]].filter(Boolean)
  const unique = [...new Set(ordered.length ? ordered : Object.values(curvesAsOf).filter(Boolean))]
  return unique.length ? unique.join(' / ') : null
}

// Simple annualized forward rate for the coupon period [month - periodMonths, month] on the forward curve's DFs
function periodForwardRate(forward, month, periodMonths) {
  if (!forward) return null
  if (periodMonths <= 1 || !forward.discount_factors) return forward.rates?.[month - 1] ?? null
  if (month < periodMonths) return null
  const dfEnd = forward.discount_factors[month - 1]
  if (dfEnd == null || dfEnd <= 0) return null
  const startMonth = month - periodMonths
  const dfStart = startMonth === 0 ? 1.0 : forward.discount_factors[startMonth - 1]
  if (dfStart == null) return null
  return (dfStart / dfEnd - 1) * (12 / periodMonths)
}

// Grid rows combining discount (zero rate + DF) and forward (period forward rate) up to maxMonths
export function rateCurveRows(discount, forward, maxMonths = 360, periodMonths = 1) {
  const length = Math.max(discount?.rates.length ?? 0, forward?.rates.length ?? 0)
  return GRID_MONTHS
    .filter((month) => month >= periodMonths && month <= Math.min(length, maxMonths))
    .map((month) => ({
      tenor: formatMonths(month),
      discount_factor: discount?.rates[month - 1] ?? null,
      zero_rate: discount?.zero_rates[month - 1] ?? null,
      forward_rate: periodForwardRate(forward, month, periodMonths),
    }))
}
