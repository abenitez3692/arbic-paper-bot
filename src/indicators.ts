import type { Candle } from "./types.ts";

/** Exponential moving average of closes. Returns NaN until enough bars exist. */
export function ema(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(Number.NaN);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i] ?? 0;
  let prev = seed / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = (values[i] ?? prev) * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function sma(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(Number.NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i] ?? 0;
    if (i >= period) sum -= values[i - period] ?? 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(Number.NaN);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = (values[i] ?? 0) - (values[i - 1] ?? 0);
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < values.length; i++) {
    const d = (values[i] ?? 0) - (values[i - 1] ?? 0);
    avgG = (avgG * (period - 1) + Math.max(d, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

/** Wilder's Average True Range. */
export function atr(c: Candle[], period: number): number[] {
  const out: number[] = new Array(c.length).fill(Number.NaN);
  if (c.length <= period) return out;
  const tr: number[] = c.map((b, i) => {
    if (i === 0) return b.h - b.l;
    const pc = c[i - 1]!.c;
    return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  });
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i] ?? 0;
  let prev = sum / period;
  out[period] = prev;
  for (let i = period + 1; i < c.length; i++) {
    prev = (prev * (period - 1) + (tr[i] ?? 0)) / period;
    out[i] = prev;
  }
  return out;
}

/**
 * Session-anchored VWAP: resets whenever `sessionKey` changes between bars.
 * Uses the typical price (H+L+C)/3, the standard definition.
 */
export function sessionVwap(c: Candle[], sessionKey: (t: number) => string): number[] {
  const out: number[] = new Array(c.length).fill(Number.NaN);
  let key = "";
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < c.length; i++) {
    const b = c[i]!;
    const k = sessionKey(b.t);
    if (k !== key) {
      key = k;
      pv = 0;
      vol = 0;
    }
    const tp = (b.h + b.l + b.c) / 3;
    pv += tp * b.v;
    vol += b.v;
    out[i] = vol > 0 ? pv / vol : tp;
  }
  return out;
}

/** Rolling VWAP over the last `period` bars (used on daily / 6-hour bars as the trend baseline). */
export function rollingVwap(c: Candle[], period: number): number[] {
  const out: number[] = new Array(c.length).fill(Number.NaN);
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < c.length; i++) {
    const b = c[i]!;
    pv += ((b.h + b.l + b.c) / 3) * b.v;
    vol += b.v;
    if (i >= period) {
      const o = c[i - period]!;
      pv -= ((o.h + o.l + o.c) / 3) * o.v;
      vol -= o.v;
    }
    if (i >= period - 1) out[i] = vol > 0 ? pv / vol : Number.NaN;
  }
  return out;
}

/** Highest high / lowest low of the `period` bars BEFORE bar i (excludes bar i). */
export function donchian(c: Candle[], period: number): { upper: number[]; lower: number[] } {
  const upper: number[] = new Array(c.length).fill(Number.NaN);
  const lower: number[] = new Array(c.length).fill(Number.NaN);
  for (let i = period; i < c.length; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period; j < i; j++) {
      hi = Math.max(hi, c[j]!.h);
      lo = Math.min(lo, c[j]!.l);
    }
    upper[i] = hi;
    lower[i] = lo;
  }
  return { upper, lower };
}

/** Bar volume divided by the average volume of the previous `period` bars. */
export function relativeVolume(c: Candle[], period: number): number[] {
  const out: number[] = new Array(c.length).fill(Number.NaN);
  let sum = 0;
  for (let i = 0; i < c.length; i++) {
    if (i >= period) {
      const avg = sum / period;
      out[i] = avg > 0 ? c[i]!.v / avg : Number.NaN;
      sum -= c[i - period]!.v;
    }
    sum += c[i]!.v;
  }
  return out;
}

export function round(n: number, dp = 4): number {
  if (!Number.isFinite(n)) return n;
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
