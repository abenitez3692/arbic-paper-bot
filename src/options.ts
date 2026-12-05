// Option pricing helpers. Live trades use real (15-minute delayed) Cboe bid/ask.
// The backtest has no free historical option quotes, so it MODELS prices with Black-Scholes
// on the underlying's real price history. Every modeled trade is labeled "modeled".
import type { OptionChain, OptionQuote } from "./data.ts";
import type { OptionContractRef } from "./types.ts";
import { DAY } from "./time.ts";

/** Standard normal CDF (clean form). */
export function N(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export function bsPrice(type: "call" | "put", S: number, K: number, years: number, sigma: number, r = 0.04): number {
  if (years <= 0 || sigma <= 0) return Math.max(0, type === "call" ? S - K : K - S);
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * years) / (sigma * Math.sqrt(years));
  const d2 = d1 - sigma * Math.sqrt(years);
  return type === "call" ? S * N(d1) - K * Math.exp(-r * years) * N(d2) : K * Math.exp(-r * years) * N(-d2) - S * N(-d1);
}

export function bsDelta(type: "call" | "put", S: number, K: number, years: number, sigma: number, r = 0.04): number {
  if (years <= 0 || sigma <= 0) return type === "call" ? (S > K ? 1 : 0) : S < K ? -1 : 0;
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * years) / (sigma * Math.sqrt(years));
  return type === "call" ? N(d1) : N(d1) - 1;
}

/** Annualized close-to-close volatility from daily closes. */
export function realizedVol(closes: number[], lookback = 20): number {
  const xs = closes.slice(-lookback - 1);
  const rets: number[] = [];
  for (let i = 1; i < xs.length; i++) rets.push(Math.log(xs[i]! / xs[i - 1]!));
  if (rets.length < 5) return 0.5;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v * 252);
}

export const yearsTo = (expiry: string, now: number): number => Math.max(0, (Date.parse(`${expiry}T21:00:00Z`) - now) / (365 * DAY));
export const daysTo = (expiry: string, now: number): number => (Date.parse(`${expiry}T21:00:00Z`) - now) / DAY;

function strikeStep(price: number): number {
  if (price < 25) return 0.5;
  if (price < 200) return 1;
  return 5;
}

/** Friday expiries between minDte and maxDte, nearest to 30 days first. */
function candidateExpiries(now: number, minDte: number, maxDte: number): string[] {
  const out: string[] = [];
  for (let d = Math.ceil(minDte); d <= maxDte; d++) {
    const dt = new Date(now + d * DAY);
    if (dt.getUTCDay() === 5) out.push(dt.toISOString().slice(0, 10));
  }
  return out.sort((a, b) => Math.abs(daysTo(a, now) - 30) - Math.abs(daysTo(b, now) - 30));
}

export interface PickedContract {
  ref: OptionContractRef;
  ask: number;
  bid: number;
  delta: number;
  iv: number;
}

/** Spread assumed on modeled quotes: 5% of the option's value (at least 2 cents wide). */
export function modeledQuote(type: "call" | "put", S: number, K: number, expiry: string, sigma: number, now: number): { bid: number; ask: number; mid: number } {
  const mid = bsPrice(type, S, K, yearsTo(expiry, now), sigma);
  const half = Math.max(0.01, mid * 0.025);
  return { bid: Math.max(0, Math.round((mid - half) * 100) / 100), ask: Math.round((mid + half) * 100) / 100, mid };
}

export function occSymbol(root: string, expiry: string, type: "call" | "put", strike: number): string {
  const [y, m, d] = expiry.split("-");
  return `${root}${y!.slice(2)}${m}${d}${type === "call" ? "C" : "P"}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

export interface PickRules {
  minDte: number;
  maxDte: number;
  minDelta: number;
  maxDelta: number;
  maxCost: number; // dollars for one contract including fee
  feePerContract: number;
}

/** Picks a contract from a real Cboe chain: liquid, inside the delta band, affordable. */
export function pickFromChain(chain: OptionChain, type: "call" | "put", now: number, r: PickRules): PickedContract | null {
  const fits = chain.quotes.filter((q: OptionQuote) => {
    const dte = daysTo(q.expiry, now);
    const absDelta = Math.abs(q.delta);
    return (
      q.type === type &&
      dte >= r.minDte &&
      dte <= r.maxDte &&
      absDelta >= r.minDelta &&
      absDelta <= r.maxDelta &&
      q.bid > 0 &&
      q.ask * 100 + r.feePerContract <= r.maxCost &&
      (q.ask - q.bid) / q.ask <= 0.25 && // skip very wide markets
      q.openInterest >= 50
    );
  });
  fits.sort((a, b) => Math.abs(Math.abs(a.delta) - 0.45) - Math.abs(Math.abs(b.delta) - 0.45) || b.openInterest - a.openInterest);
  const q = fits[0];
  if (!q) return null;
  return {
    ref: { occ: q.occ, underlying: chain.underlying, type, strike: q.strike, expiry: q.expiry, pricing: "quoted" },
    ask: q.ask,
    bid: q.bid,
    delta: q.delta,
    iv: q.iv,
  };
}

/** Picks a modeled contract (backtest, or live when the Cboe feed is down). */
export function pickModeled(underlying: string, S: number, sigma: number, type: "call" | "put", now: number, r: PickRules): PickedContract | null {
  const step = strikeStep(S);
  for (const expiry of candidateExpiries(now, r.minDte, r.maxDte)) {
    const yrs = yearsTo(expiry, now);
    const strikes: number[] = [];
    for (let k = Math.floor((S * 0.7) / step) * step; k <= S * 1.3; k += step) strikes.push(Math.round(k * 100) / 100);
    const choices = strikes
      .map((K) => ({ K, delta: bsDelta(type, S, K, yrs, sigma), q: modeledQuote(type, S, K, expiry, sigma, now) }))
      .filter((c) => Math.abs(c.delta) >= r.minDelta && Math.abs(c.delta) <= r.maxDelta && c.q.ask > 0.02 && c.q.ask * 100 + r.feePerContract <= r.maxCost)
      .sort((a, b) => Math.abs(Math.abs(a.delta) - 0.45) - Math.abs(Math.abs(b.delta) - 0.45));
    const c = choices[0];
    if (c) {
      return {
        ref: { occ: occSymbol(underlying, expiry, type, c.K), underlying, type, strike: c.K, expiry, pricing: "modeled" },
        ask: c.q.ask,
        bid: c.q.bid,
        delta: c.delta,
        iv: sigma,
      };
    }
  }
  return null;
}
