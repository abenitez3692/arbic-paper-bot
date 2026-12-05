// The paper broker: positions, fills, fees, shorts, settlement, withdrawals, equity.
// PAPER ONLY. Every "fill" here is an entry in a JSON file. Nothing is ever sent to a broker or exchange.
import type { AccountConfig } from "./config.ts";
import type { AccountState, Position, Readings, RunMode, Side, Trade, OptionContractRef } from "./types.ts";
import { dayKey, stockSessionKey, DAY, HOUR } from "./time.ts";
import { round } from "./indicators.ts";

export function newAccount(cfg: AccountConfig, mode: RunMode, now: number): AccountState {
  return {
    id: cfg.id,
    mode,
    startingBalance: cfg.startingBalance,
    cash: cfg.startingBalance,
    positions: [],
    trades: [],
    cashFlows: [{ time: now, kind: "deposit", amount: cfg.startingBalance, note: "Starting paper balance" }],
    missed: [],
    equityCurve: [{ t: now, equity: cfg.startingBalance }],
    dayKey: dayKey(now),
    dayStartEquity: cfg.startingBalance,
    consecutiveLosses: 0,
    haltedReason: null,
    paramsVersion: 1,
    lastPrices: {},
    unsettled: [],
    lastProcessed: {},
    seq: 0,
    watchlist: { day: "", symbols: [] },
  };
}

const multiplier = (p: Position | { market: string }): number => (p.market === "option" ? 100 : 1);

/** Current value of a position at `price`: what closing it would return to cash before fees. */
export function positionValue(p: Position, price: number): number {
  const m = multiplier(p);
  return p.side === "long" ? p.qty * price * m : p.qty * (2 * p.entryPrice - price) * m;
}

export function equity(a: AccountState): number {
  let eq = a.cash;
  for (const p of a.positions) eq += positionValue(p, a.lastPrices[priceKey(p)] ?? p.entryPrice);
  return eq;
}

export const priceKey = (p: Position): string => p.option?.occ ?? p.symbol;

/** Cash that can be spent now: stock/option sale proceeds wait one business day in a cash account. */
export function buyingPower(a: AccountState, now: number): number {
  settle(a, now);
  const pending = a.unsettled.reduce((s, u) => s + u.amount, 0);
  return Math.max(0, a.cash - pending);
}

export function settle(a: AccountState, now: number): void {
  a.unsettled = a.unsettled.filter((u) => u.settlesAt > now);
}

function nextBusinessDayMs(now: number): number {
  let t = now + DAY;
  while ([0, 6].includes(new Date(t).getUTCDay())) t += DAY;
  return t;
}

export interface FillSpec {
  cfg: AccountConfig;
  symbol: string;
  side: Side;
  qty: number;
  price: number;
  style: "limit" | "market";
  time: number;
  stop: number;
  target: number | null;
  reason: string;
  readings: Readings;
  option?: OptionContractRef;
  strategyId?: string;
}

/** Fee for one fill before any daily rounding: commission plus pass-through fees. */
export function rawFee(cfg: AccountConfig, notional: number, qty: number, style: "limit" | "market", market: string, selling: boolean): number {
  const f = cfg.fees;
  const shares = market === "option" ? qty * 100 : qty;
  const commission = market === "option" ? f.perContract * qty : notional * (style === "limit" ? f.makerPct : f.takerPct);
  const sec = selling ? notional * (f.secFeeRate ?? 0) : 0;
  const cat = shares * (f.catPerShare ?? 0);
  return commission + sec + cat;
}

/**
 * Fee actually charged for a fill. Crypto fees are charged on each fill exactly. Alpaca adds up the day's pass-through fees and
 * rounds the total up to the next cent, so this charges only the part of today's rounded-up total not yet charged.
 */
function chargeFee(a: AccountState, cfg: AccountConfig, notional: number, qty: number, style: "limit" | "market", market: string, selling: boolean, time: number): number {
  const raw = rawFee(cfg, notional, qty, style, market, selling);
  if (!cfg.fees.roundDailyUp || market === "crypto") return round(raw, 6);
  const day = stockSessionKey(time);
  if (!a.regFees || a.regFees.day !== day) a.regFees = { day, accrued: 0, charged: 0 };
  a.regFees.accrued += raw;
  const due = Math.ceil(round(a.regFees.accrued * 100, 6)) / 100;
  const fee = round(Math.max(0, due - a.regFees.charged), 6);
  a.regFees.charged = round(a.regFees.charged + fee, 6);
  return fee;
}

/** What a fill's fee would be, for checking buying power before committing (no state change). */
function previewFee(a: AccountState, cfg: AccountConfig, notional: number, qty: number, style: "limit" | "market", market: string, selling: boolean, time: number): number {
  const copy = a.regFees ? { ...a.regFees } : undefined;
  const fee = chargeFee(a, cfg, notional, qty, style, market, selling, time);
  if (copy) a.regFees = copy;
  else delete a.regFees;
  return fee;
}

function slip(cfg: AccountConfig, price: number, side: Side, opening: boolean, style: "limit" | "market"): number {
  if (cfg.market === "option") return price; // options fill at the quoted ask (buy) and bid (sell)
  // Realistic fills: every fill crosses half the spread; market-style fills also slip.
  // Buying (long entry / short exit) fills higher; selling fills lower.
  const cost = (cfg.fees.spreadPct ?? 0) + (style === "market" ? cfg.fees.slippagePct : 0);
  const buying = (side === "long") === opening;
  return price * (1 + (buying ? 1 : -1) * cost);
}

/** Opens a paper position. Returns null (and changes nothing) if cash or the no-leverage rule doesn't allow it. */
export function openPosition(a: AccountState, f: FillSpec): Position | null {
  const m = f.cfg.market === "option" ? 100 : 1;
  const px = slip(f.cfg, f.price, f.side, true, f.style);
  const notional = f.qty * px * m;
  const selling = f.side === "short"; // a short sale is a sell
  if (!(f.qty > 0) || !(notional > 0)) return null;
  const fee = previewFee(a, f.cfg, notional, f.qty, f.style, f.cfg.market, selling, f.time);
  // No leverage: total exposure after this trade may not exceed equity, and the cash must be there now.
  const exposure = a.positions.reduce((s, p) => s + p.qty * p.entryPrice * multiplier(p), 0);
  if (exposure + notional > equity(a) + 1e-9) return null;
  if (notional + fee > buyingPower(a, f.time) + 1e-9) return null;
  chargeFee(a, f.cfg, notional, f.qty, f.style, f.cfg.market, selling, f.time);
  a.cash = round(a.cash - notional - fee, 6);
  const pos: Position = {
    id: `${a.id}-${a.mode}-${++a.seq}`,
    symbol: f.symbol,
    market: f.cfg.market,
    side: f.side,
    qty: f.qty,
    entryPrice: px,
    entryTime: f.time,
    stop: f.stop,
    target: f.target,
    initialRisk: Math.abs(px - f.stop),
    entryReason: f.reason,
    entryReadings: f.readings,
    feesPaid: fee,
    borrowPaid: 0,
    lastBorrowAccrual: f.time,
    breakevenArmed: false,
    bestPrice: px,
    worstPrice: px,
    ...(f.option ? { option: f.option } : {}),
    ...(f.strategyId ? { strategyId: f.strategyId } : {}),
  };
  a.positions.push(pos);
  a.lastPrices[priceKey(pos)] = px;
  return pos;
}

/** Charges borrow cost on open shorts up to `now` (broker-style: annual rate / 360 per day). */
export function accrueBorrow(cfg: AccountConfig, a: AccountState, now: number): void {
  for (const p of a.positions) {
    if (p.side !== "short" || cfg.fees.shortBorrowAnnual <= 0) continue;
    const hours = (now - p.lastBorrowAccrual) / HOUR;
    if (hours <= 0) continue;
    const price = a.lastPrices[priceKey(p)] ?? p.entryPrice;
    const cost = p.qty * price * multiplier(p) * cfg.fees.shortBorrowAnnual * (hours / (24 * 360));
    p.borrowPaid += cost;
    a.cash = round(a.cash - cost, 6);
    p.lastBorrowAccrual = now;
  }
}

/**
 * Sells part of a position (a scale-out take-profit). The sold part is recorded as its own trade with its
 * share of the entry fees; the rest stays open with the same stop and target.
 */
export function closePartial(
  cfg: AccountConfig,
  a: AccountState,
  p: Position,
  fraction: number,
  rawPrice: number,
  style: "limit" | "market",
  time: number,
  reason: string,
  readings: Readings,
  paramsVersion: number,
): Trade | null {
  const q = p.qty * fraction;
  if (!(q > 0) || q >= p.qty) return null;
  const part: Position = { ...p, id: `${p.id}-part`, qty: q, feesPaid: p.feesPaid * fraction, borrowPaid: p.borrowPaid * fraction };
  a.positions.push(part);
  const trade = closePosition(cfg, a, part, rawPrice, style, time, reason, readings, paramsVersion);
  p.qty -= q;
  p.feesPaid -= part.feesPaid;
  p.borrowPaid -= part.borrowPaid;
  return trade;
}

export function closePosition(
  cfg: AccountConfig,
  a: AccountState,
  p: Position,
  rawPrice: number,
  style: "limit" | "market",
  time: number,
  reason: string,
  readings: Readings,
  paramsVersion: number,
): Trade {
  accrueBorrow(cfg, a, time);
  const m = multiplier(p);
  const px = slip(cfg, rawPrice, p.side, false, style);
  const value = positionValue(p, px);
  const exitFee = chargeFee(a, cfg, p.qty * px * m, p.qty, style, p.market, p.side === "long", time);
  a.cash = round(a.cash + value - exitFee, 6);
  if (cfg.fees.settlesNextDay) a.unsettled.push({ amount: Math.max(0, value - exitFee), settlesAt: nextBusinessDayMs(time) });
  a.positions = a.positions.filter((x) => x.id !== p.id);
  a.lastPrices[priceKey(p)] = px;

  const dir = p.side === "long" ? 1 : -1;
  const gross = (px - p.entryPrice) * p.qty * m * dir;
  const fees = p.feesPaid + exitFee;
  const net = gross - fees - p.borrowPaid;
  const capital = p.qty * p.entryPrice * m;
  const fav = p.side === "long" ? (p.bestPrice - p.entryPrice) / p.entryPrice : (p.entryPrice - p.bestPrice) / p.entryPrice;
  const adv = p.side === "long" ? (p.worstPrice - p.entryPrice) / p.entryPrice : (p.entryPrice - p.worstPrice) / p.entryPrice;
  const trade: Trade = {
    id: p.id,
    accountId: a.id,
    mode: a.mode,
    symbol: p.symbol,
    market: p.market,
    side: p.side,
    qty: round(p.qty, 8),
    entryPrice: round(p.entryPrice, 6),
    exitPrice: round(px, 6),
    entryTime: p.entryTime,
    exitTime: time,
    holdMinutes: Math.round((time - p.entryTime) / 60000),
    grossPnl: round(gross, 4),
    fees: round(fees, 4),
    borrowCost: round(p.borrowPaid, 4),
    netPnl: round(net, 4),
    returnPct: capital > 0 ? round((net / capital) * 100, 3) : 0,
    rMultiple: p.initialRisk > 0 ? round(((px - p.entryPrice) * dir) / p.initialRisk, 2) : 0,
    entryReason: p.entryReason,
    exitReason: reason,
    entryReadings: p.entryReadings,
    exitReadings: readings,
    maxFavorablePct: round(fav * 100, 3),
    maxAdversePct: round(adv * 100, 3),
    paramsVersion,
    carriesToRobinhood: p.side === "long" || p.market === "option",
    ...(p.option ? { option: p.option } : {}),
    ...(p.strategyId ? { strategyId: p.strategyId } : {}),
  };
  a.trades.push(trade);
  a.consecutiveLosses = net < 0 ? a.consecutiveLosses + 1 : 0;
  return trade;
}

/** Updates the latest price and the best/worst price seen for open positions on `key`. */
export function markPrice(a: AccountState, key: string, price: number, high = price, low = price): void {
  a.lastPrices[key] = price;
  for (const p of a.positions) {
    if (priceKey(p) !== key) continue;
    if (p.side === "long") {
      p.bestPrice = Math.max(p.bestPrice, high);
      p.worstPrice = Math.min(p.worstPrice, low);
    } else {
      p.bestPrice = Math.min(p.bestPrice, low);
      p.worstPrice = Math.max(p.worstPrice, high);
    }
  }
}

/** New trading day: reset the daily loss baseline and loss streak. */
export function rollDay(a: AccountState, now: number): void {
  const k = dayKey(now);
  if (k === a.dayKey) return;
  a.dayKey = k;
  a.dayStartEquity = equity(a);
  a.consecutiveLosses = 0;
  a.haltedReason = null;
}

export function recordEquity(a: AccountState, now: number): void {
  const last = a.equityCurve[a.equityCurve.length - 1];
  if (last && now - last.t < HOUR) return;
  a.equityCurve.push({ t: now, equity: round(equity(a), 4) });
  if (a.equityCurve.length > 24 * 120) a.equityCurve.splice(0, a.equityCurve.length - 24 * 120);
}

/**
 * Simulated withdrawal: moves paper profit out of the paper balance and logs it.
 * Allowed only from settled cash that is not in a trade.
 */
export function withdraw(a: AccountState, amount: number, now: number, note: string): { ok: boolean; message: string } {
  if (!(amount > 0)) return { ok: false, message: "Enter an amount above $0." };
  const available = buyingPower(a, now);
  if (amount > available + 1e-9) return { ok: false, message: `Only $${available.toFixed(2)} is settled and not in a trade.` };
  a.cash = round(a.cash - amount, 6);
  a.cashFlows.push({ time: now, kind: "withdrawal", amount: round(amount, 2), note: note || "Simulated withdrawal" });
  a.dayStartEquity = Math.max(0, a.dayStartEquity - amount);
  return { ok: true, message: `Withdrew $${amount.toFixed(2)} (paper).` };
}

export function totalWithdrawn(a: AccountState): number {
  return a.cashFlows.filter((c) => c.kind === "withdrawal").reduce((s, c) => s + c.amount, 0);
}

/** Profit including what was withdrawn: equity + withdrawals - deposits. */
export function netProfit(a: AccountState): number {
  const deposits = a.cashFlows.filter((c) => c.kind === "deposit").reduce((s, c) => s + c.amount, 0);
  return equity(a) + totalWithdrawn(a) - deposits;
}
