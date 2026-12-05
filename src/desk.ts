// The HOLD/FLAT desk: two paper books on the same Bitcoin candles and the same fees.
//
// Both books trade one mean-reversion rule: fair value is the 20-bar average, with bands 2 standard deviations
// above and below. When price stretches past a band and closes back inside it, the book bets on a move back
// toward fair value (target: the average; stop: half an ATR past the stretch bar).
//   - Book A is always on.
//   - Book B gets a call before every round (one 5-minute bar): it measures the last 15 bars' efficiency ratio
//     (how directly price moved from start to finish, 0 to 1). Below 0.40 it calls HOLD and lets the rule run;
//     at 0.40 or above (a clean trend, where fading stretches gets run over) it calls FLAT, closes any trade and
//     sits the round out.
// Replayed fresh over the last 24 hours at every check, so both books always cover the same window.
// Also: the distribution of 5-minute returns, and realized volatility across 5- to 60-minute windows.
// PAPER ONLY: simulated books, no orders.
import type { AccountConfig } from "./config.ts";
import type { Series } from "./series.ts";
import { extra } from "./signals.ts";
import { round } from "./indicators.ts";

export const DESK_SYMBOL = "BTC-USD";
export const ER_BARS = 15;
export const FLAT_AT = 0.4;
const START = 100;
const POSITION_SHARE = 0.5;
const ROUNDS = 288; // 24 hours of 5-minute rounds

export interface DeskBook {
  name: string;
  equity: { t: number; v: number }[];
  netPnl: number;
  fees: number;
  trades: number;
  wins: number;
}
export interface DeskRound {
  t: number;
  er: number;
  call: "HOLD" | "FLAT";
  price: number;
  /** What book B did this round, in words ("", "bought", "sold at target", "closed: FLAT call"). */
  b: string;
  a: string;
  fee: number;
}
export interface DeskReport {
  at: number;
  symbol: string;
  from: number;
  to: number;
  rule: string;
  always: DeskBook;
  gated: DeskBook;
  holdRounds: number;
  flatRounds: number;
  longestFlat: number;
  rounds: DeskRound[];
  histogram: { edges: number[]; counts: number[]; meanBps: number; sdBps: number; n: number };
  volSurface: { windows: number[]; times: number[]; rv: number[][] };
  note: string;
}

export function efficiency(close: number[], i: number, n = ER_BARS): number {
  if (i - n < 0) return Number.NaN;
  let path = 0;
  for (let k = i - n + 1; k <= i; k++) path += Math.abs(close[k]! - close[k - 1]!);
  return path > 0 ? Math.abs(close[i]! - close[i - n]!) / path : 0;
}

interface Pos { side: 1 | -1; qty: number; entry: number; stop: number; feeIn: number }

function book(name: string): DeskBook & { cash: number; pos: Pos | null } {
  return { name, equity: [], netPnl: 0, fees: 0, trades: 0, wins: 0, cash: START, pos: null };
}

export function runDesk(cfg: AccountConfig, s: Series | undefined, now: number): DeskReport | null {
  if (!s || s.close.length < ROUNDS + 40) return null;
  const x = extra(s);
  const feeRate = cfg.fees.takerPct + cfg.fees.spreadPct; // every fill pays taker fee and half the spread
  const slip = cfg.fees.slippagePct;
  const end = s.close.length - 1;
  const start = end - ROUNDS + 1;
  const A = book("Always on");
  const B = book("HOLD/FLAT gated");
  const rounds: DeskRound[] = [];
  let hold = 0, flat = 0, run = 0, longest = 0;

  const close = (bk: ReturnType<typeof book>, px: number): { fee: number; pnl: number } => {
    const p = bk.pos!;
    const fee = p.qty * px * feeRate;
    const pnl = p.side * (px - p.entry) * p.qty - fee - p.feeIn;
    bk.cash += p.side * (px - p.entry) * p.qty + p.qty * p.entry - fee;
    bk.fees += fee;
    bk.trades++;
    if (pnl > 0) bk.wins++;
    bk.pos = null;
    return { fee, pnl };
  };
  const value = (bk: ReturnType<typeof book>, px: number) => bk.cash + (bk.pos ? bk.pos.qty * bk.pos.entry + bk.pos.side * (px - bk.pos.entry) * bk.pos.qty : 0);

  const step = (bk: ReturnType<typeof book>, i: number, allowed: boolean): { did: string; fee: number } => {
    const c = s.candles[i]!, m = x.sma20[i]!, u = x.bbUpper, l = x.bbLower, at = s.atr14[i]!;
    let did = "", fee = 0;
    if (bk.pos) {
      const p = bk.pos;
      const stopHit = p.side > 0 ? c.l <= p.stop : c.h >= p.stop;
      const tgtHit = p.side > 0 ? c.h >= m : c.l <= m;
      if (stopHit) { const r = close(bk, p.stop * (1 - p.side * slip)); fee += r.fee; did = `stopped out ${r.pnl >= 0 ? "+" : "-"}$${Math.abs(r.pnl).toFixed(2)}`; }
      else if (tgtHit) { const r = close(bk, m); fee += r.fee; did = `back to fair value ${r.pnl >= 0 ? "+" : "-"}$${Math.abs(r.pnl).toFixed(2)}`; }
      else if (!allowed) { const r = close(bk, c.c); fee += r.fee; did = `closed on the FLAT call ${r.pnl >= 0 ? "+" : "-"}$${Math.abs(r.pnl).toFixed(2)}`; }
    }
    if (!bk.pos && allowed && [u[i], l[i], u[i - 1], l[i - 1], m, at].every((v) => Number.isFinite(v!))) {
      const pc = s.close[i - 1]!;
      let side: 1 | -1 | 0 = 0, stop = 0;
      if (pc < l[i - 1]! && c.c > l[i]! && m > c.c) { side = 1; stop = c.l - 0.5 * at; }
      else if (pc > u[i - 1]! && c.c < u[i]! && m < c.c) { side = -1; stop = c.h + 0.5 * at; }
      if (side) {
        const eq = value(bk, c.c);
        const qty = (eq * POSITION_SHARE) / c.c;
        const f = qty * c.c * feeRate;
        bk.cash -= qty * c.c + f;
        bk.fees += f;
        fee += f;
        bk.pos = { side, qty, entry: c.c, stop, feeIn: f };
        did = (did ? did + ", then " : "") + (side > 0 ? "bought the stretch below the lower band" : "shorted the stretch above the upper band");
      }
    }
    return { did, fee };
  };

  for (let i = start; i <= end; i++) {
    const er = efficiency(s.close, i - 1); // decided before the round, from closed bars only
    const call: "HOLD" | "FLAT" = Number.isFinite(er) && er >= FLAT_AT ? "FLAT" : "HOLD";
    if (call === "HOLD") { hold++; run = 0; } else { flat++; run++; longest = Math.max(longest, run); }
    const ra = step(A, i, true);
    const rb = step(B, i, call === "HOLD");
    const px = s.close[i]!;
    A.equity.push({ t: s.closeTimes[i]!, v: round(value(A, px), 4) });
    B.equity.push({ t: s.closeTimes[i]!, v: round(value(B, px), 4) });
    rounds.push({ t: s.closeTimes[i]!, er: round(er, 3), call, price: round(px, 2), b: rb.did, a: ra.did, fee: round(rb.fee, 4) });
  }
  for (const bk of [A, B]) bk.netPnl = round(bk.equity[bk.equity.length - 1]!.v - START, 4);

  // Return histogram: 5-minute returns in basis points over the same 24 hours.
  const rets: number[] = [];
  for (let i = start; i <= end; i++) rets.push((s.close[i]! / s.close[i - 1]! - 1) * 1e4);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  const lim = Math.max(5, Math.ceil((Math.abs(mean) + 3 * sd) / 5) * 5);
  const nb = 21, w = (2 * lim) / nb;
  const edges = Array.from({ length: nb + 1 }, (_, k) => round(-lim + k * w, 2));
  const counts = new Array(nb).fill(0);
  for (const r of rets) counts[Math.max(0, Math.min(nb - 1, Math.floor((r + lim) / w)))]++;

  // Realized volatility surface: for windows of 5 to 60 minutes, the annualized volatility of that window's returns
  // over the trailing 2 hours, sampled every hour of the last 24.
  const windows = [5, 10, 15, 30, 45, 60];
  const barMin = Math.round(s.barMs / 60000) || 5;
  const times: number[] = [];
  const rv: number[][] = windows.map(() => []);
  for (let h = 23; h >= 0; h--) {
    const i = end - Math.round((h * 60) / barMin);
    times.push(s.closeTimes[i]!);
    windows.forEach((wm, wi) => {
      const k = Math.max(1, Math.round(wm / barMin));
      const n = Math.max(2, Math.floor(120 / wm));
      const r: number[] = [];
      for (let j = 0; j < n; j++) {
        const a = s.close[i - j * k]!, b = s.close[i - (j + 1) * k]!;
        if (a > 0 && b > 0) r.push(Math.log(a / b));
      }
      const mu = r.reduce((p, q) => p + q, 0) / r.length;
      const v = Math.sqrt(r.reduce((p, q) => p + (q - mu) ** 2, 0) / Math.max(1, r.length - 1));
      rv[wi]!.push(round(v * Math.sqrt((365 * 24 * 60) / wm) * 100, 1));
    });
  }

  const strip = (bk: ReturnType<typeof book>): DeskBook => ({ name: bk.name, equity: bk.equity.filter((_, k) => k % 3 === 0 || k === bk.equity.length - 1), netPnl: bk.netPnl, fees: round(bk.fees, 4), trades: bk.trades, wins: bk.wins });
  return {
    at: now,
    symbol: s.symbol,
    from: s.closeTimes[start]!,
    to: s.closeTimes[end]!,
    rule: "Fair value = 20-bar average; bands 2 standard deviations above and below. Enter when price closes back inside a band; exit at the average or a stop half an ATR past the stretch.",
    always: strip(A),
    gated: strip(B),
    holdRounds: hold,
    flatRounds: flat,
    longestFlat: longest,
    rounds: rounds.slice(-48).reverse(),
    histogram: { edges, counts, meanBps: round(mean, 2), sdBps: round(sd, 2), n: rets.length },
    volSurface: { windows, times, rv },
    note: `Both books start with $${START}, use ${POSITION_SHARE * 100}% of the book per trade, and pay the same Alpaca crypto fees and spread on every fill.`,
  };
}
