// Protections every account shares: the market-mood filter (choppy markets and big news events),
// sizing by how wild the market is moving, and the drawdown brake.
// PAPER ONLY: these decide whether a simulated trade is taken and how big it is. Nothing here trades.
import type { AccountState } from "./types.ts";
import type { Series } from "./series.ts";
import { equity } from "./engine.ts";
import { et } from "./time.ts";
import { round } from "./indicators.ts";

// ------------------------------------------------------------- big news events

/**
 * Fed rate-decision days (the second day of each FOMC meeting; statement at 2:00 PM New York).
 * Source: federalreserve.gov/monetarypolicy/fomccalendars.htm and the Fed's Nov 12, 2026 release (checked 2026-12-05).
 * Oct 27, 2027 is left out: the Fed says that meeting announces no policy decision.
 */
export const FOMC_DECISION_DAYS = [
  "2026-12-09",
  "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-11-17",
];

/** CPI release days (8:30 AM New York). Source: bls.gov/schedule/news_release/cpi.htm (checked 2026-12-05). */
export const CPI_DAYS = [
  "2026-12-10",
  "2027-01-13", "2027-02-11", "2027-03-10", "2027-04-13", "2027-05-12", "2027-06-10",
  "2027-07-14", "2027-08-11", "2027-09-14", "2027-10-14", "2027-11-10", "2027-12-10",
];

/** Sit-out windows, New York time: CPI 8:00 to 10:30 AM, Fed decision 1:00 to 4:30 PM. */
const CPI_WINDOW = [8 * 60, 10 * 60 + 30] as const;
const FOMC_WINDOW = [13 * 60, 16 * 60 + 30] as const;

/** The news event whose sit-out window covers time t, or null. With wholeDay, any time on that New York date counts. */
export function newsEvent(t: number, wholeDay = false): string | null {
  const p = et(t);
  const d = p.date;
  const m = p.minutes;
  if (CPI_DAYS.includes(d) && (wholeDay || (m >= CPI_WINDOW[0] && m < CPI_WINDOW[1]))) return "CPI inflation report";
  if (FOMC_DECISION_DAYS.includes(d) && (wholeDay || (m >= FOMC_WINDOW[0] && m < FOMC_WINDOW[1]))) return "Fed rate decision";
  return null;
}

// ------------------------------------------------------------- choppy markets

/**
 * Efficiency ratio over `n` bars: net move divided by the total distance travelled.
 * Near 1 = price moved in a straight line; near 0 = it went back and forth (chop).
 */
export function efficiencyRatio(s: Series, i: number, n = 20): number {
  if (i < n) return Number.NaN;
  let path = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const a = s.close[k - 1]!, b = s.close[k]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN;
    path += Math.abs(b - a);
  }
  if (path <= 0) return 0;
  return Math.abs(s.close[i]! - s.close[i - n]!) / path;
}

/** Minimum efficiency ratio to trade: below this the market counts as choppy. */
export const CHOP_MIN_ER = 0.12;
/** The high-selectivity test asks for a clearly trending market. */
export const SELECTIVE_MIN_ER = 0.25;

// ------------------------------------------------------------- volatility sizing

/**
 * Trade-size multiplier from how wild the market is moving: today's ATR (as % of price) against its
 * typical level over the last 100 bars. Calm or normal = 1; twice as wild = 0.5 (never below 0.5).
 */
export function volScale(s: Series, i: number, lookback = 100): number {
  const cur = s.atr14[i]! / s.close[i]!;
  if (!Number.isFinite(cur) || cur <= 0) return 1;
  const vals: number[] = [];
  for (let k = Math.max(0, i - lookback); k < i; k++) {
    const v = s.atr14[k]! / s.close[k]!;
    if (Number.isFinite(v) && v > 0) vals.push(v);
  }
  if (vals.length < 20) return 1;
  vals.sort((x, y) => x - y);
  const median = vals[Math.floor(vals.length / 2)]!;
  return round(Math.max(0.5, Math.min(1, median / cur)), 3);
}

// ------------------------------------------------------------- drawdown brake

/** Down 10% from the account's high: trades are half size. Down 20%: quarter size. */
export function drawdownScale(a: AccountState): { scale: number; ddPct: number } {
  let peak = a.startingBalance;
  for (const p of a.equityCurve) peak = Math.max(peak, p.equity);
  const eq = equity(a);
  const dd = peak > 0 ? Math.max(0, (peak - eq) / peak) : 0;
  return { scale: dd >= 0.2 ? 0.25 : dd >= 0.1 ? 0.5 : 1, ddPct: round(dd * 100, 2) };
}
