// Liquidation Hunter: paper strategy built from Albert's Dec 8, 2026 post (power-law Hawkes cascade trigger plus
// microprice direction), adapted to what Alpaca paper can trade, and improved. PAPER ONLY.
//
// What changed from the post, and why:
//   - The post trades 5-minute "Up or Down" prediction markets. Alpaca has none, and Alpaca crypto is buy-only
//     (no shorting). So the bot BUYS spot coins and only when the signals point up; "down" signals keep it out.
//   - Two setups can point up: a short squeeze (shorts being force-closed = forced buying) and a rebound after a
//     long flush has burned out (the cascade's intensity has dropped back and the book has turned bid-heavy).
//   - The post's results ($53,608 in 50 days) are a social-media claim, not a benchmark. This code measures it.
//
// Two versions run side by side as $100 SHADOW paper accounts (never copied to Alpaca until promoted):
//   "liq-original": the post's rule as written (cascade + liquidation direction + microprice agree -> trade).
//   "liq-improved": size-weighted cascades, 5-level book imbalance on top of the microprice, both setups,
//       spread and volatility filters, a cooldown after each trade, size by signal strength, volatility-sized
//       stops, an early exit when the book flips, and an edge gate: a model fitted on recorded data must predict
//       a move bigger than the full round-trip cost (fees + spread + slippage) plus a buffer.
// A version is promoted (its trades copied to the Alpaca practice account) only when a walk-forward test on
// recorded data shows it beat fees on days it was never fitted on. It is demoted the same way.
import type { AccountConfig } from "./config.ts";
import type { AccountState, Metrics, Readings } from "./types.ts";
import { closePosition, equity, markPrice, newAccount, openPosition, recordEquity, rollDay } from "./engine.ts";
import { metrics } from "./backtest.ts";
import { round } from "./indicators.ts";

// ------------------------------------------------------------------ coins and costs

export const LIQ_COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE"] as const;
export type LiqCoin = (typeof LIQ_COINS)[number];
export const coinSymbol = (coin: string): string => `${coin}-USD`; // the bot's symbol; Alpaca's is BTC/USD

/** Alpaca crypto Tier 1 fees and the bot's usual fill model (same numbers as the other crypto accounts). */
export const LIQ_FEES = {
  makerPct: 0.0015,
  takerPct: 0.0025,
  slippagePct: 0.001,
  spreadPct: 0.0006,
  perContract: 0,
  secFeeRate: 0,
  catPerShare: 0,
  roundDailyUp: false,
  shortBorrowAnnual: 0,
  settlesNextDay: false,
} as const;

/** Full round trip with a market entry and a market exit, in basis points: 2 x (0.25% fee + 0.06% half-spread + 0.10% slippage). */
export const ROUND_TRIP_BPS = 2 * (25 + 6 + 10);

export type LiqVariant = "original" | "improved";
export const LIQ_IDS: Record<LiqVariant, string> = { original: "liq-original", improved: "liq-improved" };
export const LIQ_NAMES: Record<LiqVariant, string> = {
  original: "Liquidation Hunter (as posted)",
  improved: "Liquidation Hunter (improved)",
};

export function liqCfg(v: LiqVariant): AccountConfig {
  return {
    id: LIQ_IDS[v],
    name: LIQ_NAMES[v],
    market: "crypto",
    strategy: "momentum_intraday", // closest kind for shared bookkeeping; its rules live in this file
    universe: LIQ_COINS.map(coinSymbol),
    startingBalance: 100,
    fees: { ...LIQ_FEES },
    allowShort: false,
    robinhoodNote: "Buy-only, so every trade can be copied to Alpaca once this version is promoted.",
    role: "quick",
  };
}

// ------------------------------------------------------------------ one reading per coin every 15 seconds

/** Everything a decision looks at, recorded every 15 seconds per coin so later tests replay exactly what was seen. */
export interface LiqSample {
  t: number;
  coin: string;
  /** Mid price (between best bid and best ask). */
  mid: number;
  /** Spread in basis points. */
  spr: number;
  /** Microprice minus mid, basis points (+ = buyers lean in). */
  mic: number;
  /** 5-level dollar-weighted book imbalance, -1 to +1. */
  imb: number;
  /** Cascade reading, size-weighted Hawkes (improved): intensity divided by the calm rate nu (0 = no fit yet). */
  ex: number;
  /** Same with every liquidation counted equally, as in the post (used by the original version). */
  ex0: number;
  /** Liquidations in the last 2 minutes. */
  n2: number;
  /** Liquidation direction over 2 and 10 minutes: +1 all shorts squeezed (forced buying), -1 all longs flushed. */
  fl2: number;
  fl10: number;
  /** Highest cascade reading in the last 10 minutes. */
  pk: number;
  /** Typical 15-minute move, basis points (standard deviation; 0 = not enough history yet). */
  vol: number;
  /** Price change over the last 5 minutes, basis points. */
  r5: number;
}

export const SAMPLE_KEYS = ["t", "coin", "mid", "spr", "mic", "imb", "ex", "ex0", "n2", "fl2", "fl10", "pk", "vol", "r5"] as const;
export const packSample = (s: LiqSample): (number | string)[] => SAMPLE_KEYS.map((k) => s[k]);
export function unpackSample(row: unknown): LiqSample | null {
  if (!Array.isArray(row) || row.length !== SAMPLE_KEYS.length) return null;
  const o: Record<string, unknown> = {};
  SAMPLE_KEYS.forEach((k, i) => (o[k] = row[i]));
  const s = o as unknown as LiqSample;
  return typeof s.coin === "string" && s.t > 0 && s.mid > 0 ? s : null;
}

// ------------------------------------------------------------------ the decision

export interface LiqModel {
  coef: number[];
  trainedOn: number;
  at: number;
}

export interface Decision {
  enter: boolean;
  why: string;
  setup?: "squeeze" | "rebound";
  strength: number;
  fraction: number;
  stopPct: number;
  targetPct: number;
  horizonMin: number;
  predBps?: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Model inputs. Row 0 is the constant. */
export function design(s: LiqSample, theta: number): number[] {
  const squeeze = s.ex >= theta && s.fl2 > 0 ? Math.min(s.ex / theta, 3) * s.fl2 : 0;
  const flush = s.pk >= theta && s.fl10 < 0 ? Math.min(s.pk / theta, 3) * -s.fl10 * (s.ex <= 0.5 * s.pk ? 1 : 0) : 0;
  return [1, squeeze, flush, clamp(s.mic / 2, -3, 3), s.imb, s.fl2, clamp(s.r5 / 50, -4, 4), Math.log1p(Math.max(0, s.ex))];
}

export const predict = (m: LiqModel | null, x: number[]): number | null => (m && m.coef.length === x.length ? x.reduce((s, v, i) => s + v * m.coef[i]!, 0) : null);

export const PARAMS: Record<LiqVariant, { horizonMin: number; maxOpen: number; cooldownMin: number }> = {
  original: { horizonMin: 15, maxOpen: 2, cooldownMin: 0 },
  improved: { horizonMin: 30, maxOpen: 2, cooldownMin: 10 },
};
/** The improved version only buys when the predicted move beats the round trip by at least this much. */
export const EDGE_BUFFER_BPS = 15;

export function decide(v: LiqVariant, s: LiqSample, theta: number, model: LiqModel | null): Decision {
  const none = (why: string): Decision => ({ enter: false, why, strength: 0, fraction: 0, stopPct: 0, targetPct: 0, horizonMin: PARAMS[v].horizonMin });
  const cascade = s.ex >= theta && s.n2 >= 3;
  if (v === "original") {
    if (!(s.ex0 >= theta && s.n2 >= 3)) return none("no cascade");
    if (!(s.fl2 > 0)) return none("cascade is longs being flushed (points down; Alpaca crypto can't short)");
    if (!(s.mic > 0)) return none("microprice doesn't point up");
    return { enter: true, why: `cascade ${round(s.ex0, 1)}x calm rate, shorts squeezed, microprice +${round(s.mic, 2)} bps`, setup: "squeeze", strength: 1, fraction: 0.5, stopPct: 0.01, targetPct: 0.015, horizonMin: 15 };
  }
  if (s.spr > 8) return none(`spread ${round(s.spr, 1)} bps too wide`);
  if (!(s.vol > 0)) return none("not enough price history yet");
  if (s.vol < ROUND_TRIP_BPS / 2) return none(`too quiet: typical 15-min move ${round(s.vol, 0)} bps can't beat ${ROUND_TRIP_BPS} bps of costs`);
  if (s.vol > 400) return none("too wild right now");
  const squeeze = cascade && s.fl2 >= 0.3 && s.mic > 0.2 && s.imb >= 0.15;
  const rebound = s.pk >= theta && s.fl10 <= -0.3 && s.ex <= 0.5 * s.pk && s.mic > 0.2 && s.imb >= 0.25 && s.r5 < 0;
  if (!squeeze && !rebound) return none(cascade ? "cascade, but the book doesn't agree" : "no cascade");
  const setup = squeeze ? "squeeze" : "rebound";
  const heat = Math.min(squeeze ? s.ex : s.pk, 3 * theta) / (3 * theta);
  const strength = clamp(0.5 * heat + 0.3 * s.imb + 0.2 * Math.min(s.mic, 2) / 2, 0, 1);
  const pred = predict(model, design(s, theta));
  if (pred != null && pred < ROUND_TRIP_BPS + EDGE_BUFFER_BPS)
    return { ...none(`${setup}, but the model expects ${round(pred, 0)} bps, under the ${ROUND_TRIP_BPS + EDGE_BUFFER_BPS} bps needed`), predBps: round(pred, 1) };
  const stopBps = clamp(1.2 * s.vol, 60, 250);
  return {
    enter: true,
    why: `${setup === "squeeze" ? `short squeeze: cascade ${round(s.ex, 1)}x` : `rebound after a long flush (peak ${round(s.pk, 1)}x)`}, book +${round(s.imb, 2)}, microprice +${round(s.mic, 2)} bps${pred != null ? `, model +${round(pred, 0)} bps` : ", model still learning"}`,
    setup,
    strength,
    fraction: 0.2 + 0.4 * strength,
    stopPct: stopBps / 1e4,
    targetPct: (2 * stopBps) / 1e4,
    horizonMin: PARAMS.improved.horizonMin,
    ...(pred != null ? { predBps: round(pred, 1) } : {}),
  };
}

// ------------------------------------------------------------------ one step of a paper account (live and replay share it)

export interface StepEnv {
  v: LiqVariant;
  cfg: AccountConfig;
  acct: AccountState;
  theta: number;
  model: LiqModel | null;
  cooldown: Record<string, number>;
  version: number;
}

const readings = (s: LiqSample, extra: Readings = {}): Readings => ({
  mid: round(s.mid, 6), spreadBps: round(s.spr, 2), microBps: round(s.mic, 2), bookImbalance: round(s.imb, 3), cascade: round(s.ex, 2),
  liqs2m: s.n2, liqFlow2m: round(s.fl2, 2), liqFlow10m: round(s.fl10, 2), peak10m: round(s.pk, 2), vol15mBps: round(s.vol, 1), ret5mBps: round(s.r5, 1), ...extra,
});

/** Applies one reading to one paper account: exits first, then a possible entry. Returns what happened, if anything. */
export function stepLiq(env: StepEnv, s: LiqSample): string | null {
  const { v, cfg, acct } = env;
  const sym = coinSymbol(s.coin);
  rollDay(acct, s.t);
  markPrice(acct, sym, s.mid);
  let did: string | null = null;
  for (const pos of [...acct.positions]) {
    if (pos.symbol !== sym) continue;
    const held = (s.t - pos.entryTime) / 60000;
    const horizon = Number(pos.entryReadings.horizonMin ?? PARAMS[v].horizonMin);
    let exit: { style: "market" | "limit"; price: number; why: string } | null = null;
    if (s.mid <= pos.stop) exit = { style: "market", price: s.mid, why: `Stop-loss ${round(pos.stop, 6)} touched` };
    else if (pos.target != null && s.mid >= pos.target) exit = { style: "limit", price: pos.target, why: `Profit target ${round(pos.target, 6)} reached` };
    else if (held >= horizon) exit = { style: "market", price: s.mid, why: `Time exit after ${Math.round(held)} minutes` };
    else if (v === "improved" && s.imb <= -0.35 && s.mic < -0.3) exit = { style: "market", price: s.mid, why: "Book flipped against the trade" };
    if (!exit) continue;
    closePosition(cfg, acct, pos, exit.price, exit.style, s.t, exit.why, readings(s), env.version);
    if (PARAMS[v].cooldownMin > 0) env.cooldown[s.coin] = s.t + PARAMS[v].cooldownMin * 60000;
    did = `${exit.why}: ${sym}`;
  }
  if (acct.positions.some((p) => p.symbol === sym)) return did;
  if (acct.positions.length >= PARAMS[v].maxOpen) return did;
  if ((env.cooldown[s.coin] ?? 0) > s.t) return did;
  const d = decide(v, s, env.theta, env.model);
  if (!d.enter) return did;
  const stake = equity(acct) * d.fraction;
  const qty = stake / s.mid;
  if (!(stake >= 1)) return did;
  const pos = openPosition(acct, {
    cfg, symbol: sym, side: "long", qty, price: s.mid, style: "market", time: s.t,
    stop: s.mid * (1 - d.stopPct), target: s.mid * (1 + d.targetPct), reason: d.why,
    readings: readings(s, { setup: d.setup ?? "", strength: round(d.strength, 2), horizonMin: d.horizonMin, theta: env.theta, ...(d.predBps != null ? { modelBps: d.predBps } : {}) }),
    strategyId: cfg.id,
  });
  if (pos) did = `Bought ${sym}: ${d.why}`;
  recordEquity(acct, s.t);
  return did;
}

// ------------------------------------------------------------------ replay, labels, model, walk-forward

export function replay(v: LiqVariant, samples: readonly LiqSample[], theta: number, model: LiqModel | null, from: number, to: number): AccountState {
  const cfg = liqCfg(v);
  const acct = newAccount(cfg, "backtest", from);
  acct.research = true;
  const env: StepEnv = { v, cfg, acct, theta, model, cooldown: {}, version: 1 };
  let last: LiqSample | null = null;
  const lastMid: Record<string, number> = {};
  for (const s of samples) {
    if (s.t < from || s.t >= to) continue;
    stepLiq(env, s);
    recordEquity(acct, s.t);
    lastMid[s.coin] = s.mid;
    last = s;
  }
  if (last) for (const p of [...acct.positions]) closePosition(cfg, acct, p, lastMid[p.symbol.replace("-USD", "")] ?? p.entryPrice, "market", last.t, "End of test window", {}, 1);
  return acct;
}

/** Forward return (basis points) `horizonMin` after each sample, from the same coin's later readings. NaN when unknown. */
export function forwardReturns(samples: readonly LiqSample[], horizonMin: number, before = Number.MAX_SAFE_INTEGER): Float64Array {
  const y = new Float64Array(samples.length).fill(Number.NaN);
  const byCoin = new Map<string, number[]>();
  samples.forEach((s, i) => {
    const l = byCoin.get(s.coin) ?? [];
    l.push(i);
    byCoin.set(s.coin, l);
  });
  const H = horizonMin * 60000;
  for (const idx of byCoin.values()) {
    let j = 0;
    for (let k = 0; k < idx.length; k++) {
      const s = samples[idx[k]!]!;
      if (j < k) j = k;
      while (j < idx.length && samples[idx[j]!]!.t < s.t + H) j++;
      if (j >= idx.length) break;
      const f = samples[idx[j]!]!;
      if (f.t > s.t + H + 120_000 || f.t > before) continue; // a gap in the recording, or the answer lies past the cut
      y[idx[k]!] = clamp((f.mid / s.mid - 1) * 1e4, -400, 400);
    }
  }
  return y;
}

/** Ridge regression: (X'X + lambda*n*I)^-1 X'y, constant not penalised. */
export function fitRidge(X: number[][], y: number[], lambda = 0.01): number[] | null {
  const n = X.length;
  const d = X[0]?.length ?? 0;
  if (n < d * 20 || d === 0) return null;
  // Augmented matrix [X'X + penalty | X'y], solved by Gauss-Jordan elimination with partial pivoting.
  const A: Float64Array[] = Array.from({ length: d }, () => new Float64Array(d + 1));
  const at = (i: number, j: number): number => A[i]![j]!;
  const set = (i: number, j: number, v: number): void => {
    A[i]![j] = v;
  };
  for (let r = 0; r < n; r++) {
    const x = X[r]!;
    for (let i = 0; i < d; i++) {
      set(i, d, at(i, d) + x[i]! * y[r]!);
      for (let j = 0; j < d; j++) set(i, j, at(i, j) + x[i]! * x[j]!);
    }
  }
  for (let i = 1; i < d; i++) set(i, i, at(i, i) + lambda * n);
  for (let c = 0; c < d; c++) {
    let piv = c;
    for (let r = c + 1; r < d; r++) if (Math.abs(at(r, c)) > Math.abs(at(piv, c))) piv = r;
    if (Math.abs(at(piv, c)) < 1e-12) return null;
    const tmp = A[c]!;
    A[c] = A[piv]!;
    A[piv] = tmp;
    for (let r = 0; r < d; r++) {
      if (r === c) continue;
      const f = at(r, c) / at(c, c);
      for (let k = c; k <= d; k++) set(r, k, at(r, k) - f * at(c, k));
    }
  }
  return A.map((row, i) => row[d]! / row[i]!);
}

export const MIN_MODEL_ROWS = 2000;

export function fitModel(samples: readonly LiqSample[], theta: number, now: number, before = Number.MAX_SAFE_INTEGER): LiqModel | null {
  const y = forwardReturns(samples, PARAMS.improved.horizonMin, before);
  const X: number[][] = [];
  const Y: number[] = [];
  samples.forEach((s, i) => {
    if (s.t >= before || !Number.isFinite(y[i]!)) return;
    X.push(design(s, theta));
    Y.push(y[i]!);
  });
  if (X.length < MIN_MODEL_ROWS) return null;
  const coef = fitRidge(X, Y);
  return coef ? { coef: coef.map((c) => round(c, 6)), trainedOn: X.length, at: now } : null;
}

export interface WfRow {
  variant: LiqVariant;
  theta: number;
  train: Metrics;
  unseen: Metrics;
  pass: boolean;
  why: string;
}

export interface WalkForwardReport {
  ranAt: number;
  ready: boolean;
  note: string;
  days: number;
  samples: number;
  from: number;
  cut: number;
  to: number;
  rows: WfRow[];
  promoted: LiqVariant | null;
  /** Thresholds chosen on the earlier days, used live. */
  theta: Record<LiqVariant, number>;
}

export const WF = { minDays: 3, minSamples: 3000, trainShare: 0.7, minUnseenTrades: 15, minUnseenPf: 1.1, thetas: [3, 4, 6] } as const;

/**
 * Walk-forward test on recorded readings: thresholds and the model are fitted on the earlier 70% of the time only,
 * then each version is replayed, with full fees, on the later 30% it never saw. A version passes when, on those
 * unseen days, it made money after fees with at least 15 trades and a profit factor of 1.1 or more, and it also made
 * money on the earlier days. The best passing version is promoted; if none passes, none is.
 */
export function walkForward(all: readonly LiqSample[], now: number): WalkForwardReport {
  const samples = [...all].sort((a, b) => a.t - b.t);
  const days = new Set(samples.map((s) => new Date(s.t).toISOString().slice(0, 10))).size;
  const from = samples[0]?.t ?? now;
  const to = (samples[samples.length - 1]?.t ?? now) + 1;
  const base = { ranAt: now, days, samples: samples.length, from, to, rows: [] as WfRow[], promoted: null, theta: { original: 4, improved: 4 } };
  if (days < WF.minDays || samples.length < WF.minSamples)
    return { ...base, ready: false, cut: to, note: `Still recording: ${days} of ${WF.minDays} days and ${samples.length} of ${WF.minSamples} readings needed before the first fair test.` };
  const cut = from + (to - from) * WF.trainShare;
  const rows: WfRow[] = [];
  for (const v of ["original", "improved"] as LiqVariant[]) {
    let best: { theta: number; model: LiqModel | null; train: AccountState } | null = null;
    for (const theta of WF.thetas) {
      const model = v === "improved" ? fitModel(samples, theta, now, cut) : null;
      const train = replay(v, samples, theta, model, from, cut);
      if (!best || metrics(train).netPnl > metrics(best.train).netPnl) best = { theta, model, train };
    }
    const unseen = replay(v, samples, best!.theta, best!.model, cut, to);
    const tm = metrics(best!.train);
    const um = metrics(unseen);
    const fails: string[] = [];
    if (um.trades < WF.minUnseenTrades) fails.push(`only ${um.trades} trades on unseen days (needs ${WF.minUnseenTrades})`);
    if (!(um.netPnl > 0)) fails.push(`lost $${Math.abs(um.netPnl).toFixed(2)} after fees on unseen days`);
    else if (um.profitFactor < WF.minUnseenPf) fails.push(`profit factor ${um.profitFactor} on unseen days (needs ${WF.minUnseenPf})`);
    if (!(tm.netPnl > 0)) fails.push("did not make money on the earlier days either");
    rows.push({ variant: v, theta: best!.theta, train: tm, unseen: um, pass: fails.length === 0, why: fails.length ? fails.join("; ") : "beat fees on unseen days" });
    base.theta[v] = best!.theta;
  }
  const passing = rows.filter((r) => r.pass).sort((a, b) => b.unseen.netPnl - a.unseen.netPnl);
  const promoted = passing[0]?.variant ?? null;
  return {
    ...base,
    ready: true,
    cut,
    rows,
    promoted,
    note: promoted
      ? `${LIQ_NAMES[promoted]} beat fees on unseen days, so its trades now copy to the Alpaca practice account.`
      : "Neither version beat fees on unseen days, so both stay shadow-only (nothing copies to Alpaca).",
  };
}
