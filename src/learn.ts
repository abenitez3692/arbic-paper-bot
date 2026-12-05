// The learning loop. Once a day it studies recent trades and missed setups, proposes small
// changes to one setting at a time, and keeps a change only if it wins on data it was NOT tuned on.
//
// Guardrails against fooling itself (overfitting):
//   1. Walk-forward: tune on the first two thirds of the last 30 days, test on the final third.
//   2. A change must beat the current settings on BOTH windows, with a minimum number of trades.
//   3. Drawdown on the test window may not get worse by more than 2 points.
//   4. One small step per day, inside hard bounds. Safety rails (risk per trade, daily loss stop,
//      position caps) are locked and never touched.
//   5. Every attempt is logged with before/after numbers, adopted or not.
import type { AccountConfig } from "./config.ts";
import { BOUNDS, LOCKED_PARAMS } from "./config.ts";
import type { AccountState, Metrics, ParamChange, Trade } from "./types.ts";
import type { RawData } from "./feeds.ts";
import { replay, metrics } from "./backtest.ts";
import { round } from "./indicators.ts";

export interface LearnResult {
  change: ParamChange | null;
  params: Record<string, number>;
  notes: string[];
}

const MIN_TUNE_TRADES = 5;
const MIN_TEST_TRADES = 3;
const MAX_DD_WORSEN = 2;
const MIN_TUNE_GAIN = 0.25;
const MAX_CANDIDATES = 14;
const FINALISTS = 3;

interface Candidate {
  key: string;
  to: number;
  why: string;
  priority: number;
}

/** Plain-English hints from the bot's own record: which settings to try first, and which way. */
/** Crypto symbols look like BTC-USD; stock and options symbols don't. Used to keep crypto-shift trades out of stock learning. */
const marketOfSymbol = (symbol: string): "crypto" | "other" => (symbol.endsWith("-USD") ? "crypto" : "other");

export function hints(accounts: AccountState[], params: Record<string, number>, market?: string): Candidate[] {
  const own = (symbol: string): boolean => market == null || (market === "crypto") === (marketOfSymbol(symbol) === "crypto");
  const out: Candidate[] = [];
  const missed = accounts.flatMap((a) => a.missed).filter((m) => m.outcome && own(m.symbol));
  const byFilter = new Map<string, { n: number; wins: number }>();
  for (const m of missed) {
    const s = byFilter.get(m.blockedBy) ?? { n: 0, wins: 0 };
    s.n++;
    if (m.outcome === "would_win") s.wins++;
    byFilter.set(m.blockedBy, s);
  }
  const loosened = (filter: string, key: string, dir: 1 | -1, label: string) => {
    const s = byFilter.get(filter);
    const b = BOUNDS[key];
    if (!s || !b || s.n < 5 || params[key] == null) return;
    const share = s.wins / s.n;
    if (share < 0.55) return;
    out.push({ key, to: params[key]! + dir * b[2], why: `${s.wins} of ${s.n} setups skipped for ${label} would have hit their target`, priority: share });
  };
  loosened("relVolume", "minRelVol", -1, "low volume");
  loosened("rsiBand", "rsiLongMax", 1, "RSI out of range");
  loosened("rsiBand", "rsiShortMin", -1, "RSI out of range");

  const trades: Trade[] = accounts.flatMap((a) => a.trades).filter((t) => (market == null || t.market === market) && t.strategyId !== "practice"); // practice trades were opened on request, not by the rules
  const riskPct = (t: Trade): number => {
    const stop = Number(t.entryReadings.stop);
    return Number.isFinite(stop) && t.entryPrice > 0 ? (Math.abs(t.entryPrice - stop) / t.entryPrice) * 100 : Number.NaN;
  };
  const losers = trades.filter((t) => t.netPnl < 0 && Number.isFinite(riskPct(t)));
  const winners = trades.filter((t) => t.netPnl > 0 && Number.isFinite(riskPct(t)));
  if (params.targetR != null && BOUNDS.targetR && losers.length >= 5) {
    const gaveBack = losers.filter((t) => t.maxFavorablePct >= riskPct(t)).length;
    if (gaveBack / losers.length >= 0.4)
      out.push({ key: "targetR", to: params.targetR - BOUNDS.targetR[2], why: `${gaveBack} of ${losers.length} losing trades were up a full 1R before turning`, priority: gaveBack / losers.length });
  }
  if (params.targetR != null && BOUNDS.targetR && winners.length >= 5) {
    const ran = winners.filter((t) => t.maxFavorablePct >= riskPct(t) * params.targetR! * 1.5).length;
    if (ran / winners.length >= 0.5)
      out.push({ key: "targetR", to: params.targetR + BOUNDS.targetR[2], why: `${ran} of ${winners.length} winners kept running well past the target`, priority: ran / winners.length });
  }
  if (params.stopAtr != null && BOUNDS.stopAtr && losers.length >= 5) {
    const quick = losers.filter((t) => t.holdMinutes <= 15 && t.maxFavorablePct < riskPct(t) * 0.25).length;
    if (quick / losers.length >= 0.5)
      out.push({ key: "stopAtr", to: params.stopAtr + BOUNDS.stopAtr[2], why: `${quick} of ${losers.length} losers were stopped within 15 minutes, a sign the stop is too tight`, priority: quick / losers.length });
  }
  return out;
}

function clampToBounds(key: string, v: number): number | null {
  const b = BOUNDS[key];
  if (!b) return null;
  const [min, max, step] = b;
  const snapped = Math.round(v / step) * step;
  const x = round(Math.min(max, Math.max(min, snapped)), 4);
  return x;
}

/** Hint-driven candidates first, then a one-step nudge up and down for every tunable setting. */
export function candidates(params: Record<string, number>, fromHints: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  const add = (c: Candidate) => {
    if (LOCKED_PARAMS.has(c.key) || params[c.key] == null) return;
    const to = clampToBounds(c.key, c.to);
    if (to == null || to === params[c.key]) return;
    const id = `${c.key}=${to}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ ...c, to });
  };
  for (const h of [...fromHints].sort((x, y) => y.priority - x.priority)) add(h);
  for (const key of Object.keys(params)) {
    const b = BOUNDS[key];
    if (!b) continue;
    add({ key, to: params[key]! + b[2], why: "routine check one step higher", priority: 0 });
    add({ key, to: params[key]! - b[2], why: "routine check one step lower", priority: 0 });
  }
  return out.slice(0, MAX_CANDIDATES);
}

function beats(a: Metrics, b: Metrics, margin: number): boolean {
  return a.score > b.score + margin;
}

/**
 * Runs the walk-forward test over (from, to] and returns the settings to use next.
 * `recent` is the bot's own record (live and backtest) used only to order the candidates.
 */
export async function learn(
  cfg: AccountConfig,
  raw: RawData,
  params: Record<string, number>,
  version: number,
  from: number,
  to: number,
  recent: AccountState[],
  now: number,
): Promise<LearnResult> {
  const split = from + Math.round(((to - from) * 2) / 3);
  const notes: string[] = [];
  const runTune = async (p: Record<string, number>) => metrics(await replay(cfg, p, raw, from, split, version));
  const runTest = async (p: Record<string, number>) => metrics(await replay(cfg, p, raw, split, to, version));

  const baseTune = await runTune(params);
  const baseTest = await runTest(params);
  notes.push(`Current settings: ${baseTune.trades} trades / score ${baseTune.score} on the tuning window, ${baseTest.trades} trades / score ${baseTest.score} on the test window.`);

  const pool = candidates(params, hints(recent, params, cfg.market));
  const tuned: { c: Candidate; m: Metrics }[] = [];
  for (const c of pool) {
    const m = await runTune({ ...params, [c.key]: c.to });
    if (m.trades >= MIN_TUNE_TRADES && beats(m, baseTune, MIN_TUNE_GAIN)) tuned.push({ c, m });
  }
  tuned.sort((x, y) => y.m.score - x.m.score);
  if (tuned.length === 0) {
    notes.push(`Tried ${pool.length} small changes; none beat the current settings on the tuning window. No change.`);
    return { change: null, params, notes };
  }

  let best: { c: Candidate; tune: Metrics; test: Metrics } | null = null;
  for (const { c, m } of tuned.slice(0, FINALISTS)) {
    const test = await runTest({ ...params, [c.key]: c.to });
    if (!best || test.score > best.test.score) best = { c, tune: m, test };
  }
  if (!best) return { change: null, params, notes };

  const passes =
    best.test.trades >= MIN_TEST_TRADES && beats(best.test, baseTest, 0) && best.test.maxDrawdownPct <= baseTest.maxDrawdownPct + MAX_DD_WORSEN;
  const from_ = params[best.c.key]!;
  const reasonParts = [`${best.c.key} ${from_} → ${best.c.to} (${best.c.why}).`];
  if (passes) reasonParts.push("Better on both the tuning days and the unseen test days, so it was adopted.");
  else if (best.test.trades < MIN_TEST_TRADES) reasonParts.push(`Rejected: only ${best.test.trades} trades on the test days, too few to trust.`);
  else if (!beats(best.test, baseTest, 0)) reasonParts.push("Rejected: it looked better on the tuning days but not on the unseen test days (likely overfitting).");
  else reasonParts.push("Rejected: it made the worst drop on the test days more than 2 points deeper.");

  const change: ParamChange = {
    version: passes ? version + 1 : version,
    time: now,
    accountId: cfg.id,
    changed: { [best.c.key]: { from: from_, to: best.c.to } },
    reason: reasonParts.join(" "),
    tuneBefore: baseTune,
    tuneAfter: best.tune,
    validateBefore: baseTest,
    validateAfter: best.test,
    adopted: passes,
  };
  notes.push(change.reason);
  return { change, params: passes ? { ...params, [best.c.key]: best.c.to } : params, notes };
}
