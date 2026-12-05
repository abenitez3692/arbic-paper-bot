// The trading rules. One function per strategy, called once per closed bar.
// Live and backtest run the SAME code: the only difference is where the bars come from.
import type { AccountConfig } from "./config.ts";
import type { AccountState, MissedSignal, OptionContractRef, Position, Readings, Side } from "./types.ts";
import type { OptionChain } from "./data.ts";
import { type Series, indexAt, ok } from "./series.ts";
import { closePartial, closePosition, equity, buyingPower, markPrice, openPosition, priceKey, rollDay, accrueBorrow, recordEquity } from "./engine.ts";
import { et, inRegularSession, inStockSession, stockSessionKey, EXT_CLOSE, EXT_OPEN, MIN, REG_OPEN, REG_CLOSE } from "./time.ts";
import { round } from "./indicators.ts";
import { stepEnsemble } from "./lab.ts";
import { PRACTICE_ID, stepPractice } from "./practice.ts";
import { capRisk, killSwitch } from "./risk.ts";
import { CHOP_MIN_ER, SELECTIVE_MIN_ER, drawdownScale, efficiencyRatio, newsEvent, volScale } from "./guards.ts";
import { newsVerdict, reviewerVerdict, riskVerdict, scanOrder, stamp, trendVerdict, type Intel } from "./agents.ts";
import { daysTo, modeledQuote, pickFromChain, pickModeled, realizedVol, type PickRules } from "./options.ts";
import { breakevenAt, entryRuleFails, limitFilled, limitLevel, staleExit } from "./entryexit.ts";

export interface StepContext {
  /** Primary bars per symbol: 5-minute (intraday + options underlyings), 6-hour (crypto trend), daily (stock swing). */
  series: Record<string, Series>;
  /** Daily bars per underlying (options account). */
  daily?: Record<string, Series>;
  /** Market-bias series: QQQ for stocks, BTC-USD for crypto (5-minute). */
  bias?: Series;
  live: boolean;
  /** Live only: Cboe chain for an underlying (null if the feed failed). */
  getChain?: (symbol: string) => Promise<OptionChain | null>;
  /** Live only: tallies what each bar check saw, for the dashboard's "last check" line. */
  diag?: Diag;
  /** Fast accounts only: the lab strategies ranked best on unseen days, which may also open trades here. */
  ensemble?: string[];
  /** Live only: the news agent's latest reading (headlines and Fear & Greed). */
  intel?: Intel | null;
  /** The reviewer agent's line for this account's settings. */
  reviewer?: string;
  /** Lab rule switches that the rule test turned on (e.g. revertGate: mean reversion only in choppy markets). */
  labRules?: Record<string, number>;
  /** Live only, while practice mode is on: entries allowed on bars from `entriesFrom`, at most one per check. */
  practice?: { entriesFrom: number; opened: number; note?: string };
}

type P = Record<string, number>;

export interface Diag {
  bars: number;
  setups: number;
  oneAway: number;
  opened: number;
  blocks: Record<string, number>;
  coins: Map<string, { symbol: string; price: number; relVol: number; trend: number; rsi: number; vwapAtr: number; verdict: string }>;
}
export const newDiag = (): Diag => ({ bars: 0, setups: 0, oneAway: 0, opened: 0, blocks: {}, coins: new Map() });
const tally = (d: Diag | undefined, k: string) => {
  if (d) d.blocks[k] = (d.blocks[k] ?? 0) + 1;
};
function seen(d: Diag | undefined, sym: string, c: number, rv: number, er: number, rs: number, v: number, at: number, verdict: string): void {
  if (!d) return;
  d.bars++;
  d.coins.set(sym, { symbol: sym, price: c, relVol: round(rv, 2), trend: Number.isFinite(er) ? round(er, 3) : -1, rsi: round(rs, 1), vwapAtr: at > 0 ? round((c - v) / at, 2) : 0, verdict });
}
/** maxHoldBars is counted in 5-minute steps, so a hold limit means the same clock time at any bar size. */
export const holdLimitMs = (p: P): number => (p.maxHoldBars ?? 48) * 5 * MIN;
const pct = (a: number, b: number) => round(((a - b) / b) * 100, 3);
const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(2) : Math.abs(n) >= 1 ? n.toFixed(3) : n.toPrecision(4));

export function barAt(s: Series | undefined, t: number): number {
  if (!s) return -1;
  const i = indexAt(s, t);
  return i >= 0 && s.closeTimes[i] === t ? i : -1;
}

export function canEnter(a: AccountState, p: P): string | null {
  if (a.haltedReason) return a.haltedReason;
  const kill = a.research ? null : killSwitch(a); // research replays measure the whole window
  if (kill) { a.haltedReason = kill; return kill; }
  const eq = equity(a);
  if (p.dailyLossPct && eq < a.dayStartEquity * (1 - p.dailyLossPct)) {
    a.haltedReason = `dailyLossLimit: down ${(((a.dayStartEquity - eq) / a.dayStartEquity) * 100).toFixed(1)}% today, no new trades until tomorrow`;
    return a.haltedReason;
  }
  if (p.maxConsecLosses && a.consecutiveLosses >= p.maxConsecLosses) {
    a.haltedReason = `lossStreak: ${a.consecutiveLosses} losses in a row, no new trades until tomorrow`;
    return a.haltedReason;
  }
  if (p.maxOpen && a.positions.length >= p.maxOpen) return "maxOpenPositions";
  return null;
}

function noteMissed(a: AccountState, m: MissedSignal): void {
  const dup = a.missed.find((x) => x.symbol === m.symbol && x.side === m.side && !x.outcome && m.time - x.time < 60 * MIN);
  if (dup) return; // one note per setup, not one per bar
  a.missed.push(m);
  if (a.missed.length > 400) a.missed.splice(0, a.missed.length - 400);
}

/** Size by risk: lose `riskPct` of equity if the stop is hit, capped by position size and buying power. */
export function sizeByRisk(a: AccountState, cfg: AccountConfig, entry: number, stop: number, riskPctIn: number, maxPositionPctIn: number, t: number, vol = 1): number {
  const { riskPct, maxPositionPct } = capRisk(riskPctIn, maxPositionPctIn); // the risk file's hard caps
  const eq = equity(a);
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return 0;
  // Loss limits: smaller trades when the market is wild (vol) and after a drop from the account's high.
  const scale = vol * drawdownScale(a).scale;
  let notional = (eq * riskPct * scale * entry) / risk;
  notional = Math.min(notional, eq * maxPositionPct, buyingPower(a, t) * 0.97);
  if (notional < 1) return 0; // $1 minimum order: Alpaca fractional shares and small crypto orders
  return Math.floor((notional / entry) * 1e6) / 1e6;
}

export function exitIfHit(cfg: AccountConfig, a: AccountState, pos: Position, s: Series, i: number, t: number, version: number): boolean {
  const b = s.candles[i]!;
  const long = pos.side === "long";
  const stopHit = long ? b.l <= pos.stop : b.h >= pos.stop;
  // Realistic fills: a profit target only fills if price trades THROUGH it by the spread, not just touches it.
  const through = pos.market === "option" ? 0 : cfg.fees.spreadPct ?? 0;
  const tgtHit = pos.target != null && (long ? b.h >= pos.target * (1 + through) : b.l <= pos.target * (1 - through));
  const readings = snapshot(s, i);
  if (stopHit) {
    const gapped = long ? b.o < pos.stop : b.o > pos.stop;
    const px = gapped ? b.o : pos.stop;
    const label = pos.breakevenArmed && Math.abs(pos.stop - pos.entryPrice) < pos.entryPrice * 1e-9 ? "Breakeven stop" : "Stop-loss";
    closePosition(cfg, a, pos, px, "market", t, `${label} hit at ${fmt(px)}${gapped ? " (price gapped through the stop)" : ""}`, readings, version);
    return true;
  }
  if (tgtHit && pos.target != null) {
    closePosition(cfg, a, pos, pos.target, "limit", t, `Profit target hit at ${fmt(pos.target)}`, readings, version);
    return true;
  }
  return false;
}

/**
 * Pro-style exits on top of the stop and target: sell part of the position at the first profit level
 * (p.partialPct at p.partialR times the risk), and once the trade is at breakeven, trail the stop
 * p.trailAtr ATRs behind the best price so a big move pays more than the fixed target allows to lose back.
 * Returns true if the whole position is gone.
 */
export function scaleOutAndTrail(cfg: AccountConfig, a: AccountState, pos: Position, s: Series, i: number, t: number, version: number, p: Record<string, number | undefined>): boolean {
  const b = s.candles[i]!;
  const long = pos.side === "long";
  const r = pos.initialRisk;
  const partialPct = p.partialPct ?? 0;
  const rungs = Math.round(p.ladderSteps ?? 0);
  if (rungs > 0 && r > 0) {
    // Take-profit ladder: a piece sold at +1R, +2R, ... +{rungs}R; the last piece rides behind a trailing stop.
    const through = pos.market === "option" ? 0 : cfg.fees.spreadPct ?? 0;
    pos.qty0 ??= pos.qty;
    const piece = pos.qty0 / (rungs + 1);
    while ((pos.ladderDone ?? 0) < rungs && a.positions.includes(pos)) {
      const k = (pos.ladderDone ?? 0) + 1;
      const level = long ? pos.entryPrice + k * r : pos.entryPrice - k * r;
      if (!(long ? b.h >= level * (1 + through) : b.l <= level * (1 - through))) break;
      pos.ladderDone = k;
      pos.partialTaken = true;
      closePartial(cfg, a, pos, Math.min(0.999, piece / pos.qty), level, "limit", t, `Take-profit ladder rung ${k} of ${rungs}: sold ${Math.round(100 / (rungs + 1))}% of the position at ${fmt(level)} (+${k}R); ${k === 1 ? "stop moved to breakeven" : `stop raised to +${k - 1}R`}`, snapshot(s, i), version);
      pos.breakevenArmed = true;
      const lock = long ? pos.entryPrice + (k - 1) * r : pos.entryPrice - (k - 1) * r;
      pos.stop = long ? Math.max(pos.stop, lock) : Math.min(pos.stop, lock);
    }
    if (pos.ladderDone && pos.ladderDone >= rungs && pos.target != null) pos.target = null; // the last piece is trailed, not capped
  } else if (partialPct > 0 && !pos.partialTaken && r > 0) {
    const level = long ? pos.entryPrice + (p.partialR ?? 1) * r : pos.entryPrice - (p.partialR ?? 1) * r;
    const through = pos.market === "option" ? 0 : cfg.fees.spreadPct ?? 0;
    if (long ? b.h >= level * (1 + through) : b.l <= level * (1 - through)) {
      pos.partialTaken = true;
      closePartial(cfg, a, pos, partialPct, level, "limit", t, `Partial take-profit: sold ${Math.round(partialPct * 100)}% at ${fmt(level)} (+${p.partialR ?? 1}R); stop moved to breakeven on the rest`, snapshot(s, i), version);
      pos.breakevenArmed = true;
      pos.stop = long ? Math.max(pos.stop, pos.entryPrice) : Math.min(pos.stop, pos.entryPrice);
    }
  }
  const trail = p.trailAtr ?? 0;
  const at = s.atr14[i]!;
  if (trail > 0 && pos.breakevenArmed && Number.isFinite(at) && at > 0) {
    const lvl = long ? pos.bestPrice - trail * at : pos.bestPrice + trail * at;
    pos.stop = long ? Math.max(pos.stop, lvl) : Math.min(pos.stop, lvl);
  }
  return !a.positions.includes(pos);
}

export function snapshot(s: Series, i: number): Readings {
  const c = s.close[i]!;
  const r: Readings = { price: round(c, 6) };
  const put = (k: string, v: number | undefined, dp = 4) => {
    if (v !== undefined && Number.isFinite(v)) r[k] = round(v, dp);
  };
  put("vwap", s.vwap[i], 6);
  if (Number.isFinite(s.vwap[i]!)) r.distFromVwapPct = pct(c, s.vwap[i]!);
  put("ema9", s.ema9[i], 6);
  put("ema20", s.ema20[i], 6);
  put("rsi14", s.rsi14[i], 1);
  put("rsi2", s.rsi2[i], 1);
  put("atr14", s.atr14[i], 6);
  put("relVolume", s.relVol[i], 2);
  put("prevClose", s.prevSessionClose[i], 6);
  return r;
}

// ---------------------------------------------------------------- VWAP intraday (fast accounts)

function marketBias(bias: Series | undefined, t: number): { bias: "long" | "short" | "mixed"; note: string } {
  if (!bias) return { bias: "mixed", note: "no bias feed" };
  const i = indexAt(bias, t);
  if (i < 0) return { bias: "mixed", note: "no bias bar" };
  const c = bias.close[i]!, v = bias.vwap[i]!, pc = bias.prevSessionClose[i]!;
  if (!ok(c, v, pc)) return { bias: "mixed", note: "bias warming up" };
  const note = `${bias.symbol} ${c > v ? "above" : "below"} VWAP, ${c > pc ? "above" : "below"} prior close`;
  if (c > v && c > pc) return { bias: "long", note };
  if (c < v && c < pc) return { bias: "short", note };
  return { bias: "mixed", note };
}

/** Morning "sticky note": the symbols most in play, scored by opening gap x relative volume of the first 15 minutes. */
function buildWatchlist(cfg: AccountConfig, a: AccountState, ctx: StepContext, t: number, size: number): void {
  const today = stockSessionKey(t);
  let openingBars = 3; // the first 15 minutes, at any bar size
  for (const s of Object.values(ctx.series)) {
    openingBars = Math.max(1, Math.round((15 * MIN) / s.barMs));
    break;
  }
  const scores: Record<string, number> = {};
  for (const sym of cfg.universe) {
    const s = ctx.series[sym];
    if (!s) continue;
    const firstToday: number[] = [];
    const priorFirst: number[] = [];
    let sessionOpen = Number.NaN, prevClose = Number.NaN;
    const firstBarsBySession = new Map<string, number>();
    const firstVolBySession = new Map<string, number>();
    for (let i = 0; i < s.candles.length && s.closeTimes[i]! <= t; i++) {
      const k = s.sessionKeys[i]!;
      const n = firstBarsBySession.get(k) ?? 0;
      if (n < openingBars) {
        firstBarsBySession.set(k, n + 1);
        firstVolBySession.set(k, (firstVolBySession.get(k) ?? 0) + s.candles[i]!.v);
      }
      if (k === today) {
        if (Number.isNaN(sessionOpen)) {
          sessionOpen = s.candles[i]!.o;
          prevClose = s.prevSessionClose[i]!;
        }
        if (n < openingBars) firstToday.push(s.candles[i]!.v);
      }
    }
    for (const [k, v] of firstVolBySession) if (k !== today) priorFirst.push(v);
    const recent = priorFirst.slice(-5);
    const avg = recent.length ? recent.reduce((x, y) => x + y, 0) / recent.length : Number.NaN;
    const vol = firstToday.reduce((x, y) => x + y, 0);
    const rvol = avg > 0 ? vol / avg : 1;
    const gap = ok(sessionOpen, prevClose) ? Math.abs(sessionOpen / prevClose - 1) * 100 : 0;
    scores[sym] = round(gap * rvol + 0.5 * rvol, 3);
  }
  const symbols = Object.entries(scores)
    .sort((x, y) => y[1] - x[1])
    .slice(0, size)
    .map(([s]) => s);
  a.watchlist = { day: today, symbols, scores };
}

/**
 * How many independent signals agree with a trade: market bias, 9/20 EMA trend, the 1-hour trend
 * (price on the right side of a rising/falling 60-bar average), strong volume, a trending market,
 * and RSI with room to run. Recorded on every trade so win rate can be compared by agreement level.
 */
export function confluence(s: Series, i: number, side: Side, bias: string, er: number, rv: number): { count: number; of: number; hourTrend: boolean } {
  const long = side === "long";
  const c = s.close[i]!;
  let sum = 0, n = 0;
  if (i >= 72) {
    for (let k = i - 59; k <= i; k++) { sum += s.close[k]!; n++; }
  }
  const sma60 = n ? sum / n : Number.NaN;
  let prevSum = 0;
  if (i >= 72) for (let k = i - 71; k <= i - 12; k++) prevSum += s.close[k]!;
  const prev60 = i >= 72 ? prevSum / 60 : Number.NaN;
  const hourTrend = ok(sma60, prev60) && (long ? c > sma60 && sma60 > prev60 : c < sma60 && sma60 < prev60);
  const e9 = s.ema9[i]!, e20 = s.ema20[i]!, rs = s.rsi14[i]!;
  const checks = [
    bias === side,
    long ? e9 > e20 : e9 < e20,
    hourTrend,
    rv >= 1.5,
    er >= SELECTIVE_MIN_ER,
    long ? rs >= 50 && rs <= 70 : rs >= 30 && rs <= 50,
  ];
  return { count: checks.filter(Boolean).length, of: checks.length, hourTrend };
}

async function stepVwapIntraday(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): Promise<void> {
  const isStock = cfg.market === "stock";
  const minute = et(t).minutes;

  // 0) Limit entries waiting for a pullback: fill or cancel on this bar.
  workPending(cfg, a, p, ctx, t, version);
  // 1) Manage open positions on this bar (positions from the top-3 picks are managed by their own strategy).
  for (const pos of [...a.positions]) {
    if (pos.strategyId || pos.market !== cfg.market) continue;
    const s = ctx.series[pos.symbol];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const b = s.candles[i]!;
    markPrice(a, pos.symbol, b.c, b.h, b.l);
    if ((p.ladderSteps ?? 0) > 0) pos.target = null; // ladder mode: profit is taken in rungs, not one fixed target
    if (exitIfHit(cfg, a, pos, s, i, t, version)) continue;
    const long = pos.side === "long";
    const r = pos.initialRisk;
    const fav = long ? b.h - pos.entryPrice : pos.entryPrice - b.l;
    const be = breakevenAt(p);
    if (!pos.breakevenArmed && be > 0 && r > 0 && fav >= be * r) {
      pos.breakevenArmed = true;
      pos.stop = pos.entryPrice; // +1R reached: the trade can no longer lose (before fees)
    }
    if (scaleOutAndTrail(cfg, a, pos, s, i, t, version, p)) continue;
    if (staleExit(cfg, a, pos, s, i, t, version, p, snapshot(s, i))) continue;
    const c = b.c, v = s.vwap[i]!, e9 = s.ema9[i]!, e20 = s.ema20[i]!;
    const momentumGone = long ? c < v || e9 < e20 : c > v || e9 > e20;
    if (pos.breakevenArmed && momentumGone) {
      closePosition(cfg, a, pos, c, "market", t, `Momentum changed: ${long ? (c < v ? "closed back below VWAP" : "9 EMA crossed under 20 EMA") : c > v ? "closed back above VWAP" : "9 EMA crossed over 20 EMA"}`, snapshot(s, i), version);
      continue;
    }
    if (isStock && minute >= EXT_CLOSE - 5 && minute < EXT_OPEN) {
      closePosition(cfg, a, pos, c, "market", t, "End of session: flat before the 8:00 PM pause", snapshot(s, i), version);
      continue;
    }
    if (t - pos.entryTime >= holdLimitMs(p)) {
      closePosition(cfg, a, pos, c, "market", t, `Time stop: held ${Math.round((t - pos.entryTime) / 3_600_000)} hours`, snapshot(s, i), version);
    }
  }

  // 2) Look for new setups.
  if (isStock) {
    // 23/5 hours: no new trades in the last 30 minutes before the 8:00 PM pause or the first 15 after the 9:00 PM open.
    if (!inStockSession(t - 1) || (minute >= EXT_CLOSE - 30 && minute < EXT_OPEN + 15)) return;
    if (a.watchlist.day !== stockSessionKey(t)) buildWatchlist(cfg, a, ctx, t, p.watchlistSize ?? 4);
  }
  // Scanner agent: crypto coins are checked strongest first (unusual volume x size of the move).
  const scan = isStock ? null : scanOrder(cfg.universe, ctx.series, (x) => barAt(x, t));
  const symbols = isStock ? a.watchlist.symbols : scan!.order;
  const mb = marketBias(ctx.bias, t);
  const blockedAll = canEnter(a, p);

  for (const sym of symbols) {
    if (a.positions.some((x) => x.symbol === sym) || a.pending?.some((x) => x.symbol === sym)) continue;
    const s = ctx.series[sym];
    const i = barAt(s, t);
    if (!s || i < 1) continue;
    const b = s.candles[i]!;
    const c = b.c, v = s.vwap[i]!, e9 = s.ema9[i]!, e20 = s.ema20[i]!, rs = s.rsi14[i]!, at = s.atr14[i]!, rv = s.relVol[i]!, pc = s.prevSessionClose[i]!;
    const prevC = s.close[i - 1]!, prevV = s.vwap[i - 1]!;
    if (!ok(c, v, e9, e20, rs, at, rv, pc, prevC, prevV) || at <= 0) continue;
    const touch = p.vwapTouchAtr! * at;

    const setups: { side: Side; core: string }[] = [];
    if (c > v && (b.l <= v + touch || prevC < prevV)) setups.push({ side: "long", core: prevC < prevV ? "VWAP reclaim (crossed back above VWAP)" : "VWAP hold (dipped to VWAP and closed above)" });
    if (c < v && (b.h >= v - touch || prevC > prevV)) setups.push({ side: "short", core: prevC > prevV ? "VWAP loss (crossed back below VWAP)" : "VWAP rejection (popped to VWAP and closed below)" });
    const erSeen = efficiencyRatio(s, i);
    seen(ctx.diag, sym, c, rv, erSeen, rs, v, at, setups.length ? "setup" : "noVwapTest");
    if (!setups.length) tally(ctx.diag, "noVwapTest");

    for (const { side, core } of setups) {
      const long = side === "long";
      const fails: string[] = [];
      if (!long && !cfg.allowShort) fails.push("shortsDisabled");
      if (mb.bias !== side) fails.push("marketBias");
      if (long ? c <= pc : c >= pc) fails.push("keyLevel");
      if (long ? e9 <= e20 : e9 >= e20) fails.push("emaTrend");
      if (rv < p.minRelVol!) fails.push("relVolume");
      if (long ? rs < p.rsiLongMin! || rs > p.rsiLongMax! : rs < p.rsiShortMin! || rs > p.rsiShortMax!) fails.push("rsiBand");
      // Market-mood filter: sit out choppy markets and big news events.
      const er = efficiencyRatio(s, i);
      if (Number.isFinite(er) && er < (p.chopMinEr ?? CHOP_MIN_ER)) fails.push("choppy");
      const news = newsEvent(t);
      if (news) fails.push("newsEvent");
      const nv = isStock ? null : newsVerdict(ctx.intel, sym, side, t);
      if (nv?.block) fails.push(nv.block);
      // High-selectivity test: only take trades where every signal agrees strongly.
      const conf = confluence(s, i, side, mb.bias, er, rv);
      fails.push(...entryRuleFails(s, i, side, p, ctx.bias, t, cfg.market));
      if (p.selective) {
        if (rv < (p.selRelVol ?? 1.5)) fails.push("selVolume");
        if (!(er >= SELECTIVE_MIN_ER)) fails.push("selTrend");
        if (!conf.hourTrend) fails.push("selHourTrend");
      }
      if (blockedAll) fails.push(blockedAll.split(":")[0]!);
      if (ctx.diag) {
        ctx.diag.setups++;
        for (const f of fails) tally(ctx.diag, f);
        if (fails.length === 1) ctx.diag.oneAway++;
        const co = ctx.diag.coins.get(sym);
        if (co) co.verdict = fails.length ? fails.join("+") : "opened";
      }

      const stop = long ? Math.min(v - p.stopAtr! * at, c * 0.998) : Math.max(v + p.stopAtr! * at, c * 1.002);
      const risk = Math.abs(c - stop);
      const target = long ? c + p.targetR! * risk : c - p.targetR! * risk;
      const readings: Readings = {
        ...snapshot(s, i),
        setup: core,
        marketBias: mb.bias,
        biasDetail: mb.note,
        stop: round(stop, 6),
        target: round(target, 6),
        efficiency: Number.isFinite(er) ? round(er, 3) : "n/a",
        signalsAgree: `${conf.count} of ${conf.of}`,
        ...(news ? { newsEvent: news } : {}),
        ...(isStock ? { watchlistScore: a.watchlist.scores?.[sym] ?? 0 } : {}),
      };

      if (!isStock) stamp(readings, { scanner: scan?.rank.get(sym), trend: trendVerdict(s, i, ctx.bias, barAt(ctx.bias, t)), news: nv?.text, reviewer: ctx.reviewer ?? reviewerVerdict(undefined, a.id, version) });
      if (fails.length === 1) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: fails[0]!, price: c, readings });
        continue;
      }
      if (fails.length > 1) continue;

      const vs = volScale(s, i);
      const qty = sizeByRisk(a, cfg, c, stop, p.riskPct!, p.maxPositionPct!, t, vs);
      if (qty <= 0) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: "notEnoughCash", price: c, readings });
        continue;
      }
      readings.sizeScale = round(vs * drawdownScale(a).scale, 3);
      if (!isStock) stamp(readings, { risk: riskVerdict(c, stop, qty, equity(a), vs * drawdownScale(a).scale) });
      const reason =
        `${long ? "LONG" : "SHORT"} ${sym}: ${core}${p.selective ? ` (high-selectivity: ${conf.count} of ${conf.of} signals agree)` : ""}. Market bias ${mb.bias} (${mb.note}). ` +
        `Price ${long ? "above" : "below"} prior close ${fmt(pc)}, 9 EMA ${long ? ">" : "<"} 20 EMA, RSI ${rs.toFixed(0)}, volume ${rv.toFixed(1)}x average. ` +
        `Stop ${fmt(stop)} (${p.stopAtr} ATR past VWAP), target ${fmt(target)} (${p.targetR}R).`;
      if (placeLimit(a, p, s, i, sym, side, c, stop, at, reason, readings, t)) break;
      // An order at the candle's close is a market order: taker fee and slippage, not the cheaper maker fee.
      const opened = openPosition(a, { cfg, symbol: sym, side, qty, price: c, style: "market", time: t, stop, target, reason, readings });
      if (opened && ctx.diag) ctx.diag.opened++;
      if (opened) break; // one new trade per bar
    }
  }
}



// ---------------------------------------------------------------- limit entries (the limit-entry rule)

/** Rests a limit order limitAtr ATRs back from the close instead of buying at the close. Returns true if placed. */
function placeLimit(a: AccountState, p: P, s: Series, i: number, sym: string, side: Side, c: number, stop: number, at: number, reason: string, readings: Readings, t: number): boolean {
  if (!(p.limitEntry ?? 0)) return false;
  const lvl = limitLevel(side, c, stop, at, p.limitAtr ?? 0.25);
  if (lvl == null) return false;
  const bars = Math.max(1, Math.round(p.limitBars ?? 2));
  (a.pending ??= []).push({
    symbol: sym,
    side,
    level: lvl,
    stop,
    targetR: p.targetR ?? 2,
    placedAt: t,
    expiresAt: t + bars * s.barMs,
    reason: `${reason} Limit order at ${fmt(lvl)} (${p.limitAtr ?? 0.25} ATR pullback, maker fee), cancelled if not filled within ${bars * Math.round(s.barMs / MIN)} minutes.`,
    readings: { ...readings, limitPrice: round(lvl, 6) },
  });
  return true;
}

/** Fills a resting limit order only if a later bar trades through it by the spread; cancels it when it expires. */
function workPending(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): void {
  if (!a.pending?.length) return;
  const keep: typeof a.pending = [];
  for (const o of a.pending) {
    const s = ctx.series[o.symbol];
    const i = barAt(s, t);
    if (!s || i < 0 || t <= o.placedAt) {
      if (t < o.expiresAt + 6 * 3_600_000) keep.push(o); // no bar yet: keep waiting (dropped if the feed is gone for hours)
      continue;
    }
    const b = s.candles[i]!;
    if (!limitFilled(o.side, o.level, b.l, b.h, cfg.fees.spreadPct ?? 0)) {
      if (t < o.expiresAt) keep.push(o);
      continue;
    }
    if (canEnter(a, p) || a.positions.some((x) => x.symbol === o.symbol)) continue;
    const vs = volScale(s, i);
    const qty = sizeByRisk(a, cfg, o.level, o.stop, p.riskPct!, p.maxPositionPct!, t, vs);
    if (qty <= 0) continue;
    const risk = Math.abs(o.level - o.stop);
    const target = o.side === "long" ? o.level + o.targetR * risk : o.level - o.targetR * risk;
    const pos = openPosition(a, { cfg, symbol: o.symbol, side: o.side, qty, price: o.level, style: "limit", time: t, stop: o.stop, target, reason: `${o.reason} Filled at ${fmt(o.level)}.`, readings: { ...o.readings, target: round(target, 6) } });
    // Same-bar check: if this bar also reached the stop after the fill, count it as stopped (the cautious reading).
    if (pos && (o.side === "long" ? b.l <= o.stop : b.h >= o.stop)) exitIfHit(cfg, a, pos, s, i, t, version);
  }
  a.pending = keep;
}

// ---------------------------------------------------------------- Momentum (quick movers and poppers)

/** Opening range: high and low of the first `minutes` of today's regular session (9:30 AM New York). Null until it is complete. */
export function openingRange(s: Series, i: number, minutes: number): { high: number; low: number } | null {
  const t = s.closeTimes[i]!;
  const p = et(t);
  if (p.minutes < REG_OPEN + minutes) return null;
  let hi = -Infinity, lo = Infinity, n = 0;
  for (let k = i; k >= 0; k--) {
    const ck = s.closeTimes[k]!;
    const pk = et(ck);
    if (pk.date !== p.date) break;
    const openMin = pk.minutes - s.barMs / MIN; // bar's open, in minutes after midnight New York
    if (openMin >= REG_OPEN && pk.minutes <= REG_OPEN + minutes) {
      hi = Math.max(hi, s.candles[k]!.h);
      lo = Math.min(lo, s.candles[k]!.l);
      n++;
    }
  }
  return n > 0 ? { high: hi, low: lo } : null;
}

/** Stocks: the symbols moving most since yesterday's close at time t, biggest move first, with their % move. */
export function topMovers(cfg: AccountConfig, ctx: StepContext, t: number, size: number): { symbol: string; movePct: number }[] {
  const out: { symbol: string; movePct: number }[] = [];
  for (const sym of cfg.universe) {
    const s = ctx.series[sym];
    const i = s ? indexAt(s, t) : -1;
    if (!s || i < 0) continue;
    const c = s.close[i]!, pc = s.prevSessionClose[i]!;
    if (!ok(c, pc) || pc <= 0) continue;
    out.push({ symbol: sym, movePct: round((c / pc - 1) * 100, 2) });
  }
  return out.sort((x, y) => Math.abs(y.movePct) - Math.abs(x.movePct)).slice(0, size);
}

async function stepMomentum(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): Promise<void> {
  const isStock = cfg.market === "stock";
  const minute = et(t).minutes;

  // 1) Manage open trades: stop, target, breakeven at +1R, then sell when momentum fades. Never held past the time limit,
  //    and stocks are always flat before the 4:00 PM close (no overnight holds).
  workPending(cfg, a, p, ctx, t, version);
  for (const pos of [...a.positions]) {
    if (pos.market !== cfg.market) continue;
    const s = ctx.series[pos.symbol];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const b = s.candles[i]!;
    markPrice(a, pos.symbol, b.c, b.h, b.l);
    if ((p.ladderSteps ?? 0) > 0) pos.target = null; // ladder mode: profit is taken in rungs, not one fixed target
    if (exitIfHit(cfg, a, pos, s, i, t, version)) continue;
    const long = pos.side === "long";
    const r = pos.initialRisk;
    const fav = long ? b.h - pos.entryPrice : pos.entryPrice - b.l;
    const be = breakevenAt(p);
    if (!pos.breakevenArmed && be > 0 && r > 0 && fav >= be * r) {
      pos.breakevenArmed = true;
      pos.stop = pos.entryPrice;
    }
    if (scaleOutAndTrail(cfg, a, pos, s, i, t, version, p)) continue;
    if (staleExit(cfg, a, pos, s, i, t, version, p, snapshot(s, i))) continue;
    const c = b.c, e9 = s.ema9[i]!;
    if (pos.breakevenArmed && Number.isFinite(e9) && (long ? c < e9 : c > e9)) {
      closePosition(cfg, a, pos, c, "market", t, `Momentum faded: closed back ${long ? "below" : "above"} the 9 EMA`, snapshot(s, i), version);
      continue;
    }
    if (isStock && minute >= REG_CLOSE - 5) {
      closePosition(cfg, a, pos, c, "market", t, "End of day: flat before the 4:00 PM close, no overnight holds", snapshot(s, i), version);
      continue;
    }
    if (t - pos.entryTime >= holdLimitMs(p)) {
      closePosition(cfg, a, pos, c, "market", t, `Time stop: held ${((t - pos.entryTime) / 3_600_000).toFixed(1)} hours`, snapshot(s, i), version);
    }
  }

  // 2) New trades. Stocks: regular hours only, 9:45 AM to 3:30 PM, on today's top movers.
  if (isStock && (!inRegularSession(t - 1) || minute < REG_OPEN + 15 || minute > REG_CLOSE - 30)) return;
  const scan = isStock ? null : scanOrder(cfg.universe, ctx.series, (x) => barAt(x, t));
  const movers = isStock ? topMovers(cfg, ctx, t, p.moversSize ?? 4) : scan!.order.map((symbol) => ({ symbol, movePct: Number.NaN }));
  const mb = marketBias(ctx.bias, t);
  const blockedAll = canEnter(a, p);

  for (const { symbol: sym, movePct } of movers) {
    if (a.positions.some((x) => x.symbol === sym) || a.pending?.some((x) => x.symbol === sym)) continue;
    const s = ctx.series[sym];
    const i = barAt(s, t);
    if (!s || i < 1) continue;
    const c = s.close[i]!, v = s.vwap[i]!, e9 = s.ema9[i]!, e20 = s.ema20[i]!, rs = s.rsi14[i]!, at = s.atr14[i]!, rv = s.relVol[i]!;
    const up = s.dcUpper[i]!, lo = s.dcLower[i]!;
    if (!ok(c, v, e9, e20, rs, at, rv, up, lo) || at <= 0) continue;
    const orb = isStock ? openingRange(s, i, p.orbMinutes ?? 30) : null;

    const setups: { side: Side; core: string; level: number }[] = [];
    const lookbackMin = Math.round((p.breakoutBars ?? 12) * 5);
    if (orb && c > orb.high && s.close[i - 1]! <= orb.high) setups.push({ side: "long", core: `Opening-range breakout above ${fmt(orb.high)}`, level: orb.high });
    else if (c > up) setups.push({ side: "long", core: `Breakout above the last ${lookbackMin} minutes' high ${fmt(up)}`, level: up });
    if (orb && c < orb.low && s.close[i - 1]! >= orb.low) setups.push({ side: "short", core: `Opening-range breakdown below ${fmt(orb.low)}`, level: orb.low });
    else if (c < lo) setups.push({ side: "short", core: `Breakdown below the last ${lookbackMin} minutes' low ${fmt(lo)}`, level: lo });
    seen(ctx.diag, sym, c, rv, efficiencyRatio(s, i), rs, v, at, setups.length ? "setup" : "noBreakout");
    if (!setups.length) tally(ctx.diag, "noBreakout");

    for (const { side, core, level } of setups) {
      const long = side === "long";
      const fails: string[] = [];
      if (!long && !cfg.allowShort) fails.push("shortsDisabled");
      if (rv < p.spikeRelVol!) fails.push("noVolumeSpike");
      if (long ? c <= v : c >= v) fails.push("vwapSide");
      if (long ? e9 <= e20 : e9 >= e20) fails.push("emaTrend");
      if (long ? rs > p.rsiLongMax! : rs < p.rsiShortMin!) fails.push("overextended");
      if (Math.abs(c - v) > p.maxExtAtr! * at) fails.push("tooStretched");
      if (mb.bias === (long ? "short" : "long")) fails.push("marketAgainst");
      if (isStock && Number.isFinite(movePct) && (long ? movePct <= 0 : movePct >= 0)) fails.push("againstDaysMove");
      const er = efficiencyRatio(s, i);
      if (Number.isFinite(er) && er < (p.chopMinEr ?? CHOP_MIN_ER)) fails.push("choppy");
      const news = newsEvent(t);
      if (news) fails.push("newsEvent");
      const nv = isStock ? null : newsVerdict(ctx.intel, sym, side, t);
      if (nv?.block) fails.push(nv.block);
      fails.push(...entryRuleFails(s, i, side, p, ctx.bias, t, cfg.market));
      if (blockedAll) fails.push(blockedAll.split(":")[0]!);
      if (ctx.diag) {
        ctx.diag.setups++;
        for (const f of fails) tally(ctx.diag, f);
        if (fails.length === 1) ctx.diag.oneAway++;
        const co = ctx.diag.coins.get(sym);
        if (co) co.verdict = fails.length ? fails.join("+") : "opened";
      }

      // Stop: beyond the breakout level or 1.5 ATR, whichever is closer to price (a failed breakout gets out fast).
      const atrStop = long ? c - p.stopAtr! * at : c + p.stopAtr! * at;
      const lvlStop = long ? level - 0.25 * at : level + 0.25 * at;
      let stop = long ? Math.max(atrStop, lvlStop) : Math.min(atrStop, lvlStop);
      if (long ? stop >= c * 0.998 : stop <= c * 1.002) stop = long ? c * 0.998 : c * 1.002;
      const risk = Math.abs(c - stop);
      const target = long ? c + p.targetR! * risk : c - p.targetR! * risk;
      const readings: Readings = {
        ...snapshot(s, i),
        setup: core,
        marketBias: mb.bias,
        biasDetail: mb.note,
        breakoutLevel: round(level, 6),
        stop: round(stop, 6),
        target: round(target, 6),
        efficiency: Number.isFinite(er) ? round(er, 3) : "n/a",
        ...(Number.isFinite(movePct) ? { dayMovePct: movePct } : {}),
        ...(orb ? { openingHigh: round(orb.high, 6), openingLow: round(orb.low, 6) } : {}),
        ...(news ? { newsEvent: news } : {}),
      };
      if (!isStock) stamp(readings, { scanner: scan?.rank.get(sym), trend: trendVerdict(s, i, ctx.bias, barAt(ctx.bias, t)), news: nv?.text, reviewer: ctx.reviewer ?? reviewerVerdict(undefined, a.id, version) });
      if (fails.length === 1) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: fails[0]!, price: c, readings });
        continue;
      }
      if (fails.length > 1) continue;
      const vs = volScale(s, i);
      const qty = sizeByRisk(a, cfg, c, stop, p.riskPct!, p.maxPositionPct!, t, vs);
      if (qty <= 0) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: "notEnoughCash", price: c, readings });
        continue;
      }
      readings.sizeScale = round(vs * drawdownScale(a).scale, 3);
      if (!isStock) stamp(readings, { risk: riskVerdict(c, stop, qty, equity(a), vs * drawdownScale(a).scale) });
      const reason =
        `${long ? "LONG" : "SHORT"} ${sym}: ${core} on a volume spike (${rv.toFixed(1)}x average)` +
        `${Number.isFinite(movePct) ? `, a top mover today (${movePct > 0 ? "+" : ""}${movePct}%)` : ""}. ` +
        `Price ${long ? "above" : "below"} VWAP, 9 EMA ${long ? ">" : "<"} 20 EMA, RSI ${rs.toFixed(0)}. ` +
        `Stop ${fmt(stop)}, target ${fmt(target)} (${p.targetR}R), out within ${((p.maxHoldBars ?? 36) * 5) / 60} hours.`;
      if (placeLimit(a, p, s, i, sym, side, c, stop, at, reason, readings, t)) break;
      const opened = openPosition(a, { cfg, symbol: sym, side, qty, price: c, style: "market", time: t, stop, target, reason, readings });
      if (opened && ctx.diag) ctx.diag.opened++;
      if (opened) break;
    }
  }
}

// ---------------------------------------------------------------- Stocks swing (daily)

async function stepTrendDaily(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): Promise<void> {
  for (const pos of [...a.positions]) {
    if (pos.market !== cfg.market) continue;
    const s = ctx.series[pos.symbol];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const b = s.candles[i]!;
    markPrice(a, pos.symbol, b.c, b.h, b.l);
    if (exitIfHit(cfg, a, pos, s, i, t, version)) continue;
    const long = pos.side === "long";
    const sma5 = s.sma5[i]!;
    if (Number.isFinite(sma5) && (long ? b.c > sma5 : b.c < sma5)) {
      closePosition(cfg, a, pos, b.c, "market", t, `Pullback over: closed ${long ? "above" : "below"} the 5-day average (${fmt(sma5)})`, snapshot(s, i), version);
      continue;
    }
    const daysHeld = s.closeTimes.filter((x) => x > pos.entryTime && x <= t).length;
    if (daysHeld >= p.maxHoldDays!) closePosition(cfg, a, pos, b.c, "market", t, `Time stop: held ${daysHeld} trading days`, snapshot(s, i), version);
  }

  const blockedAll = canEnter(a, p);
  for (const sym of cfg.universe) {
    if (a.positions.some((x) => x.symbol === sym)) continue;
    const s = ctx.series[sym];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const c = s.close[i]!, v = s.vwap[i]!, s50 = s.sma50[i]!, s200 = s.sma200[i]!, r2 = s.rsi2[i]!, at = s.atr14[i]!;
    if (!ok(c, v, s50, s200, r2, at)) continue;
    const sides: Side[] = [];
    if (r2 < p.rsi2Long!) sides.push("long");
    if (r2 > p.rsi2Short!) sides.push("short");
    for (const side of sides) {
      const long = side === "long";
      const fails: string[] = [];
      if (!long && !cfg.allowShort) fails.push("shortsDisabled");
      if (long ? c <= v : c >= v) fails.push("vwapSide");
      if (long ? s50 <= s200 : s50 >= s200) fails.push("trend50v200");
      if (newsEvent(t, true)) fails.push("newsEvent");
      if (blockedAll) fails.push(blockedAll.split(":")[0]!);
      const stop = long ? c - p.stopAtr! * at : c + p.stopAtr! * at;
      const readings: Readings = { ...snapshot(s, i), vwap20d: round(v, 4), sma50: round(s50, 4), sma200: round(s200, 4), stop: round(stop, 4) };
      if (fails.length === 1) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: fails[0]!, price: c, readings });
        continue;
      }
      if (fails.length > 1) continue;
      const eq = equity(a);
      const notional = Math.min(eq * p.positionPct! * volScale(s, i) * drawdownScale(a).scale, buyingPower(a, t) * 0.97);
      if (notional < 1) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: "notEnoughCash", price: c, readings });
        continue;
      }
      const qty = Math.floor((notional / c) * 1e6) / 1e6;
      const reason =
        `${long ? "LONG" : "SHORT"} ${sym}: ${long ? "uptrend pullback" : "downtrend bounce"}. ` +
        `Close ${fmt(c)} ${long ? "above" : "below"} 20-day VWAP ${fmt(v)}, 50-day avg ${long ? "above" : "below"} 200-day, RSI(2) ${r2.toFixed(0)} (${long ? "oversold" : "overbought"}). Stop ${fmt(stop)} (${p.stopAtr} ATR).`;
      openPosition(a, { cfg, symbol: sym, side, qty, price: c, style: "market", time: t, stop, target: null, reason, readings });
    }
  }
}

// ---------------------------------------------------------------- Crypto trend (6-hour)

async function stepTrend6h(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): Promise<void> {
  for (const pos of [...a.positions]) {
    if (pos.market !== cfg.market) continue;
    const s = ctx.series[pos.symbol];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const b = s.candles[i]!;
    markPrice(a, pos.symbol, b.c, b.h, b.l);
    if (exitIfHit(cfg, a, pos, s, i, t, version)) continue;
    const long = pos.side === "long";
    const exitLvl = long ? s.dcExitLower[i]! : s.dcExitUpper[i]!;
    if (Number.isFinite(exitLvl) && (long ? b.c < exitLvl : b.c > exitLvl)) {
      closePosition(cfg, a, pos, b.c, "market", t, `Trend exit: closed ${long ? "below the" : "above the"} ${p.exitChannel}-bar ${long ? "low" : "high"} (${fmt(exitLvl)})`, snapshot(s, i), version);
      continue;
    }
    if (Number.isFinite(exitLvl)) pos.stop = long ? Math.max(pos.stop, exitLvl) : Math.min(pos.stop, exitLvl); // trail
  }

  const blockedAll = canEnter(a, p);
  for (const sym of cfg.universe) {
    if (a.positions.some((x) => x.symbol === sym)) continue;
    const s = ctx.series[sym];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const c = s.close[i]!, v = s.vwap[i]!, up = s.dcUpper[i]!, lo = s.dcLower[i]!, at = s.atr14[i]!, rs = s.rsi14[i]!;
    if (!ok(c, v, up, lo, at, rs)) continue;
    const sides: Side[] = [];
    if (c > up) sides.push("long");
    if (c < lo) sides.push("short");
    for (const side of sides) {
      const long = side === "long";
      const fails: string[] = [];
      if (!long && !cfg.allowShort) fails.push("shortsDisabled");
      if (long ? c <= v : c >= v) fails.push("vwapSide");
      if (long ? rs > 80 : rs < 20) fails.push("overextended");
      const er = efficiencyRatio(s, i);
      if (Number.isFinite(er) && er < CHOP_MIN_ER) fails.push("choppy");
      if (newsEvent(t)) fails.push("newsEvent");
      if (blockedAll) fails.push(blockedAll.split(":")[0]!);
      const stop = long ? c - p.stopAtr! * at : c + p.stopAtr! * at;
      const readings: Readings = { ...snapshot(s, i), rollingVwap: round(v, 4), channelHigh: round(up, 4), channelLow: round(lo, 4), stop: round(stop, 4), efficiency: Number.isFinite(er) ? round(er, 3) : "n/a" };
      if (fails.length === 1) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: fails[0]!, price: c, readings });
        continue;
      }
      if (fails.length > 1) continue;
      const qty = sizeByRisk(a, cfg, c, stop, p.riskPct!, p.maxPositionPct!, t, volScale(s, i));
      if (qty <= 0) {
        noteMissed(a, { time: t, accountId: a.id, symbol: sym, side, blockedBy: "notEnoughCash", price: c, readings });
        continue;
      }
      const reason =
        `${long ? "LONG" : "SHORT"} ${sym}: ${p.channel}-bar ${long ? "breakout above" : "breakdown below"} ${fmt(long ? up : lo)} on 6-hour candles, ` +
        `price ${long ? "above" : "below"} the ${p.vwapPeriod}-bar VWAP ${fmt(v)}, RSI ${rs.toFixed(0)}. Stop ${fmt(stop)} (${p.stopAtr} ATR), trails the ${p.exitChannel}-bar ${long ? "low" : "high"}.`;
      openPosition(a, { cfg, symbol: sym, side, qty, price: c, style: "market", time: t, stop, target: null, reason, readings });
    }
  }
}

// ---------------------------------------------------------------- Options (buy calls / puts)

function dailyTrend(d: Series | undefined, t: number, period: number): { dir: "bull" | "bear" | "none"; readings: Readings; closes: number[] } {
  if (!d) return { dir: "none", readings: {}, closes: [] };
  const i = indexAt(d, t); // last COMPLETED daily bar
  if (i < Math.max(period, 20)) return { dir: "none", readings: {}, closes: [] };
  const c = d.close[i]!, v = d.vwap[i]!, e9 = d.ema9[i]!, e20 = d.ema20[i]!;
  const readings: Readings = { dailyClose: round(c, 4), dailyVwap20: round(v, 4), dailyEma9: round(e9, 4), dailyEma20: round(e20, 4) };
  const closes = d.close.slice(0, i + 1);
  if (!ok(c, v, e9, e20)) return { dir: "none", readings, closes };
  if (c > v && e9 > e20) return { dir: "bull", readings, closes };
  if (c < v && e9 < e20) return { dir: "bear", readings, closes };
  return { dir: "none", readings, closes };
}

async function optionMark(ctx: StepContext, ref: OptionContractRef, S: number, sigma: number, t: number): Promise<{ bid: number; ask: number; pricing: "quoted" | "modeled" }> {
  if (ctx.live && ctx.getChain) {
    const chain = await ctx.getChain(ref.underlying);
    const q = chain?.quotes.find((x) => x.occ === ref.occ);
    if (q && q.ask > 0) return { bid: q.bid, ask: q.ask, pricing: "quoted" };
  }
  const m = modeledQuote(ref.type, S, ref.strike, ref.expiry, sigma, t);
  return { bid: m.bid, ask: m.ask, pricing: "modeled" };
}

async function stepOptions(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): Promise<void> {
  const minute = et(t).minutes;
  if (!inRegularSession(t - 1)) return;

  for (const pos of [...a.positions]) {
    if (pos.market !== "option" || !pos.option) continue;
    const ref = pos.option;
    const s = ctx.series[ref.underlying];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const S = s.close[i]!;
    const sigma = Number(pos.entryReadings.sigmaUsed ?? 0.5);
    const q = await optionMark(ctx, ref, S, sigma, t);
    const mid = (q.bid + q.ask) / 2;
    markPrice(a, priceKey(pos), q.bid, mid, q.bid);
    const readings: Readings = { underlying: round(S, 4), optionBid: q.bid, optionAsk: q.ask, pricing: q.pricing, daysToExpiry: round(daysTo(ref.expiry, t), 1) };
    const gain = (q.bid - pos.entryPrice) / pos.entryPrice;
    const trend = dailyTrend(ctx.daily?.[ref.underlying], t, p.vwapPeriod!);
    const wanted = ref.type === "call" ? "bull" : "bear";
    let why: string | null = null;
    if (gain >= p.takeProfitPct!) why = `Take profit: option up ${(gain * 100).toFixed(0)}%`;
    else if (gain <= -p.stopLossPct!) why = `Stop-loss: option down ${(-gain * 100).toFixed(0)}%`;
    else if (daysTo(ref.expiry, t) <= p.exitDte!) why = `Expiry close: ${daysTo(ref.expiry, t).toFixed(0)} days left, sold before time decay speeds up`;
    else if (trend.dir !== "none" && trend.dir !== wanted) why = `Trend flipped to ${trend.dir} on the daily chart`;
    if (why) closePosition(cfg, a, pos, q.bid, "limit", t, `${why}. Sold at bid ${q.bid.toFixed(2)} (${q.pricing}).`, { ...readings, ...trend.readings }, version);
  }

  if (a.positions.some((x) => x.market === "option")) return; // one contract at a time
  if (minute < 10 * 60 || minute > 15 * 60 + 30 || minute % 30 !== 0) return; // check for entries every 30 minutes
  const blockedAll = canEnter(a, p);

  const ranked = cfg.universe
    .map((sym) => {
      const d = ctx.daily?.[sym];
      const i = d ? indexAt(d, t) : -1;
      const dist = d && i >= 0 && ok(d.close[i]!, d.vwap[i]!) ? Math.abs(d.close[i]! / d.vwap[i]! - 1) : 0;
      return { sym, dist };
    })
    .sort((x, y) => y.dist - x.dist);

  for (const { sym } of ranked) {
    const s = ctx.series[sym];
    const i = barAt(s, t);
    if (!s || i < 0) continue;
    const trend = dailyTrend(ctx.daily?.[sym], t, p.vwapPeriod!);
    if (trend.dir === "none") continue;
    const S = s.close[i]!, v = s.vwap[i]!;
    if (!ok(S, v)) continue;
    const type = trend.dir === "bull" ? "call" : "put";
    const fails: string[] = [];
    if (type === "call" ? S <= v : S >= v) fails.push("intradayVwap");
    if (newsEvent(t)) fails.push("newsEvent");
    if (blockedAll) fails.push(blockedAll.split(":")[0]!);
    const sigma = Math.max(0.15, realizedVol(trend.closes, 20) * 1.15);
    const base: Readings = { ...trend.readings, underlying: round(S, 4), sessionVwap: round(v, 4), sigmaUsed: round(sigma, 4) };
    if (fails.length === 1) {
      noteMissed(a, { time: t, accountId: a.id, symbol: sym, side: "long", blockedBy: fails[0]!, price: S, readings: { ...base, wouldBuy: type } });
      continue;
    }
    if (fails.length > 1) continue;
    const rules: PickRules = {
      minDte: p.minDte!,
      maxDte: p.maxDte!,
      minDelta: p.minDelta!,
      maxDelta: p.maxDelta!,
      maxCost: Math.min(equity(a) * p.maxPremiumPct!, buyingPower(a, t)),
      feePerContract: cfg.fees.perContract,
    };
    let pick = null;
    if (ctx.live && ctx.getChain) {
      const chain = await ctx.getChain(sym);
      if (chain) pick = pickFromChain(chain, type, t, rules);
    }
    if (!pick && !ctx.live) pick = pickModeled(sym, S, sigma, type, t, rules);
    if (!pick) {
      noteMissed(a, { time: t, accountId: a.id, symbol: sym, side: "long", blockedBy: "noAffordableContract", price: S, readings: { ...base, wouldBuy: type } });
      continue;
    }
    const entry = pick.ask;
    const readings: Readings = { ...base, contract: pick.ref.occ, strike: pick.ref.strike, expiry: pick.ref.expiry, delta: round(pick.delta, 3), iv: round(pick.iv, 3), optionAsk: pick.ask, optionBid: pick.bid, pricing: pick.ref.pricing };
    const reason =
      `BUY 1 ${sym} ${pick.ref.expiry} ${pick.ref.strike} ${type.toUpperCase()} at ask ${entry.toFixed(2)} (${pick.ref.pricing}): daily trend ${trend.dir} ` +
      `(close ${trend.readings.dailyClose} ${type === "call" ? "above" : "below"} 20-day VWAP ${trend.readings.dailyVwap20}, 9 EMA ${type === "call" ? ">" : "<"} 20 EMA) ` +
      `and price ${type === "call" ? "above" : "below"} today's VWAP ${round(v, 3)}. Delta ${round(pick.delta, 2)}. Exit at +${p.takeProfitPct! * 100}% / -${p.stopLossPct! * 100}%.`;
    const opened = openPosition(a, {
      cfg,
      symbol: sym,
      side: "long",
      qty: 1,
      price: entry,
      style: "limit",
      time: t,
      stop: entry * (1 - p.stopLossPct!),
      target: entry * (1 + p.takeProfitPct!),
      reason,
      readings,
      option: pick.ref,
    });
    if (opened) break;
  }
}

// ---------------------------------------------------------------- Driver

export async function stepAt(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number): Promise<void> {
  rollDay(a, t);
  accrueBorrow(cfg, a, t);
  switch (cfg.strategy) {
    case "vwap_intraday":
      await stepVwapIntraday(cfg, a, p, ctx, t, version);
      if (ctx.ensemble?.length) stepEnsemble(cfg, a, p, ctx, t, version);
      if (ctx.practice || a.positions.some((x) => x.strategyId === PRACTICE_ID)) stepPractice(cfg, a, p, ctx, t, version);
      break;
    case "momentum_intraday":
      await stepMomentum(cfg, a, p, ctx, t, version);
      break;
    case "vwap_trend_daily":
      await stepTrendDaily(cfg, a, p, ctx, t, version);
      break;
    case "vwap_trend_6h":
      await stepTrend6h(cfg, a, p, ctx, t, version);
      break;
    case "vwap_options":
      await stepOptions(cfg, a, p, ctx, t, version);
      break;
  }
  recordEquity(a, t);
}

/** All bar close times in (from, to] across the account's primary series, oldest first. */
export function stepTimes(ctx: StepContext, from: number, to: number): number[] {
  const set = new Set<number>();
  for (const s of Object.values(ctx.series)) for (const ct of s.closeTimes) if (ct > from && ct <= to) set.add(ct);
  return [...set].sort((x, y) => x - y);
}

/** Decides what each noted missed setup would have done with the normal stop and target. */
export function resolveMissed(a: AccountState, ctx: StepContext, now: number, maxBars: number): void {
  for (const m of a.missed) {
    if (m.outcome) continue;
    const s = ctx.series[m.symbol];
    const stop = Number(m.readings.stop), target = Number(m.readings.target);
    if (!s || !Number.isFinite(stop)) {
      if (now - m.time > 3 * 86_400_000) {
        m.outcome = "flat";
        m.resolvedAt = now;
      }
      continue;
    }
    const start = indexAt(s, m.time);
    const end = indexAt(s, now);
    if (start < 0) continue;
    const long = m.side === "long";
    const risk = Math.abs(m.price - stop);
    let outcome: MissedSignal["outcome"];
    let r = 0;
    for (let i = start + 1; i <= end && i <= start + maxBars; i++) {
      const b = s.candles[i]!;
      if (long ? b.l <= stop : b.h >= stop) {
        outcome = "would_lose";
        r = -1;
        break;
      }
      if (Number.isFinite(target) && (long ? b.h >= target : b.l <= target)) {
        outcome = "would_win";
        r = risk > 0 ? Math.abs(target - m.price) / risk : 0;
        break;
      }
    }
    if (!outcome && end - start >= maxBars) {
      const last = s.close[Math.min(end, start + maxBars)]!;
      outcome = "flat";
      r = risk > 0 ? ((last - m.price) * (long ? 1 : -1)) / risk : 0;
    }
    if (outcome) {
      m.outcome = outcome;
      m.outcomeR = round(r, 2);
      m.resolvedAt = now;
    }
  }
}
