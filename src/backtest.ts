// Replays real historical bars through the exact same rules the live bot uses.
// Results are stored apart from the live run and always labeled "Backtest".
import type { AccountConfig } from "./config.ts";
import type { AccountState, Metrics } from "./types.ts";
import { newAccount, equity, recordEquity } from "./engine.ts";
import { stepAt, stepTimes, resolveMissed } from "./strategies.ts";
import { buildContext, type RawData, barMsFor } from "./feeds.ts";
import { round } from "./indicators.ts";

/** Runs one account over bars closing in (from, to]. Uses option prices modeled from realized volatility. */
export async function replay(cfg: AccountConfig, params: Record<string, number>, raw: RawData, from: number, to: number, version: number, research = false): Promise<AccountState> {
  const ctx = buildContext(cfg, raw, params, false);
  const a = newAccount(cfg, "backtest", from);
  if (research) a.research = true; // comparing versions: without the kill switch every version would stop at -$25 and look the same
  a.paramsVersion = version;
  for (const t of stepTimes(ctx, from, to)) await stepAt(cfg, a, params, ctx, t, version);
  a.lastProcessed["_"] = to;
  resolveMissed(a, ctx, to, missedWindowBars(cfg));
  // Value open positions at the last close so the ending balance is honest.
  for (const [sym, s] of Object.entries(ctx.series)) {
    const last = s.close.findLast((_, i) => s.closeTimes[i]! <= to);
    if (last != null && Number.isFinite(last)) a.lastPrices[sym] = last;
  }
  a.equityCurve.push({ t: to, equity: round(equity(a), 4) });
  recordEquity(a, to);
  return a;
}

/** How many bars a missed setup gets to reach its stop or target before it counts as "flat". */
export function missedWindowBars(cfg: AccountConfig): number {
  const bar = barMsFor(cfg);
  if (bar >= 86_400_000) return 10; // daily: two weeks
  if (bar >= 21_600_000) return 20; // 6-hour: five days
  return Math.round((6 * 3_600_000) / bar); // quick bars: six hours
}

/** Scores one run. Score rewards profit and punishes drawdown, so a lucky single trade can't win. */
export function metrics(a: AccountState, from = 0, to = Number.MAX_SAFE_INTEGER): Metrics {
  const trades = a.trades.filter((t) => t.exitTime > from && t.exitTime <= to);
  const wins = trades.filter((t) => t.netPnl > 0).length;
  const net = trades.reduce((s, t) => s + t.netPnl, 0);
  const grossWin = trades.filter((t) => t.netPnl > 0).reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = -trades.filter((t) => t.netPnl < 0).reduce((s, t) => s + t.netPnl, 0);
  let peak = Number.NEGATIVE_INFINITY;
  let maxDd = 0;
  for (const p of a.equityCurve) {
    if (p.t < from || p.t > to) continue;
    peak = Math.max(peak, p.equity);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - p.equity) / peak);
  }
  const retPct = (net / a.startingBalance) * 100;
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 5 : 0;
  return {
    trades: trades.length,
    wins,
    netPnl: round(net, 2),
    winRate: trades.length ? round((wins / trades.length) * 100, 1) : 0,
    maxDrawdownPct: round(maxDd * 100, 2),
    profitFactor: round(Math.min(pf, 5), 2),
    score: round(retPct - 0.5 * maxDd * 100, 3),
  };
}
