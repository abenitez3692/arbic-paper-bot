// Better entries and exits, shared by the two crypto rule sets (VWAP and momentum).
// Every rule here is a setting that is OFF by default. The rule test (ruletest.ts) replays each one
// on real prices after fees and switches it on only if it improves the unseen weeks.
// Paper only: these rules change simulated trades; nothing here can place a real order.
import type { AccountConfig } from "./config.ts";
import type { AccountState, Position, Readings, Side } from "./types.ts";
import { type Series, indexAt, ok } from "./series.ts";
import { closePosition } from "./engine.ts";
import { round } from "./indicators.ts";

type P = Record<string, number | undefined>;

/** The 1-hour trend: price above a rising average of the last 20 hourly closes (sampled from 5-minute bars). */
export function hourTrend(s: Series, i: number, side: Side): boolean {
  const perHour = Math.max(1, Math.round(3_600_000 / s.barMs));
  const need = perHour * 21;
  if (i < need) return false;
  let now = 0, prev = 0;
  for (let k = 0; k < 20; k++) {
    now += s.close[i - k * perHour]!;
    prev += s.close[i - (k + 1) * perHour]!;
  }
  now /= 20;
  prev /= 20;
  const c = s.close[i]!;
  return side === "long" ? c > now && now > prev : c < now && now < prev;
}

/** The 15-minute trigger: the last 15 minutes moved in the trade's direction. */
export function quarterTrigger(s: Series, i: number, side: Side): boolean {
  const n = Math.max(1, Math.round(15 * 60_000 / s.barMs));
  if (i < n) return false;
  const c = s.close[i]!, back = s.close[i - n]!;
  return side === "long" ? c > back : c < back;
}

/** How far Bitcoin moved over the last hour, in percent (NaN when there is no bias feed). */
export function btcHourMovePct(bias: Series | undefined, t: number): number {
  if (!bias) return Number.NaN;
  const i = indexAt(bias, t);
  const perHour = Math.max(1, Math.round(3_600_000 / bias.barMs));
  if (i < perHour) return Number.NaN;
  const c = bias.close[i]!, back = bias.close[i - perHour]!;
  return ok(c, back) && back > 0 ? ((c - back) / back) * 100 : Number.NaN;
}

/**
 * The entry rules. Returns the names of the rules a setup fails (empty = all clear).
 *  - noChaseAtr / noChaseRsi: no chasing. Skip a long more than noChaseAtr ATRs above the 20 EMA, or with RSI over noChaseRsi.
 *  - mtf: 1-hour trend must agree and the last 15 minutes must move the trade's way.
 *  - entryVolMin: the entry candle's volume must be at least this many times average.
 *  - btcDumpPct: no new longs while Bitcoin is down more than this % over the last hour.
 */
export function entryRuleFails(s: Series, i: number, side: Side, p: P, bias: Series | undefined, t: number, market: string): string[] {
  const fails: string[] = [];
  const long = side === "long";
  const c = s.close[i]!, e20 = s.ema20[i]!, at = s.atr14[i]!, rs = s.rsi14[i]!, rv = s.relVol[i]!;
  const chase = p.noChaseAtr ?? 0;
  if (chase > 0 && ok(c, e20, at) && at > 0) {
    const ext = (long ? c - e20 : e20 - c) / at;
    if (ext > chase) fails.push("chasing");
    const hot = p.noChaseRsi ?? 70;
    if (Number.isFinite(rs) && (long ? rs > hot : rs < 100 - hot)) fails.push("overheated");
  }
  if ((p.mtf ?? 0) > 0) {
    if (!hourTrend(s, i, side)) fails.push("hourTrendAgainst");
    if (!quarterTrigger(s, i, side)) fails.push("no15mTrigger");
  }
  const vmin = p.entryVolMin ?? 0;
  if (vmin > 0 && !(rv >= vmin)) fails.push("entryVolume");
  const dump = p.btcDumpPct ?? 0;
  if (dump > 0 && long && market === "crypto") {
    const mv = btcHourMovePct(bias, t);
    if (Number.isFinite(mv) && mv <= -dump) fails.push("btcDumping");
  }
  return fails;
}

/** Breakeven trigger in R (default 1 = the stop moves to entry once the trade is up 1R; 0 = off). */
export const breakevenAt = (p: P): number => p.breakevenR ?? 1;

/**
 * Early exit: a trade that has gone nowhere after staleBars 5-minute steps (best move under staleR x the risk,
 * and not yet at breakeven) is closed instead of waiting for the time stop. Returns true if it closed.
 */
export function staleExit(cfg: AccountConfig, a: AccountState, pos: Position, s: Series, i: number, t: number, version: number, p: P, readings: Readings): boolean {
  const bars = p.staleBars ?? 0;
  if (!(bars > 0) || pos.breakevenArmed || !(pos.initialRisk > 0)) return false;
  if (t - pos.entryTime < bars * 5 * 60_000) return false;
  const long = pos.side === "long";
  const best = long ? pos.bestPrice - pos.entryPrice : pos.entryPrice - pos.bestPrice;
  const need = (p.staleR ?? 0.5) * pos.initialRisk;
  if (best >= need) return false;
  const c = s.close[i]!;
  closePosition(cfg, a, pos, c, "market", t, `Early exit: went nowhere in ${bars * 5} minutes (best move ${round(best / pos.initialRisk, 2)}R, needed ${p.staleR ?? 0.5}R)`, readings, version);
  return true;
}

// ---------------------------------------------------------------- limit entries

export interface PendingEntry {
  symbol: string;
  side: Side;
  /** The limit price: a pullback below (long) or above (short) the signal candle's close. */
  level: number;
  stop: number;
  targetR: number;
  placedAt: number;
  /** The order is cancelled if not filled by this bar close. */
  expiresAt: number;
  reason: string;
  readings: Readings;
}

/** Where the limit rests: limitAtr ATRs back from the close, never past the stop. */
export function limitLevel(side: Side, close: number, stop: number, at: number, limitAtr: number): number | null {
  const long = side === "long";
  const lvl = long ? close - limitAtr * at : close + limitAtr * at;
  if (long ? lvl <= stop : lvl >= stop) return null;
  return lvl;
}

/**
 * Realistic limit fill: only if the bar trades THROUGH the limit by the spread (a touch is not a fill,
 * because other orders at that price are ahead in line).
 */
export function limitFilled(side: Side, level: number, low: number, high: number, spreadPct: number): boolean {
  return side === "long" ? low <= level * (1 - spreadPct) : high >= level * (1 + spreadPct);
}
