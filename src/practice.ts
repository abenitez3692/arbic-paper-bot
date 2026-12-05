// Practice mode: Albert asked for paper positions now, while the normal rules see no setups.
// For one account and a set window it (1) runs that account on its loosest settings, (2) lifts the
// losing-streak pause (the daily loss limit stays on), and (3) opens a few labeled practice trades
// on the latest bars, with a stop, a target, a partial take-profit and a trailing stop.
// Every practice trade says so in its reason and carries strategyId "practice".
// PAPER ONLY: this changes simulated trades; it cannot reach any broker or exchange.
import type { AccountConfig } from "./config.ts";
import type { AccountState, Position, Readings } from "./types.ts";
import { closePosition, equity, markPrice, openPosition } from "./engine.ts";
import { barAt, canEnter, exitIfHit, scaleOutAndTrail, sizeByRisk, snapshot, type StepContext } from "./strategies.ts";
import { drawdownScale, volScale } from "./guards.ts";
import { newsVerdict, riskVerdict, scanOrder, stamp, trendVerdict } from "./agents.ts";
import { round } from "./indicators.ts";
import { MIN } from "./time.ts";

type P = Record<string, number>;

export const PRACTICE_ID = "practice";

export interface PracticeWindow {
  accountId: string;
  /** Entries allowed from this time (ms). */
  from: number;
  /** Entries stop at this time (ms). Open practice trades are still managed until they close. */
  until: number;
  /** Most practice trades open at once. */
  maxOpen: number;
  /** Close a practice trade after this many minutes. */
  maxHoldMin: number;
  /** Stop distance: the wider of this many ATRs and minStopPct of price. */
  stopAtr: number;
  minStopPct: number;
  /** Target in multiples of the risk (entry to stop). */
  targetR: number;
}

/** Turned on Dec 5, 2026 at Albert's request ("Open some positions now"); runs to midnight New York. */
export const PRACTICE: PracticeWindow = {
  accountId: "crypto-fast",
  from: Date.parse("2026-12-05T18:00:00Z"),
  until: Date.parse("2026-12-06T05:00:00Z"),
  maxOpen: 3,
  maxHoldMin: 240,
  stopAtr: 1.5,
  minStopPct: 0.01,
  targetR: 2,
};

export const practiceActive = (accountId: string, t: number, w: PracticeWindow = PRACTICE): boolean => accountId === w.accountId && t >= w.from && t < w.until;

/** The account's loosest version: thin volume and choppy markets allowed, no losing-streak pause. */
export function practiceParams(p: P): P {
  return { ...p, minRelVol: Math.min(p.minRelVol ?? 0.5, 0.5), chopMinEr: 0, maxConsecLosses: 0 };
}

/** Lifts a losing-streak pause (never the daily loss limit). Returns true if it lifted one. */
export function liftLossStreak(a: AccountState): boolean {
  if (!a.haltedReason?.startsWith("lossStreak")) return false;
  a.haltedReason = null;
  a.consecutiveLosses = 0;
  return true;
}

const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(2) : Math.abs(n) >= 1 ? n.toFixed(3) : n.toPrecision(4));
const EXITS = { partialPct: 0.5, partialR: 1, trailAtr: 1.5 };

/** Manages open practice trades on this bar and, inside the window, may open one new one. */
export function stepPractice(cfg: AccountConfig, a: AccountState, p: P, ctx: StepContext, t: number, version: number, w: PracticeWindow = PRACTICE): void {
  if (cfg.id !== w.accountId) return;
  for (const pos of [...a.positions]) {
    if (pos.strategyId !== PRACTICE_ID) continue;
    manage(cfg, a, pos, ctx, t, version, w);
  }
  const pr = ctx.practice;
  if (!pr || !practiceActive(cfg.id, t, w) || t < pr.entriesFrom || pr.opened >= 1) return;
  if (cfg.market !== "crypto") return;
  if (a.positions.filter((x) => x.strategyId === PRACTICE_ID).length >= w.maxOpen) return;
  const blocked = canEnter(a, p);
  if (blocked) {
    pr.note = `Practice mode waiting: ${blocked.split(":")[0]}`;
    return;
  }
  const scan = scanOrder(cfg.universe, ctx.series, (x) => barAt(x, t));
  const cands: { sym: string; kind: "bounce" | "turn" | "top" }[] = [];
  for (const sym of scan.order) {
    if (a.positions.some((x) => x.symbol === sym)) continue;
    const s = ctx.series[sym];
    const i = barAt(s, t);
    if (!s || i < 1) continue;
    const b = s.candles[i]!;
    const c = b.c, v = s.vwap[i]!, rs = s.rsi14[i]!, at = s.atr14[i]!, e9 = s.ema9[i]!;
    if (![c, v, rs, at, e9].every(Number.isFinite) || at <= 0) continue;
    if (newsVerdict(ctx.intel, sym, "long", t).block) continue;
    const green = c > b.o;
    if (rs < 45 && (c - v) / at < -1 && green) cands.push({ sym, kind: "bounce" });
    else if (green && c > e9) cands.push({ sym, kind: "turn" });
    else cands.push({ sym, kind: "top" });
  }
  const rank = { bounce: 0, turn: 1, top: 2 } as const;
  cands.sort((x, y) => rank[x.kind] - rank[y.kind]); // stable: scanner order inside each group
  for (const { sym, kind } of cands) {
    const s = ctx.series[sym]!;
    const i = barAt(s, t);
    const c = s.close[i]!, at = s.atr14[i]!, v = s.vwap[i]!, rs = s.rsi14[i]!;
    const stop = c - Math.max(w.stopAtr * at, w.minStopPct * c);
    const target = c + w.targetR * (c - stop);
    const vs = volScale(s, i);
    const qty = sizeByRisk(a, cfg, c, stop, p.riskPct!, p.maxPositionPct!, t, vs);
    if (qty <= 0) continue;
    const why =
      kind === "bounce"
        ? `oversold bounce (RSI ${rs.toFixed(0)}, ${((v - c) / at).toFixed(1)} ATR under VWAP, last bar green)`
        : kind === "turn"
          ? `short-term turn up (last bar green and above the 9 EMA)`
          : `the scanner's strongest coin right now`;
    const readings: Readings = { ...snapshot(s, i), setup: `Practice: ${why}`, practiceMode: true, stop: round(stop, 6), target: round(target, 6), sizeScale: round(vs * drawdownScale(a).scale, 3) };
    stamp(readings, {
      scanner: scan.rank.get(sym),
      trend: trendVerdict(s, i, ctx.bias, barAt(ctx.bias, t)),
      news: newsVerdict(ctx.intel, sym, "long", t).text,
      risk: riskVerdict(c, stop, qty, equity(a), vs * drawdownScale(a).scale),
    });
    const reason =
      `Practice mode (opened on your request, not by the normal rules): LONG ${sym}, ${why}. ` +
      `Stop ${fmt(stop)}, target ${fmt(target)} (${w.targetR}R). Sells half at +1R, then trails the stop ${EXITS.trailAtr} ATR behind; closes after ${w.maxHoldMin / 60} hours at most.`;
    const opened = openPosition(a, { cfg, symbol: sym, side: "long", qty, price: c, style: "market", time: t, stop, target, reason, readings, strategyId: PRACTICE_ID });
    if (opened) {
      pr.opened++;
      pr.note = `Practice mode opened ${sym}`;
      if (ctx.diag) ctx.diag.opened++;
      return;
    }
  }
  pr.note = "Practice mode found no coin it could size";
}

function manage(cfg: AccountConfig, a: AccountState, pos: Position, ctx: StepContext, t: number, version: number, w: PracticeWindow): void {
  const s = ctx.series[pos.symbol];
  const i = barAt(s, t);
  if (!s || i < 0) return;
  const b = s.candles[i]!;
  markPrice(a, pos.symbol, b.c, b.h, b.l);
  if (exitIfHit(cfg, a, pos, s, i, t, version)) return;
  const r = pos.initialRisk;
  if (!pos.breakevenArmed && r > 0 && b.h - pos.entryPrice >= r) {
    pos.breakevenArmed = true;
    pos.stop = Math.max(pos.stop, pos.entryPrice);
  }
  if (scaleOutAndTrail(cfg, a, pos, s, i, t, version, EXITS)) return;
  if (t - pos.entryTime >= w.maxHoldMin * MIN) {
    closePosition(cfg, a, pos, b.c, "market", t, `Practice time stop: held ${Math.round((t - pos.entryTime) / 3_600_000)} hours`, snapshot(s, i), version);
  }
}
