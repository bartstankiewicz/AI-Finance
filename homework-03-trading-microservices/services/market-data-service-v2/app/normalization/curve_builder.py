"""Discount and forward curves built from official CURVE_POINT rates (pure, no I/O).
Monthly grid up to MAX_YEARS or the last source tenor: every IRS payment period is a multiple of a month."""
import math
from datetime import date

# source curve -> quoting convention of its rates
CONVENTIONS = {
    "USD_TREASURY": "PAR_SEMIANNUAL",    # FRED CMT par yields, bond-equivalent
    "USD_SOFR": "OVERNIGHT",
    "EUR_YIELD": "ZERO_CONTINUOUS",      # ECB Svensson spot rates, continuous compounding
    "EUR_ESTR": "OVERNIGHT",
}
# Tenors observed this many days before the newest one are dropped (no longer published / failed polls)
MAX_AS_OF_LAG_DAYS = 5
MAX_YEARS = 30
TENOR_UNITS = {"D": 1 / 365, "W": 1 / 52, "M": 1 / 12, "Y": 1.0}


def tenor_to_years(tenor):
    """'3M' -> 0.25, '10Y' -> 10.0"""
    return float(tenor[:-1]) * TENOR_UNITS[tenor[-1].upper()]


def interpolate(nodes, t):
    """Linear interpolation over (tenor_years, value) sorted by tenor; None outside the range"""
    previous = None
    for years, value in nodes:
        if years == t:
            return value
        if years > t:
            if previous is None:
                return None
            x1, y1 = previous
            return y1 + (t - x1) / (years - x1) * (value - y1)
        previous = (years, value)
    return None


def simple_to_zero_rate(rate, t):
    """Continuous zero rate of a single payment at simple interest: DF = 1 / (1 + rate * t)"""
    growth = 1 + rate * t
    if growth <= 0:
        raise ValueError(f"non-positive discount factor at {t}Y")
    return math.log(growth) / t


def usable_nodes(points):
    """{tenor: CURVE_POINT} -> (sorted (tenor_years, rate), newest as_of_date, dropped tenors)"""
    parsed, dropped = [], []
    for tenor, point in points.items():
        try:
            years, rate = tenor_to_years(tenor), float(point["rate"])
            as_of = date.fromisoformat(point["as_of_date"])
        except (ValueError, KeyError, TypeError, AttributeError, IndexError):
            dropped.append(tenor)
            continue
        if math.isfinite(rate):
            parsed.append((tenor, years, rate, as_of))
        else:
            dropped.append(tenor)
    if not parsed:
        raise ValueError("no usable points")
    newest = max(as_of for *_, as_of in parsed)
    dropped += [tenor for tenor, *_, as_of in parsed if (newest - as_of).days > MAX_AS_OF_LAG_DAYS]
    nodes = sorted((years, rate) for tenor, years, rate, _ in parsed if tenor not in dropped)
    return nodes, newest.isoformat(), sorted(dropped)


def par_to_zero_nodes(par_nodes):
    """Continuous zero rates from par yields (bond-equivalent, semiannual coupons).
    Pillars below 6M are bills (simple interest); from 6M on DFs are bootstrapped on a semiannual grid with par yields
    linearly interpolated between pillars and flat before the first one.
    """
    zero_nodes = [(t, simple_to_zero_rate(rate, t)) for t, rate in par_nodes if t < 0.5]
    coupon_dfs_sum = 0.0
    for period_number in range(1, int(par_nodes[-1][0] * 2 + 1e-9) + 1):
        t = period_number / 2
        par_yield = par_nodes[0][1] if t <= par_nodes[0][0] else interpolate(par_nodes, t)
        if par_yield is None:
            raise ValueError(f"no par yield for {t}Y")
        df = (1 - par_yield / 2 * coupon_dfs_sum) / (1 + par_yield / 2)
        if df <= 0:
            raise ValueError(f"non-positive discount factor at {t}Y")
        coupon_dfs_sum += df
        zero_nodes.append((t, -math.log(df) / t))
    return zero_nodes


def zero_curve(convention, nodes):
    if convention == "PAR_SEMIANNUAL":
        return par_to_zero_nodes(nodes)
    if convention == "OVERNIGHT":
        return [(t, simple_to_zero_rate(rate, t)) for t, rate in nodes]
    return nodes


def discount_factor(zero_nodes, t):
    """exp(-z(t) * t), z linear between nodes and flat before the first one; a single node is flat everywhere"""
    if t <= 0:
        return 1.0
    if t <= zero_nodes[0][0] or len(zero_nodes) == 1:
        zero_rate = zero_nodes[0][1]
    else:
        zero_rate = interpolate(zero_nodes, t)
    if zero_rate is None:
        raise ValueError(f"t={t} beyond the curve")
    return math.exp(-zero_rate * t)


def build_curves(source_curve, points):
    """(discount curve, forward curve, dropped tenors) from {tenor: CURVE_POINT}; ValueError if it cannot be built.
    Discount: rates = DFs. Forward: rates = simple annualized forward of each month, plus the same DFs.
    """
    convention = CONVENTIONS[source_curve]
    nodes, as_of_date, dropped = usable_nodes(points)
    zeros = zero_curve(convention, nodes)
    last_years = MAX_YEARS if convention == "OVERNIGHT" else min(zeros[-1][0], MAX_YEARS)
    months = range(1, int(last_years * 12 + 1e-9) + 1)
    if not months:
        raise ValueError("curve shorter than one month")

    year_fractions = [month / 12 for month in months]
    dfs = [discount_factor(zeros, t) for t in year_fractions]
    forwards = [(previous / df - 1) * 12 for previous, df in zip([1.0, *dfs], dfs)]
    sample = next(iter(points.values()))
    common = {
        "event_type": "CURVE",
        "source_curve": source_curve,
        "provider": sample["provider"],
        "currency": sample["currency"],
        "as_of_date": as_of_date,
        "tenors": [f"{month}M" for month in months],
        "year_fractions": year_fractions,
    }
    rounded_dfs = [round(df, 12) for df in dfs]
    discount = {
        **common,
        "curve_name": f"{source_curve}_DISCOUNT",
        "curve_type": "DISCOUNT_CURVE",
        "rates": rounded_dfs,
        "zero_rates": [round(-math.log(df) / t, 10) for df, t in zip(dfs, year_fractions)],
    }
    forward = {
        **common,
        "curve_name": f"{source_curve}_FORWARD",
        "curve_type": "FORWARD_CURVE",
        "rates": [round(rate, 10) for rate in forwards],
        "discount_factors": rounded_dfs,
    }
    return discount, forward, dropped
