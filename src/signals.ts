// Ten day-trading strategies found on GitHub, rewritten here from their published rules
// (their code is not downloaded or run). Each works on 5-minute bars for crypto and/or stocks.
// Every strategy shares the same risk handling: size by risk, no leverage, stop always set,
// breakeven at +1R, stocks flat before the close, crypto time stop.
import type { Readings, Side } from "./types.ts";
import type { Series } from "./series.ts";
import { ema, sma } from "./indicators.ts";
import { et, MIN } from "./time.ts";
import { round } from "./indicators.ts";

export type LabMarket = "crypto" | "stock";

export interface Entry {
  side: Side;
  stop: number;
  target: number | null;
  why: string;
  readings: Readings;
}

export interface SignalStrategy {
  id: string;
  name: string;
  /** One plain-English line. */
  summary: string;
  source: string;
  license: string;
  /** "revert" = a mean-reversion strategy (fades moves); the market-mode rule lets it trade only when the market is choppy. */
  regime?: "revert";
  /** "rules" = rewritten from code under that license; "idea" = repo has no license, so only the published idea is used. */
  use: "rules" | "idea";
  markets: LabMarket[];
  entry(s: Series, x: Extra, i: number, market: LabMarket): Entry | null;
  /** Strategy-specific exit on a closed bar; return a reason to close. May also trail `pos.stop` via the returned stop. */
  exit?(s: Series, x: Extra, i: number, side: Side, entryTime: number): { close?: string; stop?: number } | null;
}

// ------------------------------------------------------------- extra indicators (computed once per series)

export interface Extra {
  sma10: number[];
  sma20: number[];
  sma21: number[];
  sma60: number[];
  bbUpper: number[];
  bbLower: number[];
  kcUpper: number[];
  kcLower: number[];
  sqzMom: number[];
  macd12_26: number[]; // histogram
  macd40_60: number[];
  macd13_21: number[];
  psar: number[];
  psarUp: boolean[];
  haOpen: number[];
  haClose: number[];
  haHigh: number[];
  haLow: number[];
  /** Index of the first bar of each bar's session, and per-session aggregates. */
  sessionStart: number[];
  /** Dual Thrust range from the previous 5 completed sessions. */
  dtRange: number[];
  /** Opening range (first 15 minutes) of the session, known from the 3rd bar on. */
  orHigh: number[];
  orLow: number[];
}

const cache = new WeakMap<Series, Extra>();

function stdev(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(Number.NaN);
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    let sq = 0;
    for (let k = i - period + 1; k <= i; k++) {
      sum += values[k]!;
      sq += values[k]! * values[k]!;
    }
    const mean = sum / period;
    out[i] = Math.sqrt(Math.max(0, sq / period - mean * mean));
  }
  return out;
}

function macdHist(close: number[], fast: number, slow: number, signal = 9): number[] {
  const f = ema(close, fast);
  const s = ema(close, slow);
  const line = close.map((_, i) => f[i]! - s[i]!);
  const firstValid = line.findIndex((v) => Number.isFinite(v));
  const sig = new Array<number>(close.length).fill(Number.NaN);
  if (firstValid >= 0) {
    const e = ema(line.slice(firstValid), signal);
    for (let i = 0; i < e.length; i++) sig[firstValid + i] = e[i]!;
  }
  return line.map((v, i) => v - sig[i]!);
}

/** Wilder's Parabolic SAR (step 0.02, max 0.2). */
function parabolicSar(s: Series): { sar: number[]; up: boolean[] } {
  const c = s.candles;
  const sar = new Array<number>(c.length).fill(Number.NaN);
  const up = new Array<boolean>(c.length).fill(true);
  if (c.length < 3) return { sar, up };
  let isUp = c[1]!.c >= c[0]!.c;
  let af = 0.02;
  let ep = isUp ? Math.max(c[0]!.h, c[1]!.h) : Math.min(c[0]!.l, c[1]!.l);
  let cur = isUp ? Math.min(c[0]!.l, c[1]!.l) : Math.max(c[0]!.h, c[1]!.h);
  for (let i = 2; i < c.length; i++) {
    cur = cur + af * (ep - cur);
    if (isUp) {
      cur = Math.min(cur, c[i - 1]!.l, c[i - 2]!.l);
      if (c[i]!.l < cur) {
        isUp = false;
        cur = ep;
        ep = c[i]!.l;
        af = 0.02;
      } else if (c[i]!.h > ep) {
        ep = c[i]!.h;
        af = Math.min(0.2, af + 0.02);
      }
    } else {
      cur = Math.max(cur, c[i - 1]!.h, c[i - 2]!.h);
      if (c[i]!.h > cur) {
        isUp = true;
        cur = ep;
        ep = c[i]!.h;
        af = 0.02;
      } else if (c[i]!.l < ep) {
        ep = c[i]!.l;
        af = Math.min(0.2, af + 0.02);
      }
    }
    sar[i] = cur;
    up[i] = isUp;
  }
  return { sar, up };
}

export function extra(s: Series): Extra {
  const hit = cache.get(s);
  if (hit) return hit;
  const c = s.candles;
  const close = s.close;
  const n = c.length;
  const sma20 = sma(close, 20);
  const sd20 = stdev(close, 20);
  const ema20 = ema(close, 20);
  const bbUpper = sma20.map((m, i) => m + 2 * sd20[i]!);
  const bbLower = sma20.map((m, i) => m - 2 * sd20[i]!);
  const kcUpper = ema20.map((m, i) => m + 1.5 * s.atr14[i]!);
  const kcLower = ema20.map((m, i) => m - 1.5 * s.atr14[i]!);
  // Squeeze momentum: close minus the average of the 20-bar channel midpoint and the 20-bar mean.
  const sqzMom = close.map((v, i) => {
    if (i < 19) return Number.NaN;
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = i - 19; k <= i; k++) {
      hi = Math.max(hi, c[k]!.h);
      lo = Math.min(lo, c[k]!.l);
    }
    return v - ((hi + lo) / 2 + sma20[i]!) / 2;
  });
  const { sar, up } = parabolicSar(s);

  const haOpen = new Array<number>(n).fill(Number.NaN);
  const haClose = new Array<number>(n).fill(Number.NaN);
  const haHigh = new Array<number>(n).fill(Number.NaN);
  const haLow = new Array<number>(n).fill(Number.NaN);
  for (let i = 0; i < n; i++) {
    const b = c[i]!;
    haClose[i] = (b.o + b.h + b.l + b.c) / 4;
    haOpen[i] = i === 0 ? (b.o + b.c) / 2 : (haOpen[i - 1]! + haClose[i - 1]!) / 2;
    haHigh[i] = Math.max(b.h, haOpen[i]!, haClose[i]!);
    haLow[i] = Math.min(b.l, haOpen[i]!, haClose[i]!);
  }

  // Sessions: start index, session OHLC, Dual Thrust range from the 5 previous sessions, opening range.
  const sessionStart = new Array<number>(n).fill(0);
  const sessions: { hi: number; lo: number; close: number }[] = [];
  const dtRange = new Array<number>(n).fill(Number.NaN);
  const orHigh = new Array<number>(n).fill(Number.NaN);
  const orLow = new Array<number>(n).fill(Number.NaN);
  let start = 0;
  let sHi = -Infinity;
  let sLo = Infinity;
  for (let i = 0; i < n; i++) {
    if (i > 0 && s.sessionKeys[i] !== s.sessionKeys[i - 1]) {
      sessions.push({ hi: sHi, lo: sLo, close: c[i - 1]!.c });
      start = i;
      sHi = -Infinity;
      sLo = Infinity;
    }
    sessionStart[i] = start;
    sHi = Math.max(sHi, c[i]!.h);
    sLo = Math.min(sLo, c[i]!.l);
    if (sessions.length >= 5) {
      const last5 = sessions.slice(-5);
      const hh = Math.max(...last5.map((x) => x.hi));
      const ll = Math.min(...last5.map((x) => x.lo));
      const hc = Math.max(...last5.map((x) => x.close));
      const lc = Math.min(...last5.map((x) => x.close));
      dtRange[i] = Math.max(hh - lc, hc - ll);
    }
    if (i - start >= 2) {
      let h = -Infinity;
      let l = Infinity;
      for (let k = start; k <= start + 2; k++) {
        h = Math.max(h, c[k]!.h);
        l = Math.min(l, c[k]!.l);
      }
      orHigh[i] = h;
      orLow[i] = l;
    }
  }

  const x: Extra = {
    sma10: sma(close, 10),
    sma20,
    sma21: sma(close, 21),
    sma60: sma(close, 60),
    bbUpper,
    bbLower,
    kcUpper,
    kcLower,
    sqzMom,
    macd12_26: macdHist(close, 12, 26),
    macd40_60: macdHist(close, 40, 60),
    macd13_21: macdHist(close, 13, 21),
    psar: sar,
    psarUp: up,
    haOpen,
    haClose,
    haHigh,
    haLow,
    sessionStart,
    dtRange,
    orHigh,
    orLow,
  };
  cache.set(s, x);
  return x;
}

const fin = (...v: number[]) => v.every((z) => Number.isFinite(z));
const r6 = (v: number) => round(v, 6);
const utcMinutes = (t: number) => {
  const d = new Date(t);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
/** Minutes since the session opened (stocks: 9:30 ET; crypto: 00:00 UTC), at the bar's close. */
function sessionMinute(s: Series, i: number, market: LabMarket): number {
  const t = s.closeTimes[i]!;
  return market === "stock" ? et(t).minutes - 570 : utcMinutes(t);
}

// ------------------------------------------------------------- the ten strategies

export const SIGNALS: SignalStrategy[] = [
  {
    id: "dual-thrust",
    name: "Dual Thrust",
    summary: "Buys a break above the session open plus half the 5-session range; shorts a break below. Flat by day end.",
    source: "github.com/je-suis-tm/quant-trading (Dual Thrust backtest.py)",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const st = x.sessionStart[i]!;
      if (i === st) return null;
      const open = s.candles[st]!.o;
      const rg = x.dtRange[i]!;
      const c = s.close[i]!, pc = s.close[i - 1]!;
      if (!fin(rg, open) || rg <= 0) return null;
      const up = open + 0.5 * rg, dn = open - 0.5 * rg;
      const readings = { price: r6(c), sessionOpen: r6(open), range5: r6(rg), upper: r6(up), lower: r6(dn) };
      if (pc <= up && c > up) return { side: "long", stop: open, target: null, why: `Dual Thrust: closed above ${r6(up)} (open + 0.5 x 5-session range)`, readings };
      if (pc >= dn && c < dn) return { side: "short", stop: open, target: null, why: `Dual Thrust: closed below ${r6(dn)} (open - 0.5 x 5-session range)`, readings };
      return null;
    },
  },
  {
    id: "london-breakout",
    name: "London Breakout",
    summary: "Crypto: trades the first break of the last hour before London opens, 0.5% stop and target, skips overshoots over 1%.",
    source: "github.com/je-suis-tm/quant-trading (London Breakout backtest.py)",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto"],
    entry(s, _x, i) {
      const m = utcMinutes(s.closeTimes[i]!);
      if (m <= 8 * 60 || m > 8 * 60 + 30) return null; // first 30 minutes after 08:00 UTC
      // Range: the 07:00-08:00 UTC hour of the same day.
      const day = s.sessionKeys[i];
      let hi = -Infinity, lo = Infinity;
      for (let k = i; k >= 0 && s.sessionKeys[k] === day; k--) {
        const bm = utcMinutes(s.closeTimes[k]!);
        if (bm > 7 * 60 && bm <= 8 * 60) {
          hi = Math.max(hi, s.candles[k]!.h);
          lo = Math.min(lo, s.candles[k]!.l);
        }
      }
      if (!fin(hi, lo)) return null;
      const c = s.close[i]!, pc = s.close[i - 1]!;
      const readings = { price: r6(c), rangeHigh: r6(hi), rangeLow: r6(lo) };
      if (pc <= hi && c > hi && c < hi * 1.01) return { side: "long", stop: c * 0.995, target: c * 1.005, why: `London breakout: broke the pre-London high ${r6(hi)}`, readings };
      if (pc >= lo && c < lo && c > lo * 0.99) return { side: "short", stop: c * 1.005, target: c * 0.995, why: `London breakout: broke the pre-London low ${r6(lo)}`, readings };
      return null;
    },
    exit(s, _x, i) {
      return utcMinutes(s.closeTimes[i]!) >= 17 * 60 ? { close: "London close (17:00 UTC)" } : null;
    },
  },
  {
    id: "opening-range",
    name: "Opening Range Breakout",
    summary: "Trades a close beyond the first 15 minutes' high or low on above-average volume; stop at the range middle, 2R target.",
    source: "Toby Crabel, 'Day Trading with Short Term Price Patterns and Opening Range Breakout' (1990); e.g. github.com/vedntp/pj_orb_backtester",
    license: "none (idea only)",
    use: "idea",
    markets: ["crypto", "stock"],
    entry(s, x, i, market) {
      const sm = sessionMinute(s, i, market);
      if (sm < 15 || sm > 120) return null; // first two hours after the range forms
      const hi = x.orHigh[i]!, lo = x.orLow[i]!;
      const c = s.close[i]!, pc = s.close[i - 1]!;
      if (!fin(hi, lo) || s.relVol[i]! < 1.2) return null;
      const mid = (hi + lo) / 2;
      const readings = { price: r6(c), orHigh: r6(hi), orLow: r6(lo), relVolume: round(s.relVol[i]!, 2) };
      if (pc <= hi && c > hi) return { side: "long", stop: mid, target: c + 2 * (c - mid), why: `Opening range breakout above ${r6(hi)} on ${round(s.relVol[i]!, 1)}x volume`, readings };
      if (pc >= lo && c < lo) return { side: "short", stop: mid, target: c - 2 * (mid - c), why: `Opening range breakdown below ${r6(lo)} on ${round(s.relVol[i]!, 1)}x volume`, readings };
      return null;
    },
  },
  {
    id: "intraday-reversal",
    regime: "revert",
    name: "Intraday Reversal",
    summary: "Fades crosses of the 1-hour average (60 five-minute bars) between 10 AM and 3 PM New York; out by 3 PM.",
    source: "github.com/QuantConnect/Lean (Algorithm.Python/Alphas/IntradayReversalCurrencyMarketsAlpha.py)",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const m = et(s.closeTimes[i]!).minutes;
      if (m < 600 || m >= 900) return null;
      const avg = x.sma60[i]!, pavg = x.sma60[i - 1]!;
      const c = s.close[i]!, pc = s.close[i - 1]!, at = s.atr14[i]!;
      if (!fin(avg, pavg, at)) return null;
      const readings = { price: r6(c), sma60: r6(avg), atr14: r6(at) };
      if (pc >= pavg && c < avg) return { side: "long", stop: c - 2 * at, target: null, why: `Intraday reversal: dropped below the 1-hour average ${r6(avg)}, betting on a snap back`, readings };
      if (pc <= pavg && c > avg) return { side: "short", stop: c + 2 * at, target: null, why: `Intraday reversal: rose above the 1-hour average ${r6(avg)}, betting on a snap back`, readings };
      return null;
    },
    exit(s, _x, i) {
      return et(s.closeTimes[i]!).minutes >= 900 ? { close: "3:00 PM New York exit (per the original rules)" } : null;
    },
  },
  {
    id: "momentum-gappers",
    name: "Momentum Gappers",
    summary: "Stocks up 4%+ that break their first-15-minute high with rising MACD; stop under the swing low, 3x target.",
    source: "github.com/alpacahq/Momentum-Trading-Example",
    license: "none (idea only)",
    use: "idea",
    markets: ["stock"],
    entry(s, x, i, market) {
      const sm = sessionMinute(s, i, market);
      if (sm < 15 || sm > 59) return null;
      const st = x.sessionStart[i]!;
      const c = s.close[i]!, pc = s.prevSessionClose[i]!, orh = x.orHigh[i]!;
      const h = x.macd12_26, h2 = x.macd40_60;
      if (!fin(pc, orh, h[i]!, h[i - 1]!, h[i - 2]!, h2[i]!, h2[i - 1]!)) return null;
      const gap = c / pc - 1;
      if (gap < 0.04 || c <= orh) return null;
      if (!(h[i]! >= 0 && h[i]! > h[i - 1]! && h[i - 1]! > h[i - 2]! && h2[i]! >= 0 && h2[i]! > h2[i - 1]!)) return null;
      let swing = Infinity;
      for (let k = Math.max(st, i - 6); k < i; k++) swing = Math.min(swing, s.candles[k]!.l);
      const stop = Number.isFinite(swing) && swing < c ? swing - 0.01 : c * 0.95;
      const readings = { price: r6(c), gapPct: round(gap * 100, 2), first15High: r6(orh), macd12_26Hist: r6(h[i]!), macd40_60Hist: r6(h2[i]!) };
      return { side: "long", stop, target: c + 3 * (c - stop), why: `Momentum gapper: up ${round(gap * 100, 1)}% and above the first-15-minute high ${r6(orh)} with MACD rising`, readings };
    },
    exit(s, x, i) {
      return fin(x.macd13_21[i]!) && x.macd13_21[i]! <= 0 ? { close: "MACD (13/21) turned down" } : null;
    },
  },
  {
    id: "parabolic-sar",
    name: "Parabolic SAR",
    summary: "Goes long when the SAR dots flip below price and short when they flip above; the SAR is the trailing stop.",
    source: "github.com/je-suis-tm/quant-trading (Parabolic SAR backtest.py)",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const sar = x.psar[i]!;
      if (!fin(sar, x.psar[i - 1]!) || s.relVol[i]! < 1) return null;
      const c = s.close[i]!;
      const readings = { price: r6(c), sar: r6(sar), relVolume: round(s.relVol[i]!, 2) };
      if (x.psarUp[i] && !x.psarUp[i - 1]) return { side: "long", stop: sar, target: null, why: `Parabolic SAR flipped below price (${r6(sar)})`, readings };
      if (!x.psarUp[i] && x.psarUp[i - 1]) return { side: "short", stop: sar, target: null, why: `Parabolic SAR flipped above price (${r6(sar)})`, readings };
      return null;
    },
    exit(_s, x, i, side) {
      const sar = x.psar[i]!;
      if (!fin(sar)) return null;
      if ((side === "long") !== x.psarUp[i]) return { close: "Parabolic SAR flipped" };
      return { stop: sar };
    },
  },
  {
    id: "macd-cross",
    name: "MACD crossover",
    summary: "Long when the 10-bar average crosses above the 21-bar average, short on the reverse; exits on the opposite cross.",
    source: "github.com/je-suis-tm/quant-trading (MACD Oscillator backtest.py)",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const f = x.sma10, sl = x.sma21, at = s.atr14[i]!;
      if (!fin(f[i]!, sl[i]!, f[i - 1]!, sl[i - 1]!, at)) return null;
      const c = s.close[i]!;
      const readings = { price: r6(c), sma10: r6(f[i]!), sma21: r6(sl[i]!), atr14: r6(at) };
      if (f[i - 1]! <= sl[i - 1]! && f[i]! > sl[i]!) return { side: "long", stop: c - 2 * at, target: null, why: "10-bar average crossed above the 21-bar average", readings };
      if (f[i - 1]! >= sl[i - 1]! && f[i]! < sl[i]!) return { side: "short", stop: c + 2 * at, target: null, why: "10-bar average crossed below the 21-bar average", readings };
      return null;
    },
    exit(_s, x, i, side) {
      const f = x.sma10[i]!, sl = x.sma21[i]!;
      if (!fin(f, sl)) return null;
      return (side === "long" ? f < sl : f > sl) ? { close: "Averages crossed back" } : null;
    },
  },
  {
    id: "bollinger-reversal",
    regime: "revert",
    name: "Bollinger reversal",
    summary: "Buys a close back inside the lower band, shorts a close back inside the upper band; target the middle band.",
    source: "github.com/je-suis-tm/quant-trading (Bollinger Bands Pattern Recognition backtest.py), simplified",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const u = x.bbUpper, l = x.bbLower, m = x.sma20[i]!, at = s.atr14[i]!;
      const c = s.close[i]!, pc = s.close[i - 1]!, b = s.candles[i]!;
      if (!fin(u[i]!, l[i]!, u[i - 1]!, l[i - 1]!, m, at)) return null;
      const readings = { price: r6(c), bbUpper: r6(u[i]!), bbLower: r6(l[i]!), bbMiddle: r6(m) };
      if (pc < l[i - 1]! && c > l[i]! && m > c) return { side: "long", stop: b.l - 0.5 * at, target: m, why: `Closed back inside the lower Bollinger Band ${r6(l[i]!)}`, readings };
      if (pc > u[i - 1]! && c < u[i]! && m < c) return { side: "short", stop: b.h + 0.5 * at, target: m, why: `Closed back inside the upper Bollinger Band ${r6(u[i]!)}`, readings };
      return null;
    },
  },
  {
    id: "heikin-ashi",
    name: "Heikin-Ashi trend",
    summary: "Rides two strong smoothed candles in a row (no wick against the move); exits on the first opposite candle.",
    source: "github.com/je-suis-tm/quant-trading (Heikin-Ashi backtest.py)",
    license: "Apache-2.0",
    use: "rules",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const o = x.haOpen, c = x.haClose, h = x.haHigh, l = x.haLow, at = s.atr14[i]!;
      if (!fin(o[i]!, c[i]!, o[i - 1]!, c[i - 1]!, o[i - 2]!, c[i - 2]!, at)) return null;
      const bull = (k: number) => c[k]! > o[k]! && Math.abs(l[k]! - Math.min(o[k]!, c[k]!)) < 1e-12;
      const bear = (k: number) => c[k]! < o[k]! && Math.abs(h[k]! - Math.max(o[k]!, c[k]!)) < 1e-12;
      const px = s.close[i]!;
      const readings = { price: r6(px), haOpen: r6(o[i]!), haClose: r6(c[i]!), atr14: r6(at) };
      if (bull(i) && bull(i - 1) && !(c[i - 2]! > o[i - 2]!)) return { side: "long", stop: px - 2 * at, target: null, why: "Two strong bullish Heikin-Ashi candles after a down candle", readings };
      if (bear(i) && bear(i - 1) && !(c[i - 2]! < o[i - 2]!)) return { side: "short", stop: px + 2 * at, target: null, why: "Two strong bearish Heikin-Ashi candles after an up candle", readings };
      return null;
    },
    exit(_s, x, i, side) {
      const up = x.haClose[i]! > x.haOpen[i]!;
      return (side === "long" ? !up : up) ? { close: "Heikin-Ashi candle turned against the trade" } : null;
    },
  },
  {
    id: "ttm-squeeze",
    name: "TTM Squeeze",
    summary: "After 6+ quiet bars (Bollinger Bands inside the Keltner channel), trades the breakout in the momentum's direction.",
    source: "John Carter's squeeze; e.g. github.com/hackingthemarkets/ttm-squeeze",
    license: "none (idea only)",
    use: "idea",
    markets: ["crypto", "stock"],
    entry(s, x, i) {
      const inSqz = (k: number) => x.bbUpper[k]! < x.kcUpper[k]! && x.bbLower[k]! > x.kcLower[k]!;
      if (!fin(x.bbUpper[i]!, x.kcUpper[i]!, x.sqzMom[i]!, x.sqzMom[i - 1]!, s.atr14[i]!)) return null;
      if (inSqz(i) || !inSqz(i - 1)) return null; // fires on the first bar out of the squeeze
      for (let k = i - 6; k < i; k++) if (k < 0 || !inSqz(k)) return null;
      const c = s.close[i]!, at = s.atr14[i]!, mom = x.sqzMom[i]!, pm = x.sqzMom[i - 1]!;
      const readings = { price: r6(c), momentum: r6(mom), atr14: r6(at) };
      if (mom > 0 && mom > pm) return { side: "long", stop: c - 1.5 * at, target: c + 3 * at, why: "Squeeze fired with rising upward momentum", readings };
      if (mom < 0 && mom < pm) return { side: "short", stop: c + 1.5 * at, target: c - 3 * at, why: "Squeeze fired with rising downward momentum", readings };
      return null;
    },
    exit(_s, x, i, side) {
      const m = x.sqzMom, k = i;
      if (!fin(m[k]!, m[k - 1]!, m[k - 2]!)) return null;
      const fading = side === "long" ? m[k]! < m[k - 1]! && m[k - 1]! < m[k - 2]! : m[k]! > m[k - 1]! && m[k - 1]! > m[k - 2]!;
      return fading ? { close: "Squeeze momentum faded two bars in a row" } : null;
    },
  },
];

export function signalById(id: string): SignalStrategy | undefined {
  return SIGNALS.find((x) => x.id === id);
}

export const LAB_MIN = MIN;
