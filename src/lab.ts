// The strategy lab. Each of the ten GitHub strategies (signals.ts) trades its own simulated $100
// account, on the same crypto and stock lists and with the same fees as the two fast accounts.
// Every day the lab is replayed over the last 30 days: the first 20 days are the "earlier" window
// and the last 10 days are the "unseen" window. A strategy is ranked only if it made money on BOTH,
// with enough trades on the unseen days to mean something. The fast accounts then also trade the
// top 3 per market. PAPER ONLY: nothing here can reach a broker or exchange account.
import { ACCOUNTS, type AccountConfig } from "./config.ts";
import type { AccountState, Metrics, Position, Readings } from "./types.ts";
import { closePosition, markPrice, newAccount, openPosition, rollDay, accrueBorrow, recordEquity, equity } from "./engine.ts";
import { barAt, canEnter, exitIfHit, sizeByRisk, snapshot, resolveMissed, stepTimes, type StepContext } from "./strategies.ts";
import { SIGNALS, extra, signalById, type LabMarket, type SignalStrategy } from "./signals.ts";
import type { Series } from "./series.ts";
import { metrics } from "./backtest.ts";
import { CHOP_MIN_ER, SELECTIVE_MIN_ER, efficiencyRatio, newsEvent, volScale } from "./guards.ts";
import { buildContext, type RawData } from "./feeds.ts";
import { et, inRegularSession, DAY } from "./time.ts";
import { round } from "./indicators.ts";

type P = Record<string, number>;

/** Shared risk rules for every lab account (and for top-3 trades inside the fast accounts). */
export const LAB_PARAMS: P = {
  riskPct: 0.01,
  maxPositionPct: 0.5,
  maxOpen: 2,
  dailyLossPct: 0.03,
  maxConsecLosses: 3,
  maxHoldBars: 72, // crypto time stop: 6 hours of 5-minute bars
};

export const LAB_EARLIER_DAYS = 20;
export const LAB_UNSEEN_DAYS = 10;
export const LAB_TOP_N = 3;
/** Minimum trades in each window before a strategy can be ranked. */
export const LAB_MIN_TRADES = { earlier: 5, unseen: 3 };

export interface LabAccount {
  cfg: AccountConfig;
  sig: SignalStrategy;
  market: LabMarket;
}

function baseFor(market: LabMarket): AccountConfig {
  const id = market === "crypto" ? "crypto-fast" : "stocks-fast";
  const base = ACCOUNTS.find((a) => a.id === id);
  if (!base) throw new Error(`missing base account ${id}`);
  return base;
}

/** The fast account whose price data a lab market shares. */
export const labBaseId = (market: LabMarket): string => baseFor(market).id;

export const LAB: LabAccount[] = SIGNALS.flatMap((sig) =>
  sig.markets.map((market) => {
    const base = baseFor(market);
    const cfg: AccountConfig = {
      ...base,
      id: `lab-${sig.id}-${market}`,
      name: `${sig.name} (${market === "crypto" ? "crypto" : "stocks"})`,
    };
    return { cfg, sig, market };
  }),
);

export function labById(id: string): LabAccount | undefined {
  return LAB.find((l) => l.cfg.id === id);
}

// ---------------------------------------------------------------- shared trade handling

/** Manages one open position that a lab strategy opened: stop/target, breakeven at +1R, the strategy's own exit, end of day, time stop. */
function manage(cfg: AccountConfig, a: AccountState, pos: Position, sig: SignalStrategy, s: Series, i: number, t: number, p: P, version: number): void {
  const b = s.candles[i]!;
  markPrice(a, pos.symbol, b.c, b.h, b.l);
  if (exitIfHit(cfg, a, pos, s, i, t, version)) return;
  const long = pos.side === "long";
  const fav = long ? b.h - pos.entryPrice : pos.entryPrice - b.l;
  if (!pos.breakevenArmed && pos.initialRisk > 0 && fav >= pos.initialRisk) {
    pos.breakevenArmed = true;
    pos.stop = long ? Math.max(pos.stop, pos.entryPrice) : Math.min(pos.stop, pos.entryPrice);
  }
  const x = extra(s);
  const own = sig.exit?.(s, x, i, pos.side, pos.entryTime) ?? null;
  if (own?.stop != null && Number.isFinite(own.stop)) {
    // A trailing stop may only tighten, never loosen.
    pos.stop = long ? Math.max(pos.stop, own.stop) : Math.min(pos.stop, own.stop);
  }
  const readings: Readings = { ...snapshot(s, i), strategy: sig.name };
  if (own?.close) {
    closePosition(cfg, a, pos, b.c, "market", t, `${sig.name}: ${own.close}`, readings, version);
    return;
  }
  if (cfg.market === "stock" && et(t).minutes >= 15 * 60 + 55) {
    closePosition(cfg, a, pos, b.c, "market", t, "End of day: flat before the 4:00 PM close", readings, version);
    return;
  }
  if (cfg.market !== "stock" && (t - pos.entryTime) / s.barMs >= p.maxHoldBars!) {
    closePosition(cfg, a, pos, b.c, "market", t, `Time stop: held ${Math.round((t - pos.entryTime) / 3_600_000)} hours`, readings, version);
  }
}

function entryWindowOpen(market: LabMarket, t: number): boolean {
  if (market === "crypto") return true;
  const m = et(t).minutes;
  return inRegularSession(t - 1) && m >= 9 * 60 + 45 && m <= 15 * 60 + 30;
}

/** Tries one strategy's entry on one symbol. Returns true if a position was opened. */
function tryEntry(cfg: AccountConfig, a: AccountState, sig: SignalStrategy, market: LabMarket, s: Series, i: number, t: number, p: P, tag: string): boolean {
  const e = sig.entry(s, extra(s), i, market);
  if (!e) return false;
  if (e.side === "short" && !cfg.allowShort) return false;
  const c = s.close[i]!;
  const long = e.side === "long";
  // A stop on the wrong side of price (or at it) means the signal is not tradable.
  if (!Number.isFinite(e.stop) || (long ? e.stop >= c : e.stop <= c)) return false;
  if (e.target != null && (long ? e.target <= c : e.target >= c)) return false;
  // Market-mood filter: no new trades around big news events. Trend strategies sit out choppy markets.
  // Market mode (revertGate on): mean-reversion strategies do the opposite and trade only when the market is NOT clearly trending.
  const er = efficiencyRatio(s, i);
  const revert = sig.regime === "revert" && (p[`revertGate_${market}`] ?? 0) > 0;
  const wrongMarket = Number.isFinite(er) && (revert ? er >= SELECTIVE_MIN_ER : er < CHOP_MIN_ER);
  if (wrongMarket || newsEvent(t)) return false;
  const qty = sizeByRisk(a, cfg, c, e.stop, p.riskPct!, p.maxPositionPct!, t, volScale(s, i));
  if (qty <= 0) return false;
  const reason = `${long ? "LONG" : "SHORT"} ${s.symbol}${tag}: ${sig.name}. ${e.why}. Stop ${round(e.stop, 6)}${e.target != null ? `, target ${round(e.target, 6)}` : ", no fixed target"}.`;
  const readings: Readings = { ...snapshot(s, i), ...e.readings, strategy: sig.name, stop: round(e.stop, 6), ...(e.target != null ? { target: round(e.target, 6) } : {}) };
  return openPosition(a, { cfg, symbol: s.symbol, side: e.side, qty, price: c, style: "market", time: t, stop: e.stop, target: e.target, reason, readings, strategyId: sig.id }) != null;
}

/** One closed bar for one lab account. */
export function stepLab(lab: LabAccount, a: AccountState, ctx: StepContext, t: number, version: number): void {
  const { cfg, sig, market } = lab;
  const p: P = { ...LAB_PARAMS, ...ctx.labRules };
  rollDay(a, t);
  accrueBorrow(cfg, a, t);
  for (const pos of [...a.positions]) {
    const s = ctx.series[pos.symbol];
    const i = barAt(s, t);
    if (s && i >= 0) manage(cfg, a, pos, sig, s, i, t, p, version);
  }
  if (entryWindowOpen(market, t) && !canEnter(a, p)) {
    for (const sym of cfg.universe) {
      if (a.positions.some((x) => x.symbol === sym)) continue;
      const s = ctx.series[sym];
      const i = barAt(s, t);
      if (!s || i < 2) continue;
      if (tryEntry(cfg, a, sig, market, s, i, t, p, "")) break; // one new trade per bar
    }
  }
  recordEquity(a, t);
}

/**
 * Inside a fast account: manage positions the top-ranked strategies opened, then let each of them
 * look for a new trade. They share the account's cash, open-position limit and daily loss stop.
 */
export function stepEnsemble(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): void {
  const market: LabMarket = cfg.market === "crypto" ? "crypto" : "stock";
  const rules: P = { ...LAB_PARAMS, ...ctx.labRules, ...pick(p, ["riskPct", "maxPositionPct", "maxOpen", "dailyLossPct", "maxConsecLosses", "maxHoldBars"]) };
  for (const pos of [...a.positions]) {
    if (!pos.strategyId) continue;
    const sig = signalById(pos.strategyId);
    const s = ctx.series[pos.symbol];
    const i = barAt(s, t);
    if (sig && s && i >= 0) manage(cfg, a, pos, sig, s, i, t, rules, version);
  }
  if (!entryWindowOpen(market, t) || canEnter(a, rules)) return;
  for (const id of ctx.ensemble ?? []) {
    const sig = signalById(id);
    if (!sig || !sig.markets.includes(market)) continue;
    for (const sym of cfg.universe) {
      if (a.positions.some((x) => x.symbol === sym)) continue;
      const s = ctx.series[sym];
      const i = barAt(s, t);
      if (!s || i < 2) continue;
      if (tryEntry(cfg, a, sig, market, s, i, t, rules, " (top-ranked lab strategy)")) return; // one new trade per bar
    }
  }
}

function pick(p: P, keys: string[]): P {
  const out: P = {};
  for (const k of keys) if (Number.isFinite(p[k])) out[k] = p[k]!;
  return out;
}

// ---------------------------------------------------------------- backtest and ranking

/** Context for a lab market built from its fast account's raw data (no extra downloads). */
export function labContext(market: LabMarket, raw: RawData, live: boolean, labRules?: Record<string, number>): StepContext {
  const base = baseFor(market);
  const ctx = buildContext(base, raw, {}, live);
  if (labRules) ctx.labRules = labRules;
  return ctx;
}

/** Replays one lab account over bars closing in (from, to]. */
export function replayLab(lab: LabAccount, ctx: StepContext, from: number, to: number): AccountState {
  const a = newAccount(lab.cfg, "backtest", from);
  for (const t of stepTimes(ctx, from, to)) stepLab(lab, a, ctx, t, 1);
  a.lastProcessed["_"] = to;
  resolveMissed(a, ctx, to, 72);
  for (const [sym, s] of Object.entries(ctx.series)) {
    const last = s.close.findLast((_, i) => s.closeTimes[i]! <= to);
    if (last != null && Number.isFinite(last)) a.lastPrices[sym] = last;
  }
  recordEquity(a, to);
  return a;
}

export interface LabRow {
  accountId: string;
  strategyId: string;
  name: string;
  market: LabMarket;
  source: string;
  license: string;
  use: "rules" | "idea";
  whole: Metrics;
  earlier: Metrics;
  unseen: Metrics;
  /** The 30 days before the ranking window, which the ranking never saw (null until it has run). */
  fresh: Metrics | null;
  ranked: boolean;
  /** Why it was or wasn't ranked, in plain English. */
  verdict: string;
}

export interface LabRanking {
  ranAt: number;
  from: number;
  split: number;
  to: number;
  rows: LabRow[];
  top: Record<LabMarket, string[]>;
  note: string;
}

/** Ranks lab accounts that already ran over (from, to]. */
export function rankLab(accounts: Record<string, AccountState>, from: number, to: number, now: number, holdout: Record<string, AccountState> | null = null, holdWin: { from: number; to: number } | null = null): LabRanking {
  const split = to - LAB_UNSEEN_DAYS * DAY;
  const rows: LabRow[] = [];
  for (const lab of LAB) {
    const a = accounts[lab.cfg.id];
    if (!a) continue;
    const whole = metrics(a, from, to);
    const earlier = metrics(a, from, split);
    const unseen = metrics(a, split, to);
    const h = holdout?.[lab.cfg.id];
    const fresh = h && holdWin ? metrics(h, holdWin.from, holdWin.to) : null;
    let verdict: string;
    let ranked = false;
    if (earlier.trades < LAB_MIN_TRADES.earlier || unseen.trades < LAB_MIN_TRADES.unseen) verdict = `Too few trades to judge (${earlier.trades} earlier, ${unseen.trades} unseen)`;
    else if (earlier.score <= 0) verdict = "Lost money (after drawdown penalty) on the earlier 20 days";
    else if (unseen.score <= 0) verdict = "Made money on the earlier days but not on the 10 unseen days";
    else if (holdout && (!fresh || fresh.trades < LAB_MIN_TRADES.unseen)) verdict = `Not proven on fresh weeks (${fresh?.trades ?? 0} trades there)`;
    else if (fresh && fresh.score <= 0) verdict = "Made money in the last 30 days but lost on the fresh weeks before them: likely a lucky streak";
    else {
      ranked = true;
      verdict = holdout ? "Made money on all three windows, including fresh weeks" : "Made money on both windows";
    }
    rows.push({
      accountId: lab.cfg.id,
      strategyId: lab.sig.id,
      name: lab.sig.name,
      market: lab.market,
      source: lab.sig.source,
      license: lab.sig.license,
      use: lab.sig.use,
      whole,
      earlier,
      unseen,
      fresh,
      ranked,
      verdict,
    });
  }
  rows.sort((x, y) => Number(y.ranked) - Number(x.ranked) || y.unseen.score - x.unseen.score || y.whole.score - x.whole.score);
  const top: Record<LabMarket, string[]> = { crypto: [], stock: [] };
  for (const r of rows) if (r.ranked && top[r.market].length < LAB_TOP_N) top[r.market].push(r.strategyId);
  return {
    ranAt: now,
    from,
    split,
    to,
    rows,
    top,
    note:
      `BACKTEST RANKING: each strategy replayed over the last ${LAB_EARLIER_DAYS + LAB_UNSEEN_DAYS} days of real prices. Only strategies that made money on the ` +
      `earlier ${LAB_EARLIER_DAYS} days AND on the last ${LAB_UNSEEN_DAYS} days (with at least ${LAB_MIN_TRADES.earlier} and ${LAB_MIN_TRADES.unseen} trades) are ranked; ` +
      `they must also make money on the 30 fresh days before that window, which the ranking never saw. ` +
      `The top ${LAB_TOP_N} per market also trade inside the fast accounts. If none qualify, the fast accounts use only their own VWAP rules.`,
  };
}

export const labEquity = (a: AccountState): number => round(equity(a), 4);
