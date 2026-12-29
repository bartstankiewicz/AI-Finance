// Instrument-specific form fields rendered in TradingTicketPage based on the selected asset_class.
// To support custom fields for another instrument, add a component to FIELDS_BY_ASSET_CLASS.
import { formatNumber } from '../../utils/format.js'
import { curveLabel, IRS_DIRECTION_LABELS, IRS_FREQUENCY_LABELS } from '../market-data/rateCurves.js'
import { BOND_PAYMENTS_PER_YEAR, futuresExpiry, optionBreakEven, optionMoneyness } from './validateTicket.js'

function BondFields({ form, options, disabled, inputClass, fieldError, update }) {
  const frequencies = options?.bond_payments_per_year ?? BOND_PAYMENTS_PER_YEAR
  return (
    <>
      <label>
        Maturity (Years)
        <input
          className={inputClass('maturity_years')}
          disabled={disabled}
          inputMode="numeric"
          placeholder="e.g. 5"
          value={form.maturity_years ?? ''}
          onChange={(e) => update({ maturity_years: e.target.value })}
        />
      </label>
      {fieldError('maturity_years')}

      <label>
        Payments
        <select
          className={inputClass('payments_per_year')}
          disabled={disabled}
          value={form.payments_per_year || '1'}
          onChange={(e) => update({ payments_per_year: e.target.value })}
        >
          {frequencies.map((n) => (
            <option key={n} value={n}>{IRS_FREQUENCY_LABELS[n] ?? `${n} / year`}</option>
          ))}
        </select>
      </label>
      {fieldError('payments_per_year')}

      <label>
        Coupon Rate (%)
        <input
          className={inputClass('coupon_rate')}
          disabled={disabled}
          inputMode="decimal"
          placeholder="e.g. 5.0"
          value={form.coupon_rate ?? ''}
          onChange={(e) => update({ coupon_rate: e.target.value })}
        />
      </label>
      {fieldError('coupon_rate')}

      <label>
        Face Value
        <input
          className={inputClass('face_value')}
          disabled={disabled}
          inputMode="decimal"
          placeholder="e.g. 100, 1000"
          value={form.face_value ?? ''}
          onChange={(e) => update({ face_value: e.target.value })}
        />
      </label>
      {fieldError('face_value')}
    </>
  )
}

// Equity futures: symbol = underlying; the trader enters the agreed futures price, the model F = S * (1 + (r - q) * T) is a reference
function FuturesFields({ form, options, modelPrice, disabled, inputClass, fieldError, update }) {
  const riskFreeRate = options?.futures_risk_free_rate
  const yieldPct = Number(form.dividend_yield)
  const carryPct = riskFreeRate != null && form.dividend_yield !== '' && Number.isFinite(yieldPct)
    ? riskFreeRate * 100 - yieldPct
    : null
  const price = Number(form.futures_price)
  const hasPrice = form.futures_price !== '' && Number.isFinite(price) && price > 0
  return (
    <>
      <label>
        Expiry
        <select
          className={inputClass('expiry_tenor')}
          disabled={disabled}
          value={form.expiry_tenor ?? ''}
          onChange={(e) => update({ expiry_tenor: e.target.value })}
        >
          <option value="">— choose —</option>
          {(options?.futures_expiry_tenors ?? []).map((tenor) => (
            <option key={tenor} value={tenor}>{tenor} · {futuresExpiry(tenor).expiryDate}</option>
          ))}
        </select>
      </label>
      {fieldError('expiry_tenor')}

      <label>
        Dividend Yield (%)
        <input
          className={inputClass('dividend_yield')}
          disabled={disabled}
          inputMode="decimal"
          placeholder="e.g. 1.8"
          value={form.dividend_yield ?? ''}
          onChange={(e) => update({ dividend_yield: e.target.value })}
        />
      </label>
      {fieldError('dividend_yield')}

      {carryPct != null && (
        <p className="muted">
          carry = r {(riskFreeRate * 100).toFixed(2)}% − q {yieldPct.toFixed(2)}% = {carryPct.toFixed(2)}%
        </p>
      )}

      <label>
        Futures Price
        <input
          className={inputClass('futures_price')}
          disabled={disabled}
          inputMode="decimal"
          placeholder={modelPrice != null ? `model F ${modelPrice.toFixed(4)}` : 'agreed price per unit'}
          value={form.futures_price ?? ''}
          onChange={(e) => update({ futures_price: e.target.value })}
        />
      </label>
      {fieldError('futures_price')}

      {modelPrice != null && (
        <p className="muted">
          model F = {modelPrice.toFixed(4)}
          {hasPrice && <> · price − model = {(price - modelPrice).toFixed(4)}</>}
        </p>
      )}
    </>
  )
}

// European equity option: symbol = underlying; fixed sigma, q and premium rate (5% of spot); BS model as reference
function OptionFields({ form, options, optionPreview, disabled, inputClass, fieldError, update }) {
  const volPct = options?.option_volatility != null ? (options.option_volatility * 100).toFixed(0) : '—'
  const divPct = options?.option_dividend_yield != null ? (options.option_dividend_yield * 100).toFixed(1) : '—'
  const premPct = options?.option_premium_rate != null ? (options.option_premium_rate * 100).toFixed(0) : '—'
  const strike = Number(form.strike)
  const validStrike = form.strike !== '' && Number.isFinite(strike) && strike > 0
  const contractSize = Number(form.contract_size)
  const validContractSize = form.contract_size !== '' && Number.isFinite(contractSize) && contractSize > 0
  const spot = optionPreview?.spot
  const premium = optionPreview?.premium
  const moneyness = validStrike && spot != null ? optionMoneyness(form.option_type, spot, strike) : null
  const breakEven = validStrike && premium != null ? optionBreakEven(form.option_type, strike, premium) : null
  const totalPremium = premium != null && validContractSize ? premium * contractSize : null

  return (
    <>
      <label>
        Option Type
        <select
          className={inputClass('option_type')}
          disabled={disabled}
          value={form.option_type ?? 'CALL'}
          onChange={(e) => update({ option_type: e.target.value })}
        >
          {(options?.option_types ?? ['CALL', 'PUT']).map((type) => (
            <option key={type} value={type}>{type}</option>
          ))}
        </select>
      </label>
      {fieldError('option_type')}

      <label>
        Strike Price (K)
        <input
          className={inputClass('strike')}
          disabled={disabled}
          inputMode="decimal"
          placeholder={spot != null ? `target price (spot ${spot.toFixed(2)})` : 'e.g. 200'}
          value={form.strike ?? ''}
          onChange={(e) => update({ strike: e.target.value })}
        />
      </label>
      {fieldError('strike')}

      <label>
        Contract Size
        <input
          className={inputClass('contract_size')}
          disabled={disabled}
          inputMode="numeric"
          placeholder="e.g. 100"
          value={form.contract_size ?? ''}
          onChange={(e) => update({ contract_size: e.target.value })}
        />
      </label>
      {fieldError('contract_size')}

      <label>
        Time to Expiry
        <select
          className={inputClass('expiry_tenor')}
          disabled={disabled}
          value={form.expiry_tenor ?? ''}
          onChange={(e) => update({ expiry_tenor: e.target.value })}
        >
          <option value="">— choose —</option>
          {(options?.option_expiry_tenors ?? []).map((tenor) => (
            <option key={tenor} value={tenor}>{tenor} · {futuresExpiry(tenor).expiryDate}</option>
          ))}
        </select>
      </label>
      {fieldError('expiry_tenor')}

      <p className="muted">
        σ = {volPct}% · q = {divPct}% · premium = {premPct}% spot
        {optionPreview?.rate != null && <> · r = {(optionPreview.rate * 100).toFixed(2)}%</>}
      </p>

      {(optionPreview?.modelPrice != null || moneyness != null || breakEven != null || totalPremium != null) && (
        <p className="muted">
          {optionPreview?.modelPrice != null && <>model BS = {optionPreview.modelPrice.toFixed(4)}</>}
          {moneyness && <>{optionPreview?.modelPrice != null ? ' · ' : ''}{moneyness}</>}
          {breakEven != null && <> · break-even = {breakEven.toFixed(2)}</>}
          {totalPremium != null && <> · total premium = {totalPremium.toFixed(2)}</>}
        </p>
      )}
    </>
  )
}

// Interest rate swap: the trader picks the discount curve (DFs of both legs) and the forward curve (floating rates);
// fixed rate is agreed by the trader, pricing-service suggests the par rate on the chosen curves
function IrsFields({ form, options, irs, disabled, inputClass, fieldError, update }) {
  const quote = irs?.quote.data
  const parPct = quote?.par_rate != null ? quote.par_rate * 100 : null

  const curveSelect = (field, label, curveNames) => (
    <>
      <label>
        {label}
        <select className={inputClass(field)} disabled={disabled} value={form[field] ?? ''} onChange={(e) => update({ [field]: e.target.value })}>
          <option value="">— choose —</option>
          {curveNames.map((name) => {
            const curve = irs?.rateCurves[name]
            return (
              <option key={name} value={name} disabled={!curve}>
                {curve ? curveLabel(curve, name) : `${curveLabel(null, name)} (no data)`}
              </option>
            )
          })}
        </select>
      </label>
      {fieldError(field)}
    </>
  )

  return (
    <>
      <label>
        Direction
        <select className={inputClass('direction')} disabled={disabled} value={form.direction ?? ''} onChange={(e) => update({ direction: e.target.value })}>
          {(options?.irs_directions ?? []).map((direction) => (
            <option key={direction} value={direction}>{IRS_DIRECTION_LABELS[direction] ?? direction}</option>
          ))}
        </select>
      </label>
      {fieldError('direction')}

      <label>
        Notional
        <input
          className={inputClass('notional')}
          disabled={disabled}
          inputMode="decimal"
          placeholder="e.g. 1000000"
          value={form.notional ?? ''}
          onChange={(e) => update({ notional: e.target.value })}
        />
      </label>
      {fieldError('notional')}

      <label>
        Maturity
        <select className={inputClass('maturity_years')} disabled={disabled} value={form.maturity_years ?? ''} onChange={(e) => update({ maturity_years: e.target.value })}>
          <option value="">— choose —</option>
          {(options?.irs_maturity_years ?? []).map((years) => <option key={years} value={years}>{years}Y</option>)}
        </select>
      </label>
      {fieldError('maturity_years')}

      <label>
        Payments
        <select className={inputClass('payments_per_year')} disabled={disabled} value={form.payments_per_year ?? ''} onChange={(e) => update({ payments_per_year: e.target.value })}>
          <option value="">— choose —</option>
          {(options?.irs_payments_per_year ?? []).map((n) => <option key={n} value={n}>{IRS_FREQUENCY_LABELS[n] ?? `${n} / year`}</option>)}
        </select>
      </label>
      {fieldError('payments_per_year')}

      {curveSelect('discount_curve', 'Discount Curve (Both legs DF)', options?.irs_discount_curves?.[form.trade_currency] ?? [])}
      {curveSelect('forward_curve', 'Forward Curve (Floating leg)', options?.irs_forward_curves?.[form.trade_currency] ?? [])}

      <label>
        Fixed Rate (%)
        <span className="trading-ticket__inline">
          <input
            className={inputClass('fixed_rate')}
            disabled={disabled}
            inputMode="decimal"
            placeholder={parPct != null ? `par ${parPct.toFixed(4)}` : 'annual, e.g. 4.25'}
            value={form.fixed_rate ?? ''}
            onChange={(e) => update({ fixed_rate: e.target.value })}
          />
          <button type="button" className="btn" disabled={disabled || parPct == null} onClick={() => update({ fixed_rate: parPct.toFixed(4) })}>
            Use Par
          </button>
        </span>
      </label>
      {fieldError('fixed_rate')}

      {irs?.quote.error && <p className="error">{irs.quote.error}</p>}
      {quote && (
        <p className="muted">
          par = {parPct != null ? `${parPct.toFixed(4)}%` : '—'}
          {' · '}PV fixed = {formatNumber(quote.pv_fixed_leg, 2)} · PV floating = {formatNumber(quote.pv_floating_leg, 2)}
          {' · '}NPV = {formatNumber(quote.npv, 2)} {form.trade_currency}
        </p>
      )}
    </>
  )
}

const FIELDS_BY_ASSET_CLASS = {
  BOND: BondFields,
  FUTURES: FuturesFields,
  EUROPEAN_OPTION: OptionFields,
  IRS: IrsFields,
}

export default function InstrumentFields(props) {
  const Component = FIELDS_BY_ASSET_CLASS[props.form.asset_class]
  return Component ? <Component {...props} /> : null
}
