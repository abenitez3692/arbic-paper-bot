// Turns raw public market data into the StepContext each account's rules read.
// Raw candles are fetched once and kept, so the learning loop can replay the same
// history many times with different settings without asking the data source again.
import type { AccountConfig } from "./config.ts";
import { BAR_MINUTES } from "./config.ts";
import type { Candle } from "./types.ts";
import type { StepContext } from "./strategies.ts";
import { type OptionChain, cboeChain, coinbaseCandles, yahooCandles } from "./data.ts";
import { buildSeries, type Series } from "./series.ts";
import { cryptoSessionKey, stockSessionKey, DAY, MIN, HOUR } from "./time.ts";

export interface RawData {
  /** Primary bars per symbol (5-minute, 6-hour or daily, depending on the strategy). */
  primary: Record<string, Candle[]>;
  /** Daily bars per underlying (options account only). */
  daily: Record<string, Candle[]>;
  /** Market-bias symbol (intraday accounts only): BTC-USD for crypto, QQQ for stocks. */
  biasSymbol: string | null;
  fetchedAt: number;
  /** Symbols whose feed failed on this fetch, with the reason. */
  failures: Record<string, string>;
}

const FIVE_MIN = 5 * MIN;
/** Bar length of the quick accounts: 5 minutes on Netlify, 1 minute on a computer with BAR_MINUTES=1. */
const QUICK_BAR = BAR_MINUTES * MIN;
const isQuick = (cfg: AccountConfig): boolean => cfg.strategy === "vwap_intraday" || cfg.strategy === "momentum_intraday";
const SIX_HOURS = 6 * HOUR;

/** Yahoo daily bars are stamped at the 9:30 ET open; the bar is only final at the 16:00 close. */
const dailyStockClose = (t: number): number => t + 390 * MIN;

export function biasSymbolFor(cfg: AccountConfig): string | null {
  if (!isQuick(cfg)) return null;
  return cfg.market === "crypto" ? "BTC-USD" : "QQQ";
}

/** Smallest Yahoo range string that covers `days` days back. */
function yahooRange(days: number, interval: "1m" | "5m" | "1d"): string {
  if (interval === "1m") {
    if (days <= 1) return "1d";
    if (days <= 5) return "5d";
    return "7d"; // Yahoo serves 1-minute bars for the last 7 days only
  }
  if (interval === "5m") {
    if (days <= 1) return "1d";
    if (days <= 5) return "5d";
    if (days <= 30) return "1mo";
    return "60d"; // Yahoo serves 5-minute bars for the last 60 days only
  }
  if (days <= 365) return "1y";
  if (days <= 730) return "2y";
  return "5y";
}

async function each<T>(symbols: string[], fn: (s: string) => Promise<T>, failures: Record<string, string>): Promise<Record<string, T>> {
  const out: Record<string, T> = {};
  for (const s of symbols) {
    try {
      out[s] = await fn(s);
    } catch (e) {
      failures[s] = e instanceof Error ? e.message : String(e);
    }
  }
  return out;
}

/**
 * Fetches everything an account needs to evaluate bars that close in (from, to].
 * `from` is pushed back automatically for indicator warm-up (20-day VWAP, 200-day SMA, etc.).
 */
export async function fetchRaw(cfg: AccountConfig, from: number, to: number): Promise<RawData> {
  const failures: Record<string, string> = {};
  const biasSymbol = biasSymbolFor(cfg);
  const symbols = [...cfg.universe];
  if (biasSymbol && !symbols.includes(biasSymbol)) symbols.push(biasSymbol);
  const nowDays = (Date.now() - from) / DAY;
  let primary: Record<string, Candle[]> = {};
  let daily: Record<string, Candle[]> = {};

  switch (cfg.strategy) {
    case "vwap_intraday":
    case "momentum_intraday": {
      // 3 extra days: yesterday's close, the 20-bar relative-volume baseline and the opening-range history.
      const start = from - 3 * DAY;
      const iv = BAR_MINUTES === 1 ? "1m" : "5m";
      // Stocks Fast trades the 23/5 hours, so it takes pre-market, after-hours and overnight bars; Stocks Momentum trades regular hours only.
      const extended = cfg.strategy === "vwap_intraday";
      if (cfg.market === "crypto") primary = await each(symbols, (s) => coinbaseCandles(s, BAR_MINUTES * 60, start, to), failures);
      else primary = await each(symbols, (s) => yahooCandles(s, iv, yahooRange(nowDays + 4, iv), extended), failures);
      break;
    }
    case "vwap_trend_6h": {
      // 60 extra days so the 20-bar channel and 20-bar rolling VWAP are warm on the first evaluated bar.
      primary = await each(symbols, (s) => coinbaseCandles(s, 21600, from - 60 * DAY, to), failures);
      break;
    }
    case "vwap_trend_daily": {
      // The 200-day average needs about 10 months of history before the first evaluated day.
      primary = await each(symbols, (s) => yahooCandles(s, "1d", yahooRange(nowDays + 320, "1d")), failures);
      break;
    }
    case "vwap_options": {
      primary = await each(symbols, (s) => yahooCandles(s, "5m", yahooRange(nowDays + 4, "5m")), failures);
      daily = await each(symbols, (s) => yahooCandles(s, "1d", yahooRange(nowDays + 120, "1d")), failures);
      break;
    }
  }
  return { primary, daily, biasSymbol, fetchedAt: Date.now(), failures };
}

/** Builds indicator series from raw candles using the account's current settings. */
export function buildContext(cfg: AccountConfig, raw: RawData, params: Record<string, number>, live: boolean): StepContext {
  const series: Record<string, Series> = {};
  const daily: Record<string, Series> = {};
  let bias: Series | undefined;

  for (const [sym, candles] of Object.entries(raw.primary)) {
    if (candles.length === 0) continue;
    let s: Series;
    switch (cfg.strategy) {
      case "vwap_intraday":
        s = buildSeries(sym, candles, { barMs: QUICK_BAR, sessionKey: cfg.market === "crypto" ? cryptoSessionKey : stockSessionKey });
        break;
      case "momentum_intraday":
        s = buildSeries(sym, candles, {
          barMs: QUICK_BAR,
          sessionKey: cfg.market === "crypto" ? cryptoSessionKey : stockSessionKey,
          // Breakout window is set in 5-minute bars; on 1-minute bars it covers the same clock time.
          channel: Math.round((params.breakoutBars ?? 12) * (5 / BAR_MINUTES)),
        });
        break;
      case "vwap_trend_6h":
        s = buildSeries(sym, candles, {
          barMs: SIX_HOURS,
          sessionKey: cryptoSessionKey,
          rollingVwapPeriod: params.vwapPeriod ?? 20,
          channel: params.channel ?? 20,
          exitChannel: params.exitChannel ?? 10,
        });
        break;
      case "vwap_trend_daily":
        s = buildSeries(sym, candles, { barMs: DAY, closeTime: dailyStockClose, sessionKey: stockSessionKey, rollingVwapPeriod: params.vwapPeriod ?? 20 });
        break;
      case "vwap_options":
        s = buildSeries(sym, candles, { barMs: FIVE_MIN, sessionKey: stockSessionKey });
        break;
    }
    if (sym === raw.biasSymbol) bias = s;
    if (cfg.universe.includes(sym)) series[sym] = s;
  }
  for (const [sym, candles] of Object.entries(raw.daily)) {
    if (candles.length === 0) continue;
    daily[sym] = buildSeries(sym, candles, { barMs: DAY, closeTime: dailyStockClose, sessionKey: stockSessionKey, rollingVwapPeriod: params.vwapPeriod ?? 20 });
  }

  const ctx: StepContext = { series, live, ...(bias ? { bias } : {}) };
  if (cfg.strategy === "vwap_options") ctx.daily = daily;
  if (live && cfg.strategy === "vwap_options") ctx.getChain = chainCache();
  return ctx;
}

/** Cboe chains cached for 60 seconds, so several checks in one pass share one download. */
function chainCache(): (symbol: string) => Promise<OptionChain | null> {
  const cache = new Map<string, { at: number; chain: OptionChain | null }>();
  return async (symbol: string) => {
    const hit = cache.get(symbol);
    if (hit && Date.now() - hit.at < 60_000) return hit.chain;
    let chain: OptionChain | null = null;
    try {
      chain = await cboeChain(symbol);
    } catch {
      chain = null;
    }
    cache.set(symbol, { at: Date.now(), chain });
    return chain;
  };
}

/** Bar length of an account's primary series. */
export function barMsFor(cfg: AccountConfig): number {
  if (cfg.strategy === "vwap_trend_6h") return SIX_HOURS;
  if (cfg.strategy === "vwap_trend_daily") return DAY;
  if (isQuick(cfg)) return QUICK_BAR;
  return FIVE_MIN;
}
