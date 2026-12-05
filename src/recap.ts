// Daily and weekly recaps per account, built from the ledger (nothing is stored twice).
import type { AccountState, Trade } from "./types.ts";
import { ACCOUNTS } from "./config.ts";
import { dayKey, weekKey } from "./time.ts";
import { round } from "./indicators.ts";
import { vsMarket } from "./benchmark.ts";
import { equity, netProfit } from "./engine.ts";
import { metrics } from "./backtest.ts";
import { gradeAccount, rankGrades } from "./grade.ts";

export type Period = "daily" | "weekly";

export interface AccountRecap {
  accountId: string;
  name: string;
  period: Period;
  key: string; // e.g. 2026-12-07 or 2026-W50
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnl: number;
  grossPnl: number;
  fees: number;
  borrowCost: number;
  bestTrade: { symbol: string; netPnl: number; side: string } | null;
  worstTrade: { symbol: string; netPnl: number; side: string } | null;
  longs: number;
  shorts: number;
  avgHoldMinutes: number;
  startEquity: number | null;
  endEquity: number | null;
  withdrawn: number;
  missedSetups: number;
  missedWouldHaveWon: number;
  summary: string;
}

const keyOf = (period: Period, t: number): string => (period === "daily" ? dayKey(t) : weekKey(t));

function equityAround(a: AccountState, period: Period, key: string): { start: number | null; end: number | null } {
  let start: number | null = null;
  let end: number | null = null;
  let before: number | null = null;
  for (const p of a.equityCurve) {
    const k = keyOf(period, p.t);
    if (k < key) before = p.equity;
    else if (k === key) {
      if (start == null) start = before ?? p.equity;
      end = p.equity;
    }
  }
  return { start, end };
}

export function recapAccount(a: AccountState, period: Period, key: string, isCurrent: boolean): AccountRecap {
  const name = ACCOUNTS.find((c) => c.id === a.id)?.name ?? a.id;
  const trades: Trade[] = a.trades.filter((t) => keyOf(period, t.exitTime) === key);
  const wins = trades.filter((t) => t.netPnl > 0).length;
  const net = trades.reduce((s, t) => s + t.netPnl, 0);
  const sorted = [...trades].sort((x, y) => y.netPnl - x.netPnl);
  const best = sorted[0];
  const worst = sorted[sorted.length - 1];
  const { start, end } = equityAround(a, period, key);
  const endEq = isCurrent ? round(equity(a), 2) : end;
  const withdrawn = a.cashFlows.filter((c) => c.kind === "withdrawal" && keyOf(period, c.time) === key).reduce((s, c) => s + c.amount, 0);
  const missed = a.missed.filter((m) => keyOf(period, m.time) === key);
  const label = period === "daily" ? "today" : "this week";
  const summary =
    trades.length === 0
      ? `No closed trades ${label}${a.positions.length ? `, ${a.positions.length} still open` : ""}.`
      : `${trades.length} trade${trades.length === 1 ? "" : "s"} ${label}, ${wins} won, net ${net >= 0 ? "+" : "-"}$${Math.abs(net).toFixed(2)}.` +
        (best && best.netPnl > 0 ? ` Best: ${best.side} ${best.symbol} +$${best.netPnl.toFixed(2)}.` : "") +
        (worst && worst.netPnl < 0 ? ` Worst: ${worst.side} ${worst.symbol} -$${Math.abs(worst.netPnl).toFixed(2)}.` : "");
  return {
    accountId: a.id,
    name,
    period,
    key,
    trades: trades.length,
    wins,
    losses: trades.filter((t) => t.netPnl < 0).length,
    winRate: trades.length ? round((wins / trades.length) * 100, 1) : 0,
    netPnl: round(net, 2),
    grossPnl: round(trades.reduce((s, t) => s + t.grossPnl, 0), 2),
    fees: round(trades.reduce((s, t) => s + t.fees, 0), 2),
    borrowCost: round(trades.reduce((s, t) => s + t.borrowCost, 0), 2),
    bestTrade: best ? { symbol: best.symbol, netPnl: best.netPnl, side: best.side } : null,
    worstTrade: worst ? { symbol: worst.symbol, netPnl: worst.netPnl, side: worst.side } : null,
    longs: trades.filter((t) => t.side === "long").length,
    shorts: trades.filter((t) => t.side === "short").length,
    avgHoldMinutes: trades.length ? Math.round(trades.reduce((s, t) => s + t.holdMinutes, 0) / trades.length) : 0,
    startEquity: start == null ? null : round(start, 2),
    endEquity: endEq == null ? null : round(endEq, 2),
    withdrawn: round(withdrawn, 2),
    missedSetups: missed.length,
    missedWouldHaveWon: missed.filter((m) => m.outcome === "would_win").length,
    summary,
  };
}

/** Recaps for every account for one day or week. Defaults to the current one. */
export function recapAll(accounts: Record<string, AccountState>, period: Period, now: number, key?: string): { period: Period; key: string; accounts: AccountRecap[]; total: { netPnl: number; trades: number; equity: number } } {
  const k = key ?? keyOf(period, now);
  const isCurrent = k === keyOf(period, now);
  const list = ACCOUNTS.map((c) => accounts[c.id]).filter((a): a is AccountState => a != null).map((a) => recapAccount(a, period, k, isCurrent));
  return {
    period,
    key: k,
    accounts: list,
    total: {
      netPnl: round(list.reduce((s, r) => s + r.netPnl, 0), 2),
      trades: list.reduce((s, r) => s + r.trades, 0),
      equity: round(Object.values(accounts).reduce((s, a) => s + equity(a), 0), 2),
    },
  };
}

/** Every day or week key that has activity, newest first (for the dashboard's picker). */
export function recapKeys(accounts: Record<string, AccountState>, period: Period): string[] {
  const keys = new Set<string>();
  for (const a of Object.values(accounts)) {
    for (const t of a.trades) keys.add(keyOf(period, t.exitTime));
    for (const p of a.equityCurve) keys.add(keyOf(period, p.t));
  }
  return [...keys].sort().reverse();
}

/** Stats since the start, per account, with each account's grade, rank and readiness. For the weekly email. */
export function sinceStart(accounts: Record<string, AccountState>, backtest: Record<string, AccountState> | null, now: number, holdout: Record<string, AccountState> | null = null) {
  const list = rankGrades(
    ACCOUNTS.map((c) => accounts[c.id]).filter((a): a is AccountState => a != null).map((a) => {
      const m = metrics(a);
      const cfg = ACCOUNTS.find((c) => c.id === a.id)!;
      const vs = vsMarket(cfg, a);
      const g = gradeAccount(a, now, backtest?.[a.id] ?? null, { holdout: holdout?.[a.id] ?? null, vs });
      const net = netProfit(a);
      return {
        accountId: a.id,
        name: ACCOUNTS.find((c) => c.id === a.id)?.name ?? a.id,
        startedAt: a.equityCurve[0]?.t ?? null,
        startingBalance: a.startingBalance,
        equity: round(equity(a), 2),
        netPnl: round(net, 2),
        returnPct: a.startingBalance ? round((net / a.startingBalance) * 100, 2) : 0,
        trades: m.trades,
        wins: m.wins,
        winRate: m.winRate,
        profitFactor: m.profitFactor,
        maxDrawdownPct: m.maxDrawdownPct,
        withdrawn: round(a.cashFlows.filter((c) => c.kind === "withdrawal").reduce((s, c) => s + c.amount, 0), 2),
        open: a.positions.length,
        grade: g,
        vsMarket: vs,
        summary: `${g.allTime.graded ? `Grade ${g.allTime.grade} (${g.allTime.label})` : "Not graded yet"}, ${m.trades} trades, ${m.winRate}% won, ${net >= 0 ? "+" : "-"}$${Math.abs(net).toFixed(2)} since start` +
          (vs.marketPct != null ? ` (${vs.name}: ${vs.marketPct >= 0 ? "+" : ""}${vs.marketPct}%)` : "") + `, readiness ${g.readiness.pct}%.`,
      };
    }),
  );
  return {
    period: "all" as const,
    asOf: now,
    accounts: list,
    readyAccounts: list.filter((x) => x.grade.readiness.meets).map((x) => x.accountId),
    total: {
      equity: round(list.reduce((s, x) => s + x.equity, 0), 2),
      netPnl: round(list.reduce((s, x) => s + x.netPnl, 0), 2),
      trades: list.reduce((s, x) => s + x.trades, 0),
    },
    note: "Paper trading only. Readiness is a record on paper; the bot never places real trades.",
  };
}
