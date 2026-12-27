import { useEffect, useMemo, useState } from 'react'
import DataTable from '../../components/DataTable.jsx'
import Panel from '../../components/Panel.jsx'
import QueryNotice from '../../components/QueryNotice.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import usePersistentState from '../../hooks/usePersistentState.js'
import usePolling from '../../hooks/usePolling.js'
import { getBooks } from '../../api/books.js'
import { getProviders } from '../../api/marketData.js'
import { getTicketOptions, submitTradeTicket } from '../../api/tradeGeneration.js'
import { useCurves } from '../../context/MarketDataContext.jsx'
import { formatAge, formatDateTime, formatNumber, shortId } from '../../utils/format.js'
import { tenorToYears } from '../market-data/curves.js'
import InstrumentFields from './InstrumentFields.jsx'
import useBondTicketQuotes from './useBondTicketQuotes.js'
import useTicketQuotes from './useTicketQuotes.js'
import useTradeTickets from './useTradeTickets.js'
import {
  BOND_COUPON_RATE_PCT_RANGE,
  BOND_MATURITY_YEARS_RANGE,
  calculateBlackScholesPrice,
  calculateBondPv,
  calculateFuturesPrice,
  FUTURES_DIVIDEND_YIELD_PCT_RANGE,
  futuresExpiry,
  getOptionRiskFreeRate,
  providerLabel,
  supportsAssetClass,
  validateTicket,
} from './validateTicket.js'
import './TradingTicketPage.scss'

// Enabled sources / quoted asset classes change only when market-data restarts
const PROVIDERS_POLL_MS = 30_000
const NO_SOURCES = []

const EMPTY_FORM = {
  book_id: '', asset_class: '', symbol: '', side: 'BUY', quantity: '', market_data_source: '', trade_currency: 'USD',
  maturity_years: '', coupon_rate: '', face_value: '',
  expiry_tenor: '', dividend_yield: '', futures_price: '',
  option_type: 'CALL', strike: '', contract_size: '100',
}

const QUOTE_TONES = { LIVE: 'UP', STALE: 'WARN', ERROR: 'DOWN', DISABLED: 'DOWN' }
const OUTCOME_TONES = { OPENED: 'UP', REJECTED: 'DOWN', ERROR: 'DOWN', DUPLICATE: 'WARN', UNKNOWN: 'WARN' }
const formatRate = (v) => `${(v * 100).toFixed(3)}%`

const describeSubmitError = (err) => {
  if (err.kind === 'validation') return `Rejected: ${err.message}`
  if (err.status === 503) return `Not accepted: ${err.message}`
  if (err.kind === 'unavailable') return 'Trade Generation Service is down or not responding – the ticket was not sent.'
  return `Backend error: ${err.message}`
}

const TICKET_COLUMNS = [
  { key: 'trade_date', label: 'Time', format: formatDateTime },
  { key: 'symbol', label: 'Symbol' },
  { key: 'side', label: 'Side' },
  { key: 'quantity', label: 'Qty / Notional', numeric: true, format: (v) => formatNumber(v, 2) },
  { key: 'trade_price', label: 'Price', numeric: true, format: (v) => formatNumber(v, 4) },
  { key: 'trade_currency', label: 'Ccy' },
  { key: 'market_data_source', label: 'Provider', format: providerLabel },
  { key: 'price_timestamp', label: 'Price Time', format: formatDateTime },
  {
    key: 'outcome',
    label: 'Outcome',
    render: (row) => <StatusBadge status={OUTCOME_TONES[row.outcome]}>{row.outcome ?? 'QUEUED'}</StatusBadge>,
  },
  { key: 'trade_id', label: 'Trade Id', format: shortId },
  { key: 'message', label: 'Message' },
]

export default function TradingTicketPage() {
  const books = usePolling(getBooks)
  const options = usePolling(getTicketOptions)
  const providers = usePolling(getProviders, PROVIDERS_POLL_MS)
  const { tickets, add: addTicket } = useTradeTickets()

  const [storedForm, setForm] = usePersistentState('tradingTicket.form', EMPTY_FORM)
  // Forms saved by older versions lack newer fields (e.g. option_type, contract_size)
  const form = useMemo(() => ({ ...EMPTY_FORM, ...storedForm }), [storedForm])
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [lastTicket, setLastTicket] = useState(null)

  const opts = options.data
  const { curves } = useCurves()
  const symbol = form.symbol.trim().toUpperCase()
  const book = books.data?.find((b) => b.book_id === form.book_id) ?? null
  const assetClassBooks = useMemo(
    () => (form.asset_class ? (books.data ?? []).filter((b) => b.expected_asset_class === form.asset_class) : []),
    [books.data, form.asset_class],
  )
  const isBond = form.asset_class === 'BOND'
  const isFutures = form.asset_class === 'FUTURES'
  const isOption = form.asset_class === 'EUROPEAN_OPTION'

  // Ticket providers as reported by market-data; null while market-data is unknown (backend re-validates anyway)
  const ticketProviders = useMemo(
    () => (opts && providers.data ? providers.data.filter((p) => opts.providers.includes(p.source)) : null),
    [opts, providers.data],
  )
  const bondQuotes = useBondTicketQuotes(isBond, form.trade_currency, form.maturity_years)
  const assetClasses = useMemo(
    () => (opts?.asset_classes ?? []).filter((assetClass) => {
      if (assetClass === 'BOND') {
        return !bondQuotes.curveSources || bondQuotes.curveSources.some((s) => s.enabled)
      }
      return !ticketProviders || ticketProviders.some((p) => supportsAssetClass(p, assetClass))
    }),
    [opts, ticketProviders, bondQuotes.curveSources],
  )

  const spotQuotes = useTicketQuotes(isBond ? '' : form.asset_class, symbol, opts?.providers ?? NO_SOURCES, ticketProviders)
  const activeQuotes = isBond ? bondQuotes : spotQuotes
  const selectedQuote = activeQuotes.rows.find((row) => row.source === form.market_data_source) ?? null

  // For bonds, default the provider to the official yield-curve source supporting the chosen currency (ECB for EUR, FRED for USD)
  useEffect(() => {
    if (!isBond || !opts?.bond_curves) return
    const defaultProvider = opts.bond_curves[form.trade_currency] ?? ''
    if (form.market_data_source !== defaultProvider && !bondQuotes.rows.some((r) => r.source === form.market_data_source)) {
      setForm((prev) => ({ ...prev, market_data_source: defaultProvider }))
    }
  }, [isBond, form.trade_currency, form.market_data_source, opts, bondQuotes.rows, setForm])

  const previewBondPrice = useMemo(() => {
    if (!isBond || selectedQuote?.yield == null) return null
    const maturity = Number(form.maturity_years)
    const couponPct = Number(form.coupon_rate)
    const faceValue = Number(form.face_value)
    const [minY, maxY] = BOND_MATURITY_YEARS_RANGE
    const [minC, maxC] = BOND_COUPON_RATE_PCT_RANGE
    if (
      form.maturity_years === '' || !Number.isInteger(maturity) || maturity < minY || maturity > maxY
      || form.coupon_rate === '' || !Number.isFinite(couponPct) || couponPct < minC || couponPct > maxC
      || !form.face_value || !Number.isFinite(faceValue) || faceValue <= 0
    ) return null
    return calculateBondPv(faceValue, couponPct / 100, selectedQuote.yields)
  }, [isBond, selectedQuote, form.maturity_years, form.coupon_rate, form.face_value])

  // Model futures price for an underlying spot (null until expiry and dividend yield are valid) - same formula as pricing
  const modelFuturesPrice = useMemo(() => {
    if (!isFutures || opts?.futures_risk_free_rate == null) return null
    if (!opts.futures_expiry_tenors?.includes(form.expiry_tenor)) return null
    const yieldPct = Number(form.dividend_yield)
    const [minYield, maxYield] = FUTURES_DIVIDEND_YIELD_PCT_RANGE
    if (form.dividend_yield === '' || !Number.isFinite(yieldPct) || yieldPct < minYield || yieldPct > maxYield) return null
    const { timeYears } = futuresExpiry(form.expiry_tenor)
    return (spot) => calculateFuturesPrice(spot, opts.futures_risk_free_rate, yieldPct / 100, timeYears)
  }, [isFutures, opts, form.expiry_tenor, form.dividend_yield])
  const previewModelPrice = modelFuturesPrice && selectedQuote?.spot != null ? modelFuturesPrice(selectedQuote.spot) : null
  const enteredFuturesPrice = Number(form.futures_price) > 0 ? Number(form.futures_price) : null

  const optionExpiry = useMemo(
    () => (isOption && opts?.option_expiry_tenors?.includes(form.expiry_tenor) ? futuresExpiry(form.expiry_tenor) : null),
    [isOption, opts, form.expiry_tenor],
  )
  const optionRate = useMemo(() => {
    if (!isOption || !optionExpiry || !opts?.option_rate_curves) return null
    const curveName = opts.option_rate_curves[form.trade_currency]
    return getOptionRiskFreeRate(curves, curveName, optionExpiry.timeYears, tenorToYears)
  }, [isOption, optionExpiry, opts, form.trade_currency, curves])

  const optionPremium = useMemo(
    () => (isOption && opts?.option_premium_rate != null ? (spot) => spot * opts.option_premium_rate : null),
    [isOption, opts],
  )
  const modelOptionPrice = useMemo(() => {
    if (!isOption || !optionExpiry || optionRate == null || opts?.option_volatility == null) return null
    const strike = Number(form.strike)
    if (!form.strike || !Number.isFinite(strike) || strike <= 0) return null
    if (!opts.option_types?.includes(form.option_type)) return null
    return (spot) => calculateBlackScholesPrice(
      form.option_type, spot, strike, optionExpiry.timeYears, optionRate,
      opts.option_volatility, opts.option_dividend_yield ?? 0,
    )
  }, [isOption, optionExpiry, optionRate, opts, form.strike, form.option_type])

  const optionPreview = isOption
    ? {
        spot: selectedQuote?.spot ?? null,
        rate: optionRate,
        premium: optionPremium && selectedQuote?.spot != null ? optionPremium(selectedQuote.spot) : null,
        modelPrice: modelOptionPrice && selectedQuote?.spot != null ? modelOptionPrice(selectedQuote.spot) : null,
      }
    : null

  // The price used by the last submitted ticket replaces the quote until the form changes
  const usedPrice = lastTicket && lastTicket.symbol === symbol && lastTicket.market_data_source === form.market_data_source
    ? { price: lastTicket.trade_price, timestamp: lastTicket.price_timestamp }
    : isBond
      ? selectedQuote?.timestamp ? { price: previewBondPrice, timestamp: selectedQuote.timestamp } : null
      : isFutures
        ? selectedQuote?.timestamp ? { price: enteredFuturesPrice, timestamp: selectedQuote.timestamp } : null
        : isOption
          ? selectedQuote?.spot != null ? { price: optionPreview.premium, timestamp: selectedQuote.timestamp } : null
          : selectedQuote?.spot != null ? { price: selectedQuote.spot, timestamp: selectedQuote.timestamp } : null

  const update = (changes) => {
    setForm({ ...form, ...changes })
    setFieldErrors((prev) => ({ ...prev, ...Object.fromEntries(Object.keys(changes).map((key) => [key, undefined])), quote: undefined }))
    setSubmitError(null)
    setLastTicket(null)
  }

  const selectAssetClass = (assetClass) => {
    const nextProvider = assetClass === 'BOND'
      ? (opts?.bond_curves?.[form.trade_currency] ?? '')
      : assetClass === 'FUTURES'
        ? (opts?.futures_providers?.includes(form.market_data_source) ? form.market_data_source : '')
        : assetClass === 'EUROPEAN_OPTION'
          ? (opts?.option_providers?.includes(form.market_data_source) ? form.market_data_source : '')
          : (opts?.providers?.includes(form.market_data_source) ? form.market_data_source : '')
    const keepBook = book?.expected_asset_class === assetClass
    update({ asset_class: assetClass, market_data_source: nextProvider, book_id: keepBook ? form.book_id : '' })
  }

  const selectCurrency = (currency) => {
    if (isBond) {
      update({ trade_currency: currency, market_data_source: opts?.bond_curves?.[currency] ?? '' })
    } else {
      update({ trade_currency: currency })
    }
  }

  const pickQuote = (row) => update({
    market_data_source: row.source,
    trade_currency: opts?.currencies.includes(row.currency) ? row.currency : form.trade_currency,
  })

  const fetchQuotes = () => {
    if (isBond) {
      bondQuotes.refreshQuotes()
      return
    }
    const errors = {}
    if (!form.asset_class) errors.asset_class = 'Choose an asset class.'
    if (!symbol) errors.symbol = 'Symbol is required.'
    setFieldErrors((prev) => ({ ...prev, ...errors }))
    if (Object.keys(errors).length) return
    spotQuotes.fetchQuotes()
  }

  const submit = async (event) => {
    event.preventDefault()
    const errors = validateTicket(form, {
      book,
      options: opts,
      assetClasses,
      providers: ticketProviders,
      curveSources: bondQuotes.curveSources,
      quote: selectedQuote,
    })
    setFieldErrors(errors)
    setSubmitError(null)
    if (Object.keys(errors).length) return

    setSubmitting(true)
    try {
      const payload = isBond
        ? {
            ...form,
            symbol,
            quantity: Number(form.quantity),
            maturity_years: Number(form.maturity_years),
            coupon_rate: Number(form.coupon_rate) / 100,
            face_value: Number(form.face_value),
          }
        : {
            book_id: form.book_id,
            asset_class: form.asset_class,
            symbol,
            side: form.side,
            quantity: isOption ? 1 : Number(form.quantity),
            market_data_source: form.market_data_source,
            trade_currency: form.trade_currency,
            ...(isFutures && {
              expiry_tenor: form.expiry_tenor,
              dividend_yield: Number(form.dividend_yield) / 100,
            ...(isOption && {
              option_type: form.option_type,
              strike: Number(form.strike),
              contract_size: Number(form.contract_size),
              expiry_tenor: form.expiry_tenor,
            }),
              futures_price: Number(form.futures_price),
            }),
          }
      const result = await submitTradeTicket(payload)
      setLastTicket(result)
      addTicket(result)
    } catch (err) {
      setSubmitError(describeSubmitError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const spotQuoteColumns = useMemo(() => {
    const selectedClass = (row) => (row.source === form.market_data_source ? 'quote-cell--selected' : undefined)
    return [
      { key: 'source', label: 'Provider', format: providerLabel, className: selectedClass },
      { key: 'symbol', label: 'Symbol' },
      { key: 'spot', label: 'Spot', numeric: true, format: (v) => formatNumber(v, 4) },
      ...(isFutures
        ? [{
            key: 'model_price',
            label: 'Model F',
            numeric: true,
            render: (row) => (modelFuturesPrice && row.spot != null ? formatNumber(modelFuturesPrice(row.spot), 4) : '—'),
          }]
        : []),
      ...(isOption
        ? [
            {
              key: 'option_premium',
              label: `Premium (${opts?.option_premium_rate != null ? `${(opts.option_premium_rate * 100).toFixed(0)}%` : '—'})`,
              numeric: true,
              render: (row) => (optionPremium && row.spot != null ? formatNumber(optionPremium(row.spot), 4) : '—'),
            },
            {
              key: 'model_bs',
              label: 'Model BS',
              numeric: true,
              render: (row) => (modelOptionPrice && row.spot != null ? formatNumber(modelOptionPrice(row.spot), 4) : '—'),
            },
          ]
        : []),
      { key: 'currency', label: 'Ccy' },
      { key: 'timestamp', label: 'Quote Time', format: formatDateTime },
      { key: 'age_seconds', label: 'Age', format: (v) => formatAge(Math.round(v)) },
      { key: 'status', label: 'Status', render: (row) => <StatusBadge status={QUOTE_TONES[row.status]}>{row.status}</StatusBadge> },
      { key: 'error', label: 'Note' },
      {
        key: 'use',
        label: '',
        className: 'quote-cell--use',
        render: (row) => (
          <button className="btn" disabled={row.spot == null || row.source === form.market_data_source} onClick={() => pickQuote(row)}>
            Use
          </button>
        ),
      },
    ]
  }, [form, opts, isFutures, modelFuturesPrice, isOption, optionPremium, modelOptionPrice])

  const bondQuoteColumns = useMemo(() => {
    const selectedClass = (row) => (row.source === form.market_data_source ? 'quote-cell--selected' : undefined)
    return [
      { key: 'source', label: 'Provider', format: providerLabel, className: selectedClass },
      { key: 'curve_name', label: 'Curve' },
      { key: 'maturity_years', label: 'Maturity (Years)', numeric: true },
      { key: 'yield', label: 'Yield', numeric: true, format: formatRate },
      { key: 'currency', label: 'Ccy' },
      { key: 'as_of_date', label: 'As Of Date' },
      { key: 'status', label: 'Status', render: (row) => <StatusBadge status={QUOTE_TONES[row.status]}>{row.status}</StatusBadge> },
      { key: 'error', label: 'Note' },
      {
        key: 'use',
        label: '',
        className: 'quote-cell--use',
        render: (row) => (
          <button className="btn" disabled={row.yield == null || row.source === form.market_data_source} onClick={() => pickQuote(row)}>
            Use
          </button>
        ),
      },
    ]
  }, [form, opts])

  const fieldError = (key) => fieldErrors[key] && <p className="error form__field-error">{fieldErrors[key]}</p>
  const inputClass = (key) => (fieldErrors[key] ? 'input input--invalid' : 'input')
  const disabled = !opts || submitting

  return (
    <>
      <QueryNotice what="ticket options" service="Trade Generation Service" error={options.error} updatedAt={options.updatedAt} onRetry={options.reload} />
      <QueryNotice what="books" service="Books Service" error={books.error} updatedAt={books.updatedAt} onRetry={books.reload} />
      <QueryNotice what="providers" service="Market Data Service" error={providers.error} updatedAt={providers.updatedAt} />

      <div className="panels trading-ticket">
        <Panel title="Trading Ticket">
          <form className="form" onSubmit={submit} noValidate>
            <label>
              Asset Class
              <select className={inputClass('asset_class')} disabled={disabled} value={form.asset_class} onChange={(e) => selectAssetClass(e.target.value)}>
                <option value="">— choose —</option>
                {assetClasses.map((assetClass) => <option key={assetClass}>{assetClass}</option>)}
              </select>
            </label>
            {fieldError('asset_class')}

            <label>
              Book
              <select
                className={inputClass('book_id')}
                disabled={disabled || !form.asset_class}
                value={form.book_id}
                onChange={(e) => update({ book_id: e.target.value })}
              >
                <option value="">
                  {!form.asset_class ? '— choose an asset class first —' : assetClassBooks.length ? '— choose a book —' : '— no books for this asset class —'}
                </option>
                {assetClassBooks.map((b) => (
                  <option key={b.book_id} value={b.book_id} disabled={!b.is_active}>
                    {b.name}{b.is_active ? '' : ' (inactive)'}
                  </option>
                ))}
              </select>
            </label>
            {fieldError('book_id')}

            <label>
              Symbol
              <input
                className={inputClass('symbol')}
                disabled={disabled}
                placeholder={isBond ? 'e.g. DE10Y, US5Y'
                  : (isFutures || isOption) ? 'underlying, e.g. SPY, AAPL'
                  : form.asset_class === 'FX' ? 'e.g. EUR/USD, GBP/USD'
                  : form.asset_class === 'COMMODITY' ? 'e.g. XAU/USD'
                  : 'e.g. AAPL, MSFT'}
                value={form.symbol}
                onChange={(e) => update({ symbol: e.target.value.toUpperCase() })}
              />
            </label>
            {fieldError('symbol')}

            <label>
              Side
              <select className={inputClass('side')} disabled={disabled} value={form.side} onChange={(e) => update({ side: e.target.value })}>
                {(opts?.sides ?? []).map((side) => <option key={side}>{side}</option>)}
              </select>
            </label>
            {fieldError('side')}

            {!isOption && (
              <>
                <label>
                  Quantity / Notional
                  <input
                    className={inputClass('quantity')}
                    disabled={disabled}
                    inputMode="decimal"
                    value={form.quantity}
                    onChange={(e) => update({ quantity: e.target.value })}
                  />
                </label>
                {fieldError('quantity')}
              </>
            )}

            <InstrumentFields
              form={form}
              options={opts}
              modelPrice={previewModelPrice}
              optionPreview={optionPreview}
              disabled={disabled}
              inputClass={inputClass}
              fieldError={fieldError}
              update={update}
            />

            <label>
              Provider
              <select
                className={inputClass('market_data_source')}
                disabled={disabled}
                value={form.market_data_source}
                onChange={(e) => update({ market_data_source: e.target.value })}
              >
                <option value="">— choose —</option>
                {isBond
                  ? (opts?.bond_providers ?? []).map((source) => {
                      const curveSource = bondQuotes.curveSources?.find((s) => s.source === source)
                      const supportedCcy = opts?.bond_curves?.[form.trade_currency] === source
                      const currencies = Object.keys(opts?.bond_curves ?? {}).filter((ccy) => opts.bond_curves[ccy] === source)
                      const disabled = bondQuotes.curveSources && !curveSource?.enabled
                      return (
                        <option key={source} value={source} disabled={Boolean(disabled || (form.trade_currency && !supportedCcy))}>
                          {providerLabel(source)}{currencies.length ? ` (${currencies.join(', ')})` : ''}{disabled ? ' (disabled)' : ''}
                        </option>
                      )
                    })
                  : (opts?.providers ?? []).map((source) => {
                      const provider = ticketProviders?.find((p) => p.source === source)
                      const unusable = isFutures && !opts?.futures_providers?.includes(source)
                        ? ' (no equity futures)'
                        : isOption && !opts?.option_providers?.includes(source)
                          ? ' (no equity options)'
                        : ticketProviders && (!provider?.enabled
                        ? ' (disabled)'
                        : form.asset_class && !supportsAssetClass(provider, form.asset_class) ? ` (no ${form.asset_class})` : '')
                      return (
                        <option key={source} value={source} disabled={Boolean(unusable)}>
                          {providerLabel(source)}{unusable || ''}
                        </option>
                      )
                    })}
              </select>
            </label>
            {fieldError('market_data_source')}

            <label>
              Price
              <input
                className="input trading-ticket__readonly"
                readOnly
                tabIndex={-1}
                value={usedPrice?.price != null ? formatNumber(usedPrice.price, 4) : ''}
                placeholder={isBond ? 'enter maturity, coupon & face value' : isFutures ? 'enter futures price' : 'get quotes'}
              />
            </label>
            <label>
              Price Timestamp
              <input className="input trading-ticket__readonly" readOnly tabIndex={-1} value={usedPrice?.timestamp ? formatDateTime(usedPrice.timestamp) : ''} placeholder="—" />
            </label>
            {fieldError('quote')}

            <label>
              Currency
              <select className={inputClass('trade_currency')} disabled={disabled} value={form.trade_currency} onChange={(e) => selectCurrency(e.target.value)}>
                {(opts?.currencies ?? []).map((currency) => <option key={currency}>{currency}</option>)}
              </select>
            </label>
            {fieldError('trade_currency')}

            {submitError && <p className="error">{submitError}</p>}
            {lastTicket && (
              <p className="muted">
                Ticket accepted: {lastTicket.side} {formatNumber(lastTicket.quantity, 2)} {lastTicket.symbol} @ {formatNumber(lastTicket.trade_price, 4)} {lastTicket.trade_currency}
              </p>
            )}

            <div className="form__actions">
              <button type="button" className="btn" disabled={disabled || activeQuotes.loading} onClick={fetchQuotes}>
                {isBond
                  ? (activeQuotes.loading ? 'Refreshing…' : 'Refresh Curves')
                  : (activeQuotes.loading ? 'Getting quotes…' : 'Get Quotes')}
              </button>
              <button type="submit" className="btn btn--primary" disabled={disabled}>
                {submitting ? 'Submitting…' : 'Submit Trade'}
              </button>
            </div>
          </form>
        </Panel>

        <Panel title={isBond
          ? `Quote Comparison${form.trade_currency ? ` – ${form.trade_currency} Bond` : ''}`
          : `Quote Comparison${spotQuotes.rows.length ? ` – ${symbol}` : ''}`}
        >
          {activeQuotes.error && <p className="error">{activeQuotes.error}</p>}
          <DataTable
            columns={isBond ? bondQuoteColumns : spotQuoteColumns}
            rows={activeQuotes.rows}
            rowKey="source"
            emptyMessage={isBond
              ? `No yield curve provider supports ${form.trade_currency || 'the selected currency'}.`
              : 'No quotes – choose asset class and symbol, then press Get Quotes.'}
          />
        </Panel>
      </div>

      <section className="section">
        <h2>Submitted Trades</h2>
        <DataTable columns={TICKET_COLUMNS} rows={tickets} rowKey="client_request_id" emptyMessage="No tickets submitted in this session." />
      </section>
    </>
  )
}
