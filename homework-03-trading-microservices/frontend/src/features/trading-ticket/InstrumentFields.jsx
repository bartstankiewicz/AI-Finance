// Instrument-specific form fields rendered in TradingTicketPage based on the selected asset_class.
// To support custom fields for another instrument (e.g. IRS), add a component to FIELDS_BY_ASSET_CLASS.
import { futuresExpiry, optionBreakEven, optionMoneyness } from './validateTicket.js'

function BondFields({ form, disabled, inputClass, fieldError, update }) {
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

const FIELDS_BY_ASSET_CLASS = {
  BOND: BondFields,
  FUTURES: FuturesFields,
  EUROPEAN_OPTION: OptionFields,
}

export default function InstrumentFields(props) {
  const Component = FIELDS_BY_ASSET_CLASS[props.form.asset_class]
  return Component ? <Component {...props} /> : null
}
