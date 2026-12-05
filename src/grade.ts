// Self-grading for every paper account: a letter grade on a fixed scale, a rank, and a readiness score
// that shows how close the account is to a proven record. Readiness is a paper-trading measure only:
// nothing here places a trade or connects to a broker.
import type { AccountState, Metrics } from "./types.ts";
import { metrics } from "./backtest.ts";
import { round } from "./indicators.ts";
import type { VsMarket } from "./benchmark.ts";

/** The grading scale, best first. A score is 0 to 100. */
export const SCALE = [
  { grade: "A+", min: 90, label: "Excellent" },
  { grade: "A", min: 80, label: "Strong" },
  { grade: "B", min: 70, label: "Good" },
  { grade: "C", min: 60, label: "Fair" },
  { grade: "D", min: 50, label: "Weak" },
  { grade: "F", min: 0, label: "Failing" },
] as const;

/** How the score is built. Weights add up to 100. */
export const WEIGHTS = { edge: 35, profitFactor: 30, drawdown: 20, returns: 15 } as const;

/** Fewer closed trades than this and the account is not graded yet. Under EARLY_TRADES the grade is marked early. */
export const MIN_GRADED_TRADES = 10;
export const EARLY_TRADES = 30;

/** What "meets readiness" requires. All must pass. */
export const READINESS = { trades: 50, days: 14, profitFactor: 1.3, maxDrawdownPct: 15, backtestProfitFactor: 1.1, freshProfitFactor: 1.1, freshTrades: 5 } as const;

const DAY = 86_400_000;
const clamp = (n: number, lo = 0, hi = 100): number => Math.max(lo, Math.min(hi, n));

/** Lowest win rate (in %) the record supports with 95% confidence (Wilson score interval). */
export function provenWinRate(wins: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = wins / n;
  const d = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return round(((centre - spread) / d) * 100, 1);
}

/** Win rate (in %) needed to break even given the account's own average win and loss. */
export function breakEvenWinRate(avgWin: number, avgLoss: number): number {
  if (avgWin <= 0 && avgLoss <= 0) return 50;
  if (avgWin <= 0) return 100;
  return round((avgLoss / (avgWin + avgLoss)) * 100, 1);
}

export function letterFor(score: number): { grade: string; label: string } {
  const s = SCALE.find((x) => score >= x.min) ?? SCALE[SCALE.length - 1]!;
  return { grade: s.grade, label: s.label };
}

export interface GradeParts {
  edge: number;
  profitFactor: number;
  drawdown: number;
  returns: number;
}

export interface Grade {
  graded: boolean;
  grade: string; // "A+".."F", or "—" when not graded yet
  label: string;
  score: number | null;
  early: boolean;
  parts: GradeParts | null;
  trades: number;
  winRate: number;
  provenWinRate: number;
  breakEvenWinRate: number;
  profitFactor: number;
  maxDrawdownPct: number;
  returnPct: number;
}

export interface ReadinessCheck {
  key: "trades" | "days" | "edge" | "profitFactor" | "drawdown" | "profitable" | "backtest" | "freshWeeks" | "beatsMarket";
  label: string;
  pass: boolean;
  progress: number; // 0..1
  have: string;
  need: string;
}

export interface Readiness {
  pct: number; // 0..100
  meets: boolean;
  summary: string;
  checks: ReadinessCheck[];
}

export interface AccountGrade {
  allTime: Grade;
  last7Days: Grade;
  trend: "up" | "down" | "flat" | null;
  readiness: Readiness;
  /** Today's settings on fresh weeks they were never tuned on (null until the daily test has run). */
  freshWeeks: Metrics | null;
  /** Return since start against buying and holding Bitcoin or the S&P 500 over the same time. */
  vsMarket: VsMarket | null;
  rank?: number;
  rankOf?: number;
}

function gradeFrom(a: AccountState, m: Metrics, from: number, to: number): Grade {
  const trades = a.trades.filter((t) => t.exitTime > from && t.exitTime <= to);
  const winsArr = trades.filter((t) => t.netPnl > 0);
  const lossArr = trades.filter((t) => t.netPnl < 0);
  const avgWin = winsArr.length ? winsArr.reduce((s, t) => s + t.netPnl, 0) / winsArr.length : 0;
  const avgLoss = lossArr.length ? -lossArr.reduce((s, t) => s + t.netPnl, 0) / lossArr.length : 0;
  const proven = provenWinRate(m.wins, m.trades);
  const be = breakEvenWinRate(avgWin, avgLoss);
  const returnPct = a.startingBalance ? round((m.netPnl / a.startingBalance) * 100, 2) : 0;
  const base = { trades: m.trades, winRate: m.winRate, provenWinRate: proven, breakEvenWinRate: be, profitFactor: m.profitFactor, maxDrawdownPct: m.maxDrawdownPct, returnPct };
  if (m.trades < MIN_GRADED_TRADES) return { graded: false, grade: "—", label: `Needs ${MIN_GRADED_TRADES - m.trades} more trade${MIN_GRADED_TRADES - m.trades === 1 ? "" : "s"}`, score: null, early: true, parts: null, ...base };
  const parts: GradeParts = {
    // Proven win % against the win % this account needs to break even: 20 points ahead scores 100, 20 behind scores 0.
    edge: round(clamp(50 + (proven - be) * 2.5), 1),
    // Profit factor 0.5 scores 0, 2.0 or better scores 100.
    profitFactor: round(clamp(((m.profitFactor - 0.5) / 1.5) * 100), 1),
    // No drop scores 100, a 25% drop from the high scores 0.
    drawdown: round(clamp(100 - m.maxDrawdownPct * 4), 1),
    // -10% scores 0, +20% or better scores 100.
    returns: round(clamp(((returnPct + 10) / 30) * 100), 1),
  };
  const score = round((parts.edge * WEIGHTS.edge + parts.profitFactor * WEIGHTS.profitFactor + parts.drawdown * WEIGHTS.drawdown + parts.returns * WEIGHTS.returns) / 100, 1);
  const l = letterFor(score);
  return { graded: true, grade: l.grade, label: l.label, score, early: m.trades < EARLY_TRADES, parts, ...base };
}

export interface GradeExtras {
  holdout?: AccountState | null;
  vs?: VsMarket | null;
}

function readinessOf(a: AccountState, g: Grade, now: number, backtest: AccountState | null, fresh: Metrics | null, vs: VsMarket | null): Readiness {
  const startedAt = a.equityCurve[0]?.t ?? a.trades[0]?.entryTime ?? now;
  const days = Math.max(0, (now - startedAt) / DAY);
  const bt = backtest ? metrics(backtest) : null;
  const checks: ReadinessCheck[] = [
    { key: "trades", label: `At least ${READINESS.trades} closed trades`, pass: g.trades >= READINESS.trades, progress: g.trades / READINESS.trades, have: `${g.trades}`, need: `${READINESS.trades}` },
    { key: "days", label: `At least ${READINESS.days} days of live paper trading`, pass: days >= READINESS.days, progress: days / READINESS.days, have: `${days.toFixed(1)} days`, need: `${READINESS.days} days` },
    {
      key: "edge",
      label: "Proven win rate beats the win rate it needs to break even",
      pass: g.trades > 0 && g.provenWinRate > g.breakEvenWinRate,
      progress: g.breakEvenWinRate > 0 ? g.provenWinRate / g.breakEvenWinRate : 0,
      have: `${g.provenWinRate}% proven`,
      need: `above ${g.breakEvenWinRate}%`,
    },
    { key: "profitFactor", label: `Profit factor at least ${READINESS.profitFactor}`, pass: g.profitFactor >= READINESS.profitFactor, progress: g.profitFactor / READINESS.profitFactor, have: `${g.profitFactor}`, need: `${READINESS.profitFactor}` },
    {
      key: "drawdown",
      label: `Biggest drop from its high under ${READINESS.maxDrawdownPct}%`,
      pass: g.maxDrawdownPct <= READINESS.maxDrawdownPct,
      progress: g.maxDrawdownPct <= READINESS.maxDrawdownPct ? 1 : READINESS.maxDrawdownPct / g.maxDrawdownPct,
      have: `${g.maxDrawdownPct}%`,
      need: `under ${READINESS.maxDrawdownPct}%`,
    },
    { key: "profitable", label: "In profit overall after fees", pass: g.returnPct > 0, progress: g.returnPct > 0 ? 1 : 0, have: `${g.returnPct > 0 ? "+" : ""}${g.returnPct}%`, need: "above 0%" },
    {
      key: "backtest",
      label: `30-day test agrees (profit factor at least ${READINESS.backtestProfitFactor})`,
      pass: !!bt && bt.trades >= MIN_GRADED_TRADES && bt.profitFactor >= READINESS.backtestProfitFactor,
      progress: bt && bt.trades >= MIN_GRADED_TRADES ? bt.profitFactor / READINESS.backtestProfitFactor : 0,
      have: bt ? (bt.trades >= MIN_GRADED_TRADES ? `${bt.profitFactor}` : `only ${bt.trades} test trades`) : "not run yet",
      need: `${READINESS.backtestProfitFactor}`,
    },
    {
      key: "freshWeeks",
      label: `Holds up on fresh weeks it was never tuned on (profit factor at least ${READINESS.freshProfitFactor}, in profit)`,
      pass: !!fresh && fresh.trades >= READINESS.freshTrades && fresh.profitFactor >= READINESS.freshProfitFactor && fresh.netPnl > 0,
      progress: fresh && fresh.trades >= READINESS.freshTrades ? (fresh.netPnl > 0 ? fresh.profitFactor / READINESS.freshProfitFactor : Math.min(0.5, fresh.profitFactor / READINESS.freshProfitFactor)) : 0,
      have: fresh ? (fresh.trades >= READINESS.freshTrades ? `PF ${fresh.profitFactor}, ${fresh.netPnl >= 0 ? "+" : "-"}$${Math.abs(fresh.netPnl).toFixed(2)}` : `only ${fresh.trades} trades`) : "not run yet",
      need: `PF ${READINESS.freshProfitFactor}, above $0`,
    },
    {
      key: "beatsMarket",
      label: vs ? `Beats ${vs.name} over the same time` : "Beats simply holding the market",
      pass: !!vs && vs.beats === true,
      progress: vs && vs.marketPct != null ? (vs.beats ? 1 : vs.accountPct > 0 && vs.marketPct > 0 ? vs.accountPct / vs.marketPct : 0) : 0,
      have: vs ? `${vs.accountPct >= 0 ? "+" : ""}${vs.accountPct}%` : "no price yet",
      need: vs && vs.marketPct != null ? `above ${vs.marketPct >= 0 ? "+" : ""}${vs.marketPct}%` : "waiting for the market price",
    },
  ].map((c) => ({ ...c, progress: round(clamp(c.progress, 0, 1), 3) })) as ReadinessCheck[];
  const pct = round((checks.reduce((s, c) => s + c.progress, 0) / checks.length) * 100, 0);
  const meets = checks.every((c) => c.pass);
  const missing = checks.filter((c) => !c.pass);
  const summary = meets
    ? "Meets readiness on paper. It never trades real money by itself."
    : `Not ready yet: ${missing.length} of ${checks.length} checks left (${missing.map((c) => c.key === "trades" ? `${Math.max(0, READINESS.trades - g.trades)} more trades` : c.key === "days" ? `${Math.max(0, Math.ceil(READINESS.days - days))} more days` : c.label.toLowerCase()).join("; ")}).`;
  return { pct, meets, summary, checks };
}

/** Grades one account from its own ledger. `backtest` is the same account's 30-day test, when it has run. */
export function gradeAccount(a: AccountState, now: number, backtest: AccountState | null = null, extras: GradeExtras = {}): AccountGrade {
  const allTime = gradeFrom(a, metrics(a), 0, Number.MAX_SAFE_INTEGER);
  const from7 = now - 7 * DAY;
  const last7Days = gradeFrom(a, metrics(a, from7, now), from7, now);
  const trend = allTime.graded && last7Days.graded && allTime.score != null && last7Days.score != null
    ? (last7Days.score - allTime.score > 3 ? "up" : allTime.score - last7Days.score > 3 ? "down" : "flat")
    : null;
  const freshWeeks = extras.holdout ? metrics(extras.holdout) : null;
  const vs = extras.vs ?? null;
  return { allTime, last7Days, trend, readiness: readinessOf(a, allTime, now, backtest, freshWeeks, vs), freshWeeks, vsMarket: vs };
}

/** Ranks graded accounts by score (best first); ungraded ones go last, by readiness. Mutates and returns the list. */
export function rankGrades<T extends { grade: AccountGrade }>(list: T[]): T[] {
  const sorted = [...list].sort((x, y) => {
    const sx = x.grade.allTime.score, sy = y.grade.allTime.score;
    if (sx != null && sy != null) return sy - sx;
    if (sx != null) return -1;
    if (sy != null) return 1;
    return y.grade.readiness.pct - x.grade.readiness.pct;
  });
  sorted.forEach((x, i) => { x.grade.rank = i + 1; x.grade.rankOf = sorted.length; });
  return list;
}
