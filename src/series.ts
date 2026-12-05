// A symbol's candles plus every indicator, computed once. All indicators are causal
// (bar i only uses bars 0..i), so precomputing over the whole window never leaks the future.
import type { Candle } from "./types.ts";
import { atr, donchian, ema, relativeVolume, rollingVwap, rsi, sessionVwap, sma } from "./indicators.ts";

export interface Series {
  symbol: string;
  barMs: number;
  candles: Candle[];
  closeTimes: number[];
  close: number[];
  ema9: number[];
  ema20: number[];
  ema50: number[];
  sma5: number[];
  sma50: number[];
  sma200: number[];
  rsi14: number[];
  rsi2: number[];
  atr14: number[];
  vwap: number[]; // session VWAP (intraday) or rolling VWAP (daily / 6h)
  relVol: number[];
  dcUpper: number[];
  dcLower: number[];
  dcExitUpper: number[];
  dcExitLower: number[];
  sessionKeys: string[];
  /** Close of the previous session for each bar (the "yesterday's close" key level). */
  prevSessionClose: number[];
}

export interface SeriesOptions {
  barMs: number;
  /** Close time for a bar; defaults to open time + barMs. Daily stock bars close at 16:00 ET, not 24h later. */
  closeTime?: (t: number) => number;
  sessionKey?: (t: number) => string;
  rollingVwapPeriod?: number;
  channel?: number;
  exitChannel?: number;
}

export function buildSeries(symbol: string, candles: Candle[], o: SeriesOptions): Series {
  const close = candles.map((c) => c.c);
  const closeTime = o.closeTime ?? ((t: number) => t + o.barMs);
  const sessionKey = o.sessionKey ?? ((t: number) => String(Math.floor(t / 86_400_000)));
  const sessionKeys = candles.map((c) => sessionKey(c.t));
  const vwap = o.rollingVwapPeriod ? rollingVwap(candles, o.rollingVwapPeriod) : sessionVwap(candles, sessionKey);
  const dc = donchian(candles, o.channel ?? 20);
  const dcx = donchian(candles, o.exitChannel ?? 10);

  const prevSessionClose: number[] = new Array(candles.length).fill(Number.NaN);
  let lastKey = "";
  let lastClose = Number.NaN;
  let prevClose = Number.NaN;
  for (let i = 0; i < candles.length; i++) {
    const k = sessionKeys[i]!;
    if (k !== lastKey) {
      prevClose = lastClose;
      lastKey = k;
    }
    prevSessionClose[i] = prevClose;
    lastClose = candles[i]!.c;
  }

  return {
    symbol,
    barMs: o.barMs,
    candles,
    closeTimes: candles.map((c) => closeTime(c.t)),
    close,
    ema9: ema(close, 9),
    ema20: ema(close, 20),
    ema50: ema(close, 50),
    sma5: sma(close, 5),
    sma50: sma(close, 50),
    sma200: sma(close, 200),
    rsi14: rsi(close, 14),
    rsi2: rsi(close, 2),
    atr14: atr(candles, 14),
    vwap,
    relVol: relativeVolume(candles, 20),
    dcUpper: dc.upper,
    dcLower: dc.lower,
    dcExitUpper: dcx.upper,
    dcExitLower: dcx.lower,
    sessionKeys,
    prevSessionClose,
  };
}

/** Index of the last bar that has CLOSED at or before `t`, or -1. Binary search. */
export function indexAt(s: Series, t: number): number {
  let lo = 0;
  let hi = s.closeTimes.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.closeTimes[mid]! <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export const ok = (...xs: number[]): boolean => xs.every((x) => Number.isFinite(x));
