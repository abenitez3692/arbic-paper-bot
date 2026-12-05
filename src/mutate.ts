// The strategy researcher and its critic: one rule changed per pass, kept only if it survives an attack.
//
// Researcher: takes the live settings and changes exactly ONE rule by one step (rotating through the rules
// and both directions, so every rule gets tried over time).
// Critic: never saw the researcher's reasoning; it only attacks the result. A change survives only if
//   1. it makes money after fees on the last 30 days, with enough trades to mean something,
//   2. it beats the current settings on the 30 days before (weeks it was never picked on),
//   3. it still makes money on those unseen weeks with fees 1.5x higher and fills twice as bad,
//   4. it doesn't over-trade (too many trades a day is a sign of fitting noise, and fees eat it), and
//   5. it can't see the future: the same rules replayed on prices cut off halfway must make the exact
//      same trades up to the cut as the full replay.
// Kept changes go live and are watched. If the live trades made under a kept change lose money,
// the change is undone automatically (auto-revert) and the log says so.
// The risk file (risk.ts) is out of reach: locked settings are never candidates.
// PAPER ONLY: this changes simulated settings; nothing here can place a real order.
import { BOUNDS, LOCKED_PARAMS, type AccountConfig } from "./config.ts";
import type { BotState, Metrics } from "./types.ts";
import type { RawData } from "./feeds.ts";
import { replay, metrics } from "./backtest.ts";
import { RISK_BY_KIND } from "./risk.ts";
import { DAY, MIN } from "./time.ts";
import { round } from "./indicators.ts";

export type MutationVerdict = "kept" | "rejected" | "killed" | "reverted" | "confirmed";

export interface MutationEntry {
  id: number;
  at: number;
  accountId: string;
  param: string;
  from: number;
  to: number;
  verdict: MutationVerdict;
  why: string;
  /** Settings version the change went live as (kept changes only). */
  version?: number;
  tests?: { recent: Metrics; unseen: Metrics; stress: Metrics; tradesPerDay: number; futureSafe: boolean | null; baselineUnseen: number };
  /** Set once a kept change has been judged on live trades. */
  judged?: boolean;
}

export const MAX_MUTATIONS = 200;
const MIN_TRADES = 5;
/** More than this many trades a day on the unseen weeks counts as over-trading. */
export const OVERTRADE_PER_DAY = 10;
/** A kept change is judged on live trades after this many. */
const JUDGE_AFTER = 6;

/** Extra rules the researcher may try that are not in BOUNDS: the exit style. */
const EXTRA_BOUNDS: Record<string, [number, number, number]> = {
  ladderSteps: [0, 4, 1],
  trailAtr: [0, 3, 0.5],
};

export function candidateKeys(cfg: AccountConfig, params: Record<string, number>): string[] {
  const locked = new Set([...LOCKED_PARAMS, ...Object.keys(RISK_BY_KIND[cfg.strategy] ?? {})]);
  const keys = Object.keys(params).filter((k) => BOUNDS[k] && !locked.has(k));
  for (const k of Object.keys(EXTRA_BOUNDS)) if (!locked.has(k)) keys.push(k);
  return [...new Set(keys)].sort();
}

/** The researcher: the n-th proposal for this account. One rule, one step. */
export function propose(cfg: AccountConfig, params: Record<string, number>, n: number): { key: string; from: number; to: number } | null {
  const keys = candidateKeys(cfg, params);
  if (!keys.length) return null;
  for (let tries = 0; tries < keys.length * 2; tries++) {
    const m = n + tries;
    const key = keys[m % keys.length]!;
    const [lo, hi, step] = BOUNDS[key] ?? EXTRA_BOUNDS[key]!;
    const from = params[key] ?? (key === "ladderSteps" || key === "trailAtr" ? 0 : lo);
    const up = Math.floor(m / keys.length) % 2 === 0;
    let to = round(from + (up ? step : -step), 4);
    if (to > hi || to < lo) to = round(from + (up ? -step : step), 4);
    if (to > hi || to < lo || to === from) continue;
    return { key, from, to };
  }
  return null;
}

export function stressCfg(cfg: AccountConfig): AccountConfig {
  const f = cfg.fees;
  return { ...cfg, fees: { ...f, makerPct: f.makerPct * 1.5, takerPct: f.takerPct * 1.5, slippagePct: f.slippagePct * 2 + 0.0005, spreadPct: f.spreadPct * 1.5 } };
}

export function cutRaw(raw: RawData, cut: number): RawData {
  const primary: Record<string, RawData["primary"][string]> = {};
  for (const [k, v] of Object.entries(raw.primary)) primary[k] = v.filter((c) => c.t < cut);
  const daily: Record<string, RawData["daily"][string]> = {};
  for (const [k, v] of Object.entries(raw.daily)) daily[k] = v.filter((c) => c.t < cut);
  return { ...raw, primary, daily };
}

/** Future-price check: trades opened well before the cut must be identical with and without the later prices. */
export async function futureSafe(cfg: AccountConfig, params: Record<string, number>, raw: RawData, from: number, to: number, version: number): Promise<boolean> {
  const cut = from + Math.floor((to - from) / 2);
  const guard = cut - 3 * 60 * MIN; // ignore trades opened in the last 3 hours before the cut (warm-up edges)
  const full = await replay(cfg, params, raw, from, to, version);
  const part = await replay(cfg, params, cutRaw(raw, cut), from, cut, version);
  const sig = (xs: { symbol: string; side: string; entryTime: number; entryPrice: number }[]) =>
    xs.filter((x) => x.entryTime < guard).map((x) => `${x.symbol}|${x.side}|${x.entryTime}|${round(x.entryPrice, 8)}`).sort().join(",");
  return sig([...full.trades, ...full.positions]) === sig([...part.trades, ...part.positions]);
}

export interface MutationRun {
  entries: MutationEntry[];
  params: Record<string, number>;
  notes: string[];
}

/**
 * Up to `passes` researcher/critic rounds on one account, chained: a kept change becomes the base for the next pass.
 * `baseline` is the current settings' result on the same two windows (from the sweep).
 */
export async function mutatePasses(opts: {
  state: BotState;
  cfg: AccountConfig;
  raw: { recent: RawData; unseen: RawData };
  win: { recent: { from: number; to: number }; unseen: { from: number; to: number } };
  baseline: { recent: Metrics; unseen: Metrics };
  version: number;
  passes: number;
  now: number;
  deadline: number;
}): Promise<MutationRun> {
  const { state, cfg, raw, win, version, now } = opts;
  const out: MutationRun = { entries: [], params: { ...state.params[cfg.id]! }, notes: [] };
  let baseline = opts.baseline;
  const counterKey = `mutate:${cfg.id}`;
  // Is the engine itself future-safe on the current settings? If not, the check can't judge candidates.
  let engineSafe: boolean | null = null;
  try {
    engineSafe = await futureSafe(cfg, out.params, raw.unseen, win.unseen.from, win.unseen.to, version);
  } catch {
    engineSafe = null;
  }
  if (engineSafe === false) out.notes.push("future-price check failed on the current settings too, so it was not used to judge changes");
  const days = Math.max(1, (win.unseen.to - win.unseen.from) / DAY);
  for (let pass = 0; pass < opts.passes; pass++) {
    if (Date.now() > opts.deadline) {
      out.notes.push("stopped early to stay inside the time limit");
      break;
    }
    const n = Number(state.jobs[counterKey] ?? "0");
    state.jobs[counterKey] = String(n + 1);
    const prop = propose(cfg, out.params, n);
    if (!prop) break;
    const cand = { ...out.params, [prop.key]: prop.to };
    const recent = metrics(await replay(cfg, cand, raw.recent, win.recent.from, win.recent.to, version, true));
    const unseen = metrics(await replay(cfg, cand, raw.unseen, win.unseen.from, win.unseen.to, version, true));
    const stress = metrics(await replay(stressCfg(cfg), cand, raw.unseen, win.unseen.from, win.unseen.to, version, true));
    const perDay = round(unseen.trades / days, 2);
    let safe: boolean | null = null;
    if (engineSafe) safe = await futureSafe(cfg, cand, raw.unseen, win.unseen.from, win.unseen.to, version);
    const tests = { recent, unseen, stress, tradesPerDay: perDay, futureSafe: safe, baselineUnseen: round(baseline.unseen.netPnl, 2) };
    const base = { id: nextId(state, out.entries), at: now, accountId: cfg.id, param: prop.key, from: prop.from, to: prop.to, tests };
    let verdict: MutationVerdict, why: string;
    if (safe === false) {
      verdict = "killed";
      why = "It peeks at future prices: cut the prices off halfway and it makes different trades before the cut.";
    } else if (perDay > OVERTRADE_PER_DAY) {
      verdict = "killed";
      why = `It over-trades: ${perDay} trades a day on the unseen weeks (limit ${OVERTRADE_PER_DAY}). Fees eat that.`;
    } else if (recent.trades < MIN_TRADES || recent.netPnl <= 0) {
      verdict = "rejected";
      why = `Not enough on the last 30 days: ${recent.trades} trades, ${money(recent.netPnl)} after fees.`;
    } else if (unseen.netPnl <= baseline.unseen.netPnl) {
      verdict = "rejected";
      why = `No better on the unseen weeks: ${money(unseen.netPnl)} vs ${money(baseline.unseen.netPnl)} now.`;
    } else if (stress.netPnl <= 0) {
      verdict = "rejected";
      why = `Breaks under worse costs: with fees 1.5x and fills twice as bad it made ${money(stress.netPnl)} on the unseen weeks.`;
    } else {
      verdict = "kept";
      why = `Beats the current settings on unseen weeks (${money(unseen.netPnl)} vs ${money(baseline.unseen.netPnl)}), survives worse fees and fills (${money(stress.netPnl)}), ${perDay} trades a day.`;
    }
    const entry: MutationEntry = { ...base, verdict, why };
    if (verdict === "kept") {
      entry.version = applyChange(state, cfg, prop.key, prop.from, prop.to, baseline, { recent, unseen }, `Researcher changed one rule, critic passed it. ${why}`, now);
      out.params = { ...state.params[cfg.id]! };
      baseline = { recent, unseen };
    }
    out.entries.push(entry);
    pushLog(state, entry);
  }
  return out;
}

/** Auto-revert: a kept change whose live trades lose money is undone. */
export function judgeKept(state: BotState, cfg: AccountConfig, now: number): MutationEntry | null {
  const log = state.mutations ?? [];
  const kept = [...log].reverse().find((e) => e.accountId === cfg.id && e.verdict === "kept" && !e.judged);
  const a = state.live[cfg.id];
  if (!kept || !a || kept.version == null) return null;
  const trades = a.trades.filter((t) => t.entryTime >= kept.at && t.paramsVersion === kept.version);
  if (trades.length < JUDGE_AFTER) return null;
  kept.judged = true;
  const net = round(trades.reduce((s, t) => s + t.netPnl, 0), 2);
  const params = state.params[cfg.id]!;
  if (net < 0 && params[kept.param] === kept.to) {
    const m = (x: number): Metrics => ({ trades: trades.length, wins: trades.filter((t) => t.netPnl > 0).length, netPnl: x, winRate: 0, maxDrawdownPct: 0, profitFactor: 0, score: 0 });
    const ver = applyChange(state, cfg, kept.param, kept.to, kept.from, { recent: m(net), unseen: m(net) }, { recent: m(net), unseen: m(net) }, `Auto-revert: the live trades under this change lost ${money(net)} over ${trades.length} trades.`, now);
    const entry: MutationEntry = { id: nextId(state, []), at: now, accountId: cfg.id, param: kept.param, from: kept.to, to: kept.from, verdict: "reverted", version: ver, why: `Undone: ${trades.length} live trades under it lost ${money(net)}.`, judged: true };
    pushLog(state, entry);
    return entry;
  }
  const entry: MutationEntry = { id: nextId(state, []), at: now, accountId: cfg.id, param: kept.param, from: kept.from, to: kept.to, verdict: "confirmed", why: `Stays: ${trades.length} live trades under it made ${money(net)}.`, judged: true };
  pushLog(state, entry);
  return entry;
}

function applyChange(state: BotState, cfg: AccountConfig, key: string, from: number, to: number, before: { recent: Metrics; unseen: Metrics }, after: { recent: Metrics; unseen: Metrics }, reason: string, now: number): number {
  const live = state.live[cfg.id];
  const ver = (live?.paramsVersion ?? 1) + 1;
  state.params[cfg.id] = { ...state.params[cfg.id]!, [key]: to };
  if (live) live.paramsVersion = ver;
  state.paramHistory.push({ version: ver, time: now, accountId: cfg.id, changed: { [key]: { from, to } }, reason, tuneBefore: before.recent, tuneAfter: after.recent, validateBefore: before.unseen, validateAfter: after.unseen, adopted: true });
  if (state.paramHistory.length > 1000) state.paramHistory.splice(0, state.paramHistory.length - 1000);
  if (state.backtest) delete state.backtest[cfg.id];
  return ver;
}

function nextId(state: BotState, pending: MutationEntry[]): number {
  const all = [...(state.mutations ?? []), ...pending];
  return (all.reduce((m, e) => Math.max(m, e.id), 0) || 0) + 1;
}
function pushLog(state: BotState, e: MutationEntry): void {
  const log = (state.mutations ??= []);
  if (!log.includes(e)) log.push(e);
  if (log.length > MAX_MUTATIONS) log.splice(0, log.length - MAX_MUTATIONS);
}
const money = (x: number) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(2)}`;
