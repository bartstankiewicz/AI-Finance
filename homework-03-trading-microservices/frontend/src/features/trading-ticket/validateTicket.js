// Same rules as TradeTicketValidation in trade-generation-service (the backend re-checks everything)
export const MAX_SYMBOL_LENGTH = 32
const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9./:_-]*$/
export const BOND_MATURITY_YEARS_RANGE = [1, 50]
export const BOND_COUPON_RATE_PCT_RANGE = [0, 50]
export const BOND_PAYMENTS_PER_YEAR = [1, 2, 4, 12]
export const FUTURES_DIVIDEND_YIELD_PCT_RANGE = [0, 20]

export const PROVIDER_LABELS = {
  ALPHA_VANTAGE: 'Alpha Vantage',
  FINNHUB: 'Finnhub',
  TWELVE_DATA: 'Twelve Data',
  ECB: 'ECB',
  FRED: 'FRED',
}

export const providerLabel = (source) => PROVIDER_LABELS[source] ?? source

export const supportsAssetClass = (provider, assetClass) =>
  Boolean(provider?.enabled && provider.asset_classes?.includes(assetClass))

// Detailed period-by-period cash flow & discounting schedule for one bond unit (same formula as FixedIncomePnLService)
export function buildBondSchedule(faceValue, couponRate, yieldEntries, paymentsPerYear = 1) {
  const totalPeriods = yieldEntries.length
  const annualCoupon = faceValue * couponRate
  const periodCoupon = annualCoupon / paymentsPerYear
  let cumulativePrice = 0
  let totalCashFlow = 0

  const rows = yieldEntries.map((entry, index) => {
    const period = index + 1
    const timeYears = period / paymentsPerYear
    const yieldRate = typeof entry === 'number' ? entry : entry.rate
    const yieldMethod = typeof entry === 'object' && entry != null ? entry.method : null
    const isMaturity = period === totalPeriods
    const cashFlow = periodCoupon + (isMaturity ? faceValue : 0)
    const growthFactor = (1 + yieldRate) ** timeYears
    const discountFactor = 1 / growthFactor
    const presentValue = cashFlow * discountFactor
    cumulativePrice += presentValue
    totalCashFlow += cashFlow
    return {
      period,
      time_years: timeYears,
      yield_rate: yieldRate,
      yield_method: yieldMethod,
      cash_flow: cashFlow,
      growth_factor: growthFactor,
      discount_factor: discountFactor,
      present_value: presentValue,
      cumulative_price: cumulativePrice,
      is_maturity: isMaturity,
    }
  })

  return {
    rows,
    periodCoupon,
    annualCoupon,
    totalCashFlow,
    price: cumulativePrice,
    priceToParPct: faceValue > 0 ? (cumulativePrice / faceValue) * 100 : null,
  }
}

// Same PV formula as FixedIncomePnLService.calculate_pv; yieldRates[k-1] discounts period k at t = k / paymentsPerYear
export function calculateBondPv(faceValue, couponRate, yieldRates, paymentsPerYear = 1) {
  return buildBondSchedule(faceValue, couponRate, yieldRates, paymentsPerYear).price
}

// Expiry of a futures tenor ('3M'..'12M') opened today: same day N months later (clamped to month end), T = days / 365
// Same rule as add_months in trade-generation ticket.py
export function futuresExpiry(tenor, now = new Date()) {
  const months = parseInt(tenor, 10)
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth() + months
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const expiry = Date.UTC(year, month, Math.min(now.getUTCDate(), lastDay))
  return { expiryDate: new Date(expiry).toISOString().slice(0, 10), timeYears: (expiry - today) / 86_400_000 / 365 }
}

// Equity futures cost of carry F = S * (1 + (r - q) * T) - same formula as pricing FuturesPnLService
export const calculateFuturesPrice = (spot, riskFreeRate, dividendYield, timeYears) =>
  spot * (1 + (riskFreeRate - dividendYield) * timeYears)

// Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7) for Black-Scholes normal CDF
function erf(x) {
  const sign = x < 0 ? -1 : 1
  const absX = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * absX)
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t
  return sign * (1 - poly * Math.exp(-absX * absX))
}

const normalCdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2))

// European option Black-Scholes price per unit - same formula as pricing OptionsPnLService
export function calculateBlackScholesPrice(optionType, spot, strike, timeYears, rate, volatility, dividendYield = 0) {
  if (spot <= 0 || strike <= 0) return null
  if (timeYears <= 0) {
    const intrinsic = optionType === 'CALL' ? spot - strike : strike - spot
    return Math.max(intrinsic, 0)
  }
  if (volatility <= 0) return null
  const sqrtT = Math.sqrt(timeYears)
  const d1 = (Math.log(spot / strike) + (rate - dividendYield + 0.5 * volatility ** 2) * timeYears) / (volatility * sqrtT)
  const d2 = d1 - volatility * sqrtT
  const discountedSpot = spot * Math.exp(-dividendYield * timeYears)
  const discountedStrike = strike * Math.exp(-rate * timeYears)
  if (optionType === 'CALL') return discountedSpot * normalCdf(d1) - discountedStrike * normalCdf(d2)
  if (optionType === 'PUT') return discountedStrike * normalCdf(-d2) - discountedSpot * normalCdf(-d1)
  return null
}

export function optionMoneyness(optionType, spot, strike) {
  if (spot == null || strike == null || strike <= 0) return null
  if (Math.abs(spot - strike) / strike < 0.005) return 'at-the-money'
  const itm = optionType === 'CALL' ? spot > strike : spot < strike
  return itm ? 'in-the-money' : 'out-of-the-money'
}

export const optionBreakEven = (optionType, strike, premium) =>
  (optionType === 'CALL' ? strike + premium : strike - premium)

// Continuous risk-free rate ln(1 + z) from CURVE_POINT map (same rule as pricing OptionsPnLService)
export function getOptionRiskFreeRate(curves, curveName, timeYears, tenorToYearsFn) {
  if (!curveName || !curves) return null
  const points = Object.values(curves)
    .filter((p) => p.curve_name === curveName && p.rate != null)
    .map((p) => ({ years: tenorToYearsFn(p.tenor), rate: p.rate }))
    .filter((p) => Number.isFinite(p.years))
    .sort((a, b) => a.years - b.years)
  if (!points.length) return null
  const zeroYield = points.length === 1 || timeYears <= points[0].years
    ? points[0].rate
    : interpolateRate(points, timeYears)
  return zeroYield != null ? Math.log(1 + zeroYield) : null
}

// Linear interpolation over [{ years, rate }] sorted by years; null outside the curve (same as pricing interpolate_rate)
export function interpolateRate(points, targetYears) {
  let previous = null
  for (const point of points) {
    if (point.years === targetYears) return point.rate
    if (point.years > targetYears) {
      if (!previous) return null
      const weight = (targetYears - previous.years) / (point.years - previous.years)
      return previous.rate + weight * (point.rate - previous.rate)
    }
    previous = point
  }
  return null
}

// Yield for a bond cash-flow time: exact curve tenor, linearly interpolated inside, or flat-extrapolated at curve ends
export function resolveBondYield(points, targetYears) {
  if (!points?.length) return null
  const exact = points.find((p) => Math.abs(p.years - targetYears) < 1e-9)
  if (exact) return { rate: exact.rate, method: 'CURVE' }
  if (targetYears < points[0].years) return { rate: points[0].rate, method: 'EXTRAPOLATED' }
  if (targetYears > points[points.length - 1].years) {
    return { rate: points[points.length - 1].rate, method: 'EXTRAPOLATED' }
  }
  const rate = interpolateRate(points, targetYears)
  return rate != null ? { rate, method: 'INTERPOLATED' } : null
}

// IRS fields (same rules as TradeTicketValidation.validate_irs_fields); rateCurves = market-data discount / forward curves
function validateIrs(form, options, rateCurves, errors) {
  const discountCurves = options.irs_discount_curves?.[form.trade_currency]
  if (!discountCurves) {
    errors.trade_currency = `IRS can be traded only in ${Object.keys(options.irs_discount_curves ?? {}).join(', ')}.`
    return
  }
  if (!options.irs_directions?.includes(form.direction)) errors.direction = 'Choose a direction.'

  const notional = Number(form.notional)
  if (!form.notional || !Number.isFinite(notional) || notional <= 0) errors.notional = 'Notional must be a positive number.'

  const fixedPct = Number(form.fixed_rate)
  const [minRate, maxRate] = (options.irs_fixed_rate_range ?? [-0.05, 0.2]).map((rate) => rate * 100)
  if (form.fixed_rate === '' || form.fixed_rate == null || !Number.isFinite(fixedPct) || fixedPct < minRate || fixedPct > maxRate) {
    errors.fixed_rate = `Fixed rate must be between ${minRate}% and ${maxRate}%.`
  }

  if (!options.irs_maturity_years?.includes(Number(form.maturity_years))) errors.maturity_years = 'Choose a maturity.'
  if (!options.irs_payments_per_year?.includes(Number(form.payments_per_year))) errors.payments_per_year = 'Choose a payment frequency.'

  const catalogs = { discount_curve: discountCurves, forward_curve: options.irs_forward_curves?.[form.trade_currency] ?? [] }
  for (const [field, curveNames] of Object.entries(catalogs)) {
    if (!curveNames.includes(form[field])) errors[field] = `Choose a ${form.trade_currency} curve.`
    else if (!rateCurves?.[form[field]]) errors[field] = `${form[field]} has no data yet – press Refresh Curves.`
  }
}

// Returns { field: message } - empty object = valid
export function validateTicket(form, { book, options, assetClasses, providers, curveSources, quote, rateCurves }) {
  const errors = {}
  const symbol = form.symbol.trim().toUpperCase()
  const quantity = Number(form.quantity)
  const isBond = form.asset_class === 'BOND'
  const isFutures = form.asset_class === 'FUTURES'
  const isOption = form.asset_class === 'EUROPEAN_OPTION'
  const isIrs = form.asset_class === 'IRS'

  if (!form.book_id) errors.book_id = 'Choose a book.'
  else if (!book) errors.book_id = 'The selected book no longer exists.'
  else if (!book.is_active) errors.book_id = `Book ${book.name} is inactive.`

  if (!form.asset_class) errors.asset_class = 'Choose an asset class.'
  else if (!assetClasses.includes(form.asset_class)) errors.asset_class = `${form.asset_class} cannot be traded from a ticket.`
  else if (book && book.expected_asset_class !== form.asset_class) {
    errors.asset_class = `Book ${book.name} accepts only ${book.expected_asset_class} trades.`
  }

  if (isIrs) {
    validateIrs(form, options, rateCurves, errors)
    return errors
  }

  if (!symbol) errors.symbol = 'Symbol is required.'
  else if (symbol.length > MAX_SYMBOL_LENGTH || !SYMBOL_PATTERN.test(symbol)) errors.symbol = 'Invalid symbol.'

  if (!options.sides.includes(form.side)) errors.side = 'Choose BUY or SELL.'

  if (!isOption && (form.quantity === '' || !Number.isFinite(quantity) || quantity <= 0)) {
    errors.quantity = 'Quantity / notional must be a positive number.'
  }

  if (isBond) {
    const maturity = Number(form.maturity_years)
    const [minYears, maxYears] = BOND_MATURITY_YEARS_RANGE
    if (form.maturity_years === '' || form.maturity_years == null || !Number.isFinite(maturity) || !Number.isInteger(maturity) || maturity < minYears || maturity > maxYears) {
      errors.maturity_years = `Maturity must be a whole number of years between ${minYears} and ${maxYears}.`
    }

    const couponPct = Number(form.coupon_rate)
    const [minCoupon, maxCoupon] = BOND_COUPON_RATE_PCT_RANGE
    if (form.coupon_rate === '' || form.coupon_rate == null || !Number.isFinite(couponPct) || couponPct < minCoupon || couponPct > maxCoupon) {
      errors.coupon_rate = `Coupon rate must be between ${minCoupon}% and ${maxCoupon}%.`
    }

    const faceValue = Number(form.face_value)
    if (!form.face_value || !Number.isFinite(faceValue) || faceValue <= 0) {
      errors.face_value = 'Face value must be a positive number.'
    }

    const bondFreqs = options.bond_payments_per_year ?? BOND_PAYMENTS_PER_YEAR
    if (!bondFreqs.includes(Number(form.payments_per_year || 1))) {
      errors.payments_per_year = 'Choose a payment frequency.'
    }
  }

  if (isFutures) {
    if (!options.futures_expiry_tenors?.includes(form.expiry_tenor)) errors.expiry_tenor = 'Choose an expiry.'

    const yieldPct = Number(form.dividend_yield)
    const [minYield, maxYield] = FUTURES_DIVIDEND_YIELD_PCT_RANGE
    if (form.dividend_yield === '' || form.dividend_yield == null || !Number.isFinite(yieldPct) || yieldPct < minYield || yieldPct > maxYield) {
      errors.dividend_yield = `Dividend yield must be between ${minYield}% and ${maxYield}%.`
    }

    const futuresPrice = Number(form.futures_price)
    if (!form.futures_price || !Number.isFinite(futuresPrice) || futuresPrice <= 0) {
      errors.futures_price = 'Futures price must be a positive number.'
    }
  }

  if (isOption) {
    if (!options.option_types?.includes(form.option_type)) errors.option_type = 'Choose CALL or PUT.'

    const strike = Number(form.strike)
    if (!form.strike || !Number.isFinite(strike) || strike <= 0) {
      errors.strike = 'Strike price must be a positive number.'
    }

    const contractSize = Number(form.contract_size)
    if (!form.contract_size || !Number.isFinite(contractSize) || contractSize <= 0) {
      errors.contract_size = 'Contract size must be a positive number.'
    }

    if (!options.option_expiry_tenors?.includes(form.expiry_tenor)) errors.expiry_tenor = 'Choose time to expiry.'
  }

  if (!options.currencies.includes(form.trade_currency)) errors.trade_currency = 'Choose a currency.'
  else if (quote?.currency && quote.currency !== form.trade_currency) {
    errors.trade_currency = `${providerLabel(quote.source)} quotes ${quote.symbol ?? quote.curve_name} in ${quote.currency}.`
  }

  if (!form.market_data_source) errors.market_data_source = 'Choose a provider.'
  else if (isBond) {
    const expectedProvider = options.bond_curves?.[form.trade_currency]
    const curveSource = curveSources?.find((s) => s.source === form.market_data_source)
    if (expectedProvider && form.market_data_source !== expectedProvider) {
      errors.market_data_source = `${providerLabel(form.market_data_source)} does not provide ${form.trade_currency} yield curves.`
    } else if (curveSources && !curveSource?.enabled) {
      errors.market_data_source = `${providerLabel(form.market_data_source)} is disabled.`
    }
  } else if (isFutures && !options.futures_providers?.includes(form.market_data_source)) {
    errors.market_data_source = `${providerLabel(form.market_data_source)} does not quote equity futures underlyings.`
  } else if (isOption && !options.option_providers?.includes(form.market_data_source)) {
    errors.market_data_source = `${providerLabel(form.market_data_source)} does not quote equity option underlyings.`
  } else if (providers && !supportsAssetClass(providers.find((p) => p.source === form.market_data_source), form.asset_class)) {
    errors.market_data_source = `${providerLabel(form.market_data_source)} does not quote ${form.asset_class}.`
  }

  if (!errors.symbol && !errors.market_data_source) {
    if (isBond) {
      if (!quote || quote.yield == null) errors.quote = 'No yield curve data yet – press Refresh Curves.'
      else if (quote.status !== 'LIVE') {
        errors.quote = `${providerLabel(quote.source)} curve is ${quote.status}${quote.error ? ` (${quote.error})` : ''} – trading is not possible.`
      }
    } else {
      if (!quote || quote.spot == null) errors.quote = 'No price yet – press Get Quotes and wait for the quote.'
      else if (quote.status !== 'LIVE') {
        errors.quote = `${providerLabel(quote.source)} quote is ${quote.status}${quote.error ? ` (${quote.error})` : ''} – trading is not possible.`
      }
    }
  }
  return errors
}
