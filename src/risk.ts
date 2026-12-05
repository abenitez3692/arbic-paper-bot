// THE RISK FILE. Hard-coded, frozen, and outside the learning loop.
//
// Every stop, loss limit and kill switch the bot obeys is set here and only here.
// - The tuning sweep, the one-rule mutation researcher and the learning loop can change entry rules
//   and exit styles, but they cannot change anything in this file: `enforceRisk` writes these values
//   back over the live settings at every check, so an edit to them by any loop is undone before a trade.
// - Changing a number here takes a code change, a passing test run and a deploy. Nothing at runtime can.
// PAPER ONLY: these limits govern simulated money.
import type { StrategyKind } from "./config.ts";
import type { AccountState, BotState, Position } from "./types.ts";
import { equity, netProfit } from "./engine.ts";
import { round } from "./indicators.ts";

const deepFreeze = <T>(o: T): T => {
  for (const v of Object.values(o as object)) if (v && typeof v === "object") deepFreeze(v);
  return Object.freeze(o);
};

/** Per rule set: risk per trade, biggest position, open-trade cap, daily loss stop and losing-streak pause. */
export const RISK_BY_KIND: Readonly<Record<StrategyKind, Readonly<Record<string, number>>>> = deepFreeze({
  vwap_intraday: { riskPct: 0.01, maxPositionPct: 0.5, maxOpen: 2, dailyLossPct: 0.03, maxConsecLosses: 3 },
  momentum_intraday: { riskPct: 0.01, maxPositionPct: 0.5, maxOpen: 2, dailyLossPct: 0.03, maxConsecLosses: 3 },
  vwap_trend_daily: { positionPct: 0.3, maxOpen: 3, dailyLossPct: 0.04, maxConsecLosses: 3 },
  vwap_trend_6h: { riskPct: 0.02, maxPositionPct: 0.5, maxOpen: 2, dailyLossPct: 0.04, maxConsecLosses: 3 },
  vwap_options: { maxPremiumPct: 0.6, dailyLossPct: 0.2, maxConsecLosses: 2 },
});

/** Account-wide limits that hold for every account and every strategy, lab and practice included. */
export const RISK = deepFreeze({
  /** Never risk more than this share of the account on one trade, whatever a rule set asks for. */
  maxRiskPerTrade: 0.02,
  /** Never put more than this share of the account into one position. */
  maxPositionShare: 0.6,
  /** Kill switch: an account that has lost this share of its starting money stops opening trades. Open trades keep their stops. */
  killSwitchLossPct: 0.25,
  /** Every open position must have a stop. A position whose stop is further than this from entry is flagged. */
  maxStopDistancePct: 0.15,
});

/** The new-coin paper account's limits (it has no tunable settings, so nothing can loosen these). */
export const NEW_COIN_RISK = deepFreeze({
  /** Each coin gets at most this share of the account, bought in three pieces. */
  positionShare: 0.2,
  pieces: 3,
  maxOpen: 2,
  /** Hard stop below the average entry. */
  stopPct: 0.15,
  /** No new buys once the day's closed trades have lost this share of the start. */
  dailyLossPct: 0.1,
  /** Sell whatever is left after this long. */
  maxHoldHours: 24,
  /** Sell at once if the pool's liquidity falls by this share from entry (rug guard). */
  rugLiquidityDrop: 0.5,
  /** Wait this long before buying the same coin again. */
  cooldownHours: 6,
});

/** Writes the frozen limits over an account's live settings. Called on load and at every check. */
export function enforceRisk(kind: StrategyKind, params: Record<string, number>): string[] {
  const fixed: string[] = [];
  for (const [k, v] of Object.entries(RISK_BY_KIND[kind] ?? {})) {
    if (params[k] !== v) {
      if (params[k] != null) fixed.push(`${k} ${params[k]} → ${v}`);
      params[k] = v;
    }
  }
  return fixed;
}

/** Kill switch check, used by every entry path. Returns the halt reason, or null. */
export function killSwitch(a: AccountState): string | null {
  const start = a.startingBalance;
  if (!(start > 0)) return null;
  const lost = -netProfit(a);
  if (lost >= start * RISK.killSwitchLossPct) return `killSwitch: down ${round((lost / start) * 100, 1)}% from the start, no new trades (open trades keep their stops)`;
  return null;
}

/** Caps applied inside position sizing, so no setting anywhere can size past them. */
export const capRisk = (riskPct: number, maxPositionPct: number) => ({
  riskPct: Math.min(riskPct, RISK.maxRiskPerTrade),
  maxPositionPct: Math.min(maxPositionPct, RISK.maxPositionShare),
});

export interface RiskCell {
  /** 0 = nowhere near the limit, 1 = at the limit. */
  used: number;
  text: string;
}
export interface RiskRow {
  account: string;
  symbol: string;
  positionId: string;
  stop: RiskCell;
  loss: RiskCell;
  size: RiskCell;
  account_dd: RiskCell;
}

/** The exit guard's four checks on every open position, as a heatmap the dashboard draws. */
export function riskMatrix(state: BotState, prices: (a: AccountState, p: Position) => number): RiskRow[] {
  const rows: RiskRow[] = [];
  for (const [id, a] of Object.entries(state.live)) {
    const eq = equity(a);
    const lost = Math.max(0, -netProfit(a));
    const dd = a.startingBalance > 0 ? lost / (a.startingBalance * RISK.killSwitchLossPct) : 0;
    for (const p of a.positions) {
      const px = prices(a, p);
      const long = p.side === "long";
      const stopDist = Math.abs(p.entryPrice - p.stop) / p.entryPrice;
      const toStop = long ? (px - p.stop) / (p.entryPrice - p.stop || 1) : (p.stop - px) / (p.stop - p.entryPrice || 1);
      const lossNow = Math.max(0, (long ? p.entryPrice - px : px - p.entryPrice) * p.qty * (p.market === "option" ? 100 : 1));
      const riskBudget = eq * RISK.maxRiskPerTrade;
      const value = px * p.qty * (p.market === "option" ? 100 : 1);
      const clamp = (x: number) => round(Math.max(0, Math.min(1, x)), 3);
      rows.push({
        account: id,
        symbol: p.symbol,
        positionId: p.id,
        stop: { used: clamp(Math.max(stopDist / RISK.maxStopDistancePct, 1 - toStop)), text: `stop ${round(stopDist * 100, 2)}% from entry` },
        loss: { used: clamp(riskBudget > 0 ? lossNow / riskBudget : 0), text: `$${round(lossNow, 2)} down of $${round(riskBudget, 2)} max` },
        size: { used: clamp(eq > 0 ? value / (eq * RISK.maxPositionShare) : 0), text: `${eq > 0 ? round((value / eq) * 100, 1) : 0}% of the account` },
        account_dd: { used: clamp(dd), text: `account down $${round(lost, 2)}, kill switch at $${round(a.startingBalance * RISK.killSwitchLossPct, 2)}` },
      });
    }
  }
  return rows;
}
