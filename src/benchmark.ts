// Beat-the-market score: every account is compared with simply buying and holding Bitcoin (crypto
// accounts) or the S&P 500 through SPY (stock and options accounts) over the same time.
// Read-only public prices. PAPER ONLY.
import type { AccountConfig } from "./config.ts";
import type { AccountState, BotState, Candle } from "./types.ts";
import type { Series } from "./series.ts";
import type { StepContext } from "./strategies.ts";
import { coinbaseCandles, yahooCandles } from "./data.ts";
import { netProfit } from "./engine.ts";
import { round } from "./indicators.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;

export const benchSymbolFor = (cfg: AccountConfig): string => (cfg.market === "crypto" ? "BTC-USD" : "SPY");
export const benchName = (symbol: string): string => (symbol === "BTC-USD" ? "holding Bitcoin" : "holding the S&P 500 (SPY)");

interface PricePoints {
  times: number[]; // time each price is known (bar close)
  prices: number[];
}

function fromSeries(s: Series): PricePoints {
  return { times: s.closeTimes, prices: s.close };
}

function fromCandles(c: Candle[], barMs: number): PricePoints {
  return { times: c.map((x) => x.t + barMs), prices: c.map((x) => x.c) };
}

/** Last price known at or before t; if the data starts after t (within 2 days), the first price. */
function priceAt(p: PricePoints, t: number): { price: number; at: number } | null {
  let best = -1;
  for (let i = 0; i < p.times.length; i++) {
    if (p.times[i]! <= t && Number.isFinite(p.prices[i]!)) best = i;
    else if (p.times[i]! > t) break;
  }
  if (best >= 0) return { price: p.prices[best]!, at: p.times[best]! };
  const first = p.prices.findIndex(Number.isFinite);
  if (first >= 0 && p.times[first]! - t < 2 * DAY) return { price: p.prices[first]!, at: p.times[first]! };
  return null;
}

function latest(p: PricePoints): { price: number; at: number } | null {
  for (let i = p.times.length - 1; i >= 0; i--) if (Number.isFinite(p.prices[i]!)) return { price: p.prices[i]!, at: p.times[i]! };
  return null;
}

/** Collects every series for a symbol from this check's contexts, finest bars first. */
function findSeries(ctxs: StepContext[], symbol: string): Series[] {
  const out: Series[] = [];
  for (const c of ctxs) {
    if (c.series[symbol]) out.push(c.series[symbol]!);
    if (c.daily?.[symbol]) out.push(c.daily[symbol]!);
    if (c.bias?.symbol === symbol) out.push(c.bias);
  }
  return out.sort((x, y) => x.barMs - y.barMs);
}

async function fetchPoints(symbol: string, since: number): Promise<PricePoints> {
  if (symbol === "BTC-USD") return fromCandles(await coinbaseCandles("BTC-USD", 3600, since - 2 * HOUR, Date.now()), HOUR);
  return fromCandles(await yahooCandles(symbol, "1d", "3mo"), 6.5 * HOUR);
}

/** Sets each account's benchmark start price (once) and latest price, from this check's data or one small fetch. */
export async function updateBenchmarks(state: BotState, accounts: { cfg: AccountConfig; a: AccountState }[], ctxs: StepContext[], now: number): Promise<void> {
  const fetched: Record<string, PricePoints | null> = {};
  for (const { cfg, a } of accounts) {
    const symbol = benchSymbolFor(cfg);
    const startAt = a.cashFlows[0]?.time ?? a.equityCurve[0]?.t ?? now;
    const sources: PricePoints[] = findSeries(ctxs, symbol).map(fromSeries);
    const needStart = !a.bench || a.bench.symbol !== symbol;
    const stale = !a.bench || now - a.bench.lastAt > 6 * HOUR;
    let start = needStart ? sources.map((p) => priceAt(p, startAt)).find((x) => x != null) ?? null : null;
    let last = sources.map(latest).filter((x): x is { price: number; at: number } => x != null).sort((x, y) => y.at - x.at)[0] ?? null;
    if ((needStart && !start) || (!last && stale)) {
      if (!(symbol in fetched)) {
        try {
          fetched[symbol] = await fetchPoints(symbol, startAt);
        } catch {
          fetched[symbol] = null;
        }
      }
      const f = fetched[symbol];
      if (f) {
        if (needStart && !start) start = priceAt(f, startAt);
        if (!last) last = latest(f);
      }
    }
    if (needStart) {
      if (!start || !last) continue;
      a.bench = { symbol, startPrice: start.price, startAt: start.at, lastPrice: last.price, lastAt: last.at };
    } else if (last && a.bench && last.at >= a.bench.lastAt) {
      a.bench.lastPrice = last.price;
      a.bench.lastAt = last.at;
    }
  }
}

export interface VsMarket {
  symbol: string;
  name: string;
  accountPct: number;
  marketPct: number | null;
  beats: boolean | null;
  since: number | null;
}

/** The account's return since it started against holding the benchmark over the same time. */
export function vsMarket(cfg: AccountConfig, a: AccountState): VsMarket {
  const symbol = a.bench?.symbol ?? benchSymbolFor(cfg);
  const accountPct = a.startingBalance ? round((netProfit(a) / a.startingBalance) * 100, 2) : 0;
  const marketPct = a.bench && a.bench.startPrice > 0 ? round((a.bench.lastPrice / a.bench.startPrice - 1) * 100, 2) : null;
  return { symbol, name: benchName(symbol), accountPct, marketPct, beats: marketPct == null ? null : accountPct > marketPct, since: a.bench?.startAt ?? null };
}

/** Buy-and-hold return (%) of the candles over (from, to]: first open in the window to the last close. */
export function windowReturn(candles: Candle[] | undefined, from: number, to: number): number | null {
  if (!candles?.length) return null;
  const inWin = candles.filter((c) => c.t >= from && c.t <= to && Number.isFinite(c.o) && Number.isFinite(c.c));
  if (inWin.length < 2) return null;
  return round((inWin[inWin.length - 1]!.c / inWin[0]!.o - 1) * 100, 2);
}
