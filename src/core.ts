// The bot's work, independent of where it runs. Both hosts call these:
//   - Netlify: a scheduled check every 15 minutes runs tick(), then any daily job that is due.
//   - Own computer: the same tick() on every bar, plus live price streams between bars (bot.ts).
// Each check replays every closed bar since the last one, so a check every 15 minutes makes the
// same bar-by-bar decisions as one every 5 minutes; it just records them a little later.
// PAPER ONLY: nothing here can reach a broker or exchange account. All data is public and read-only.
import { refreshMovers, scanUniverse } from "./movers.ts";
import { ACCOUNTS, BAR_MINUTES, type AccountConfig } from "./config.ts";
import type { AccountState, BotState, CheckDiag } from "./types.ts";
import type { Storage } from "./storage.ts";
import { closePosition, markPrice, recordEquity, withdraw } from "./engine.ts";
import { newDiag, type Diag, barAt, snapshot, stepAt, stepTimes, resolveMissed, type StepContext } from "./strategies.ts";
import { fetchRaw, buildContext, type RawData } from "./feeds.ts";
import { replay, missedWindowBars } from "./backtest.ts";
import { learn } from "./learn.ts";
import { LAB, labContext, rankLab, replayLab, stepLab } from "./lab.ts";
import type { LabMarket } from "./signals.ts";
import { et, dayKey, inStockSession, DAY, MIN, REG_OPEN, REG_CLOSE, EXT_OPEN } from "./time.ts";
import { round } from "./indicators.ts";
import { SHADOWS, shadowCfg, shadowParams } from "./selective.ts";
import { benchSymbolFor, updateBenchmarks, windowReturn } from "./benchmark.ts";
import { refreshIntel, reviewerVerdict } from "./agents.ts";
import { buildAgentBoard, logCheck, snapshotBefore } from "./activity.ts";
import { DESK_SYMBOL, runDesk } from "./desk.ts";
import { dexGet, stepNewCoins } from "./newcoins.ts";
import { PRACTICE, liftLossStreak, practiceActive, practiceParams } from "./practice.ts";

export const MAX_CATCHUP_MS = 3 * DAY;
export const BACKTEST_DAYS = 30;

export function recordError(state: BotState, source: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  const h = state.health;
  h.lastErrors.unshift({ time: Date.now(), source, message: message.slice(0, 300) });
  h.lastErrors.splice(30);
  console.error(`[${source}] ${message}`);
}

function feed(state: BotState, name: string, ok: boolean, note: string): void {
  state.health.feeds[name] = { ok, at: Date.now(), note };
}

const version = (state: BotState, id: string): number => state.live[id]?.paramsVersion ?? 1;

export function labMarketOf(cfg: AccountConfig): LabMarket | null {
  return cfg.id === "crypto-fast" ? "crypto" : cfg.id === "stocks-fast" ? "stock" : null;
}

/** True for the account that trades stocks on the 23/5 schedule bar by bar (Stocks Fast). */
const tradesOvernight = (cfg: AccountConfig): boolean => cfg.market === "stock" && cfg.strategy === "vwap_intraday";

/** Stock data is only fetched when the market can have new bars (with slack after each close). */
export function stockFeedOpen(t: number, cfg?: AccountConfig): boolean {
  if (cfg && tradesOvernight(cfg)) return inStockSession(t) || inStockSession(t - 40 * MIN);
  const p = et(t);
  return p.weekday >= 1 && p.weekday <= 5 && p.minutes >= 9 * 60 + 30 && p.minutes <= 16 * 60 + 40;
}

/** Fetches fresh public bars for one account and runs its rules on every bar that closed since the last check. */
export async function stepAccount(state: BotState, cfg: AccountConfig, now: number): Promise<StepContext> {
  const a = state.live[cfg.id]!;
  let last = a.lastProcessed["_"] ?? now;
  if (now - last > MAX_CATCHUP_MS) {
    recordError(state, cfg.id, new Error(`was offline since ${new Date(last).toISOString()}; only the last 3 days are replayed`));
    last = now - MAX_CATCHUP_MS;
  }
  // Stock accounts also scan today's movers (and keep watching anything they still hold).
  if (cfg.market === "stock") cfg = { ...cfg, universe: scanUniverse(cfg.universe, state, a.positions.filter((p) => p.market === "stock").map((p) => p.symbol)) };
  const raw = await fetchRaw(cfg, last, now);
  const failed = Object.keys(raw.failures);
  const source = cfg.market === "crypto" ? "Coinbase candles" : "Yahoo bars";
  feed(state, `${cfg.id} bars`, failed.length < cfg.universe.length, failed.length ? `${source}: ${failed.length} symbol(s) failed (${failed.slice(0, 3).join(", ")})` : `${source} ok`);
  if (failed.length) recordError(state, `${cfg.id} feed`, new Error(Object.entries(raw.failures).map(([s, m]) => `${s}: ${m}`).join("; ").slice(0, 280)));

  // Practice mode (on request): loosest settings, no losing-streak pause, a few labeled practice trades.
  const practice = practiceActive(cfg.id, now);
  const lifted = practice && liftLossStreak(a);
  const params = practice ? practiceParams(state.params[cfg.id]!) : state.params[cfg.id]!;
  const ctx = buildContext(cfg, raw, params, true);
  if (practice) ctx.practice = { entriesFrom: now - 20 * MIN, opened: 0 };
  ctx.intel = state.intel ?? null;
  ctx.reviewer = reviewerVerdict(state, cfg.id, version(state, cfg.id));
  const market = BAR_MINUTES === 5 ? labMarketOf(cfg) : null; // lab strategies are tuned on 5-minute bars
  if (market) {
    const top = state.labRanking?.top[market] ?? [];
    if (top.length) ctx.ensemble = top;
    if (state.labRules) ctx.labRules = state.labRules;
  }
  const times = stepTimes(ctx, last, now);
  ctx.diag = newDiag();
  for (const t of times) await stepAt(cfg, a, params, ctx, t, version(state, cfg.id));
  a.lastProcessed["_"] = times.length ? times[times.length - 1]! : last;
  a.lastCheck = finishDiag(ctx.diag, now, "own", cfg.universe.length - failed.length, cfg.universe.length, times.length);
  if (ctx.practice) {
    feed(state, "practice mode", true, `${cfg.name}: ${ctx.practice.note ?? "no new practice trade this check"}${lifted ? "; losing-streak pause lifted" : ""}. On until ${new Date(PRACTICE.until).toISOString().slice(0, 16)} UTC.`);
    delete ctx.practice;
  }
  delete ctx.diag;
  // Latest prices (including the bar still forming) for an up-to-date balance.
  for (const [sym, s] of Object.entries(ctx.series)) {
    const c = s.close[s.close.length - 1];
    if (c != null && Number.isFinite(c) && !a.positions.some((p) => p.symbol === sym && p.option)) markPrice(a, sym, c);
  }
  resolveMissed(a, ctx, now, missedWindowBars(cfg));
  recordEquity(a, now);
  if (market) stepLabMarket(state, market, ctx, now);
  await stepShadows(state, cfg, ctx, now);
  return ctx;
}

/** The high-selectivity test accounts read the same bars as the fast account they copy (no extra downloads). */
async function stepShadows(state: BotState, cfg: AccountConfig, fastCtx: StepContext, now: number): Promise<void> {
  for (const def of SHADOWS) {
    if (def.baseId !== cfg.id) continue;
    const a = state.shadow?.[def.id];
    if (!a) continue;
    const scfg = shadowCfg(def);
    const params = shadowParams(state.params[cfg.id]!);
    const ctx: StepContext = { series: fastCtx.series, live: true, ...(fastCtx.bias ? { bias: fastCtx.bias } : {}), ...(state.labRules ? { labRules: state.labRules } : {}) };
    let last = a.lastProcessed["_"] ?? now;
    if (now - last > MAX_CATCHUP_MS) last = now - MAX_CATCHUP_MS;
    try {
      const times = stepTimes(ctx, last, now);
      for (const t of times) await stepAt(scfg, a, params, ctx, t, version(state, cfg.id));
      if (times.length) a.lastProcessed["_"] = times[times.length - 1]!;
      for (const [sym, sr] of Object.entries(ctx.series)) {
        const c = sr.close[sr.close.length - 1];
        if (c != null && Number.isFinite(c)) markPrice(a, sym, c);
      }
      resolveMissed(a, ctx, now, missedWindowBars(scfg));
      recordEquity(a, now);
    } catch (e) {
      recordError(state, def.id, e);
    }
  }
}

/** The lab accounts for one market read the same bars the fast account just fetched. */
function stepLabMarket(state: BotState, market: LabMarket, fastCtx: StepContext, now: number): void {
  const ctx: StepContext = { series: fastCtx.series, live: true, ...(fastCtx.bias ? { bias: fastCtx.bias } : {}), ...(state.labRules ? { labRules: state.labRules } : {}) };
  for (const lab of LAB) {
    if (lab.market !== market) continue;
    const a = state.lab[lab.cfg.id];
    if (!a) continue;
    let last = a.lastProcessed["_"] ?? now;
    if (now - last > MAX_CATCHUP_MS) last = now - MAX_CATCHUP_MS;
    try {
      const times = stepTimes(ctx, last, now);
      for (const t of times) stepLab(lab, a, ctx, t, 1);
      if (times.length) a.lastProcessed["_"] = times[times.length - 1]!;
      for (const [sym, s] of Object.entries(ctx.series)) {
        const c = s.close[s.close.length - 1];
        if (c != null && Number.isFinite(c)) markPrice(a, sym, c);
      }
      resolveMissed(a, ctx, now, 72);
      recordEquity(a, now);
    } catch (e) {
      recordError(state, lab.cfg.id, e);
    }
  }
}

/** Turns one check's tallies into the dashboard's plain record (top blockers first, one reading per coin). */
export function finishDiag(d: Diag | undefined, now: number, mode: "own" | "crypto shift", ok: number, of: number, newBars: number): CheckDiag {
  const blocks = Object.fromEntries(Object.entries(d?.blocks ?? {}).sort((x, y) => y[1] - x[1]));
  const note = !newBars ? "No new 5-minute bar closed since the last check." : d?.opened ? `${d.opened} trade(s) opened.` : "No trade: every setup failed at least one rule.";
  return { at: now, mode, pricesOk: ok, pricesOf: of, bars: d?.bars ?? 0, setups: d?.setups ?? 0, oneAway: d?.oneAway ?? 0, opened: d?.opened ?? 0, blocks, coins: [...(d?.coins.values() ?? [])], note };
}

/** One check of every account. Accounts run side by side; one account's feed failing never stops the others. */
// ------------------------------------------------------------- crypto shift
// Off-hours rule: when an account's own market is closed it trades crypto with the
// Crypto Fast rules, then switches back 10 minutes before its market reopens, closing any crypto
// trade so it goes back with nothing left in crypto.
// - Options: closed 4:00 PM to 9:30 AM New York and weekends (options keep regular hours).
// - Stocks Fast: stocks trade 23/5 from Dec 6, 2026, so it switches only for the weekend (Friday 8 PM
//   to Sunday 9 PM) and the 8 to 9 PM pause Monday to Thursday. If the free feed has no overnight stock
//   prices, it trades crypto overnight instead of sitting idle.
// - Stocks Momentum: trades regular hours only (9:30 AM to 4:00 PM), so it follows the options schedule.

export const SHIFT_KEY = "_crypto";
const SWITCH_BACK_MINUTES = 10;

/** True when a stock or options account should be trading crypto at time t. Without an account, the options schedule. */
export function cryptoShiftWindow(t: number, cfg?: AccountConfig, noOvernightData = false): boolean {
  const p = et(t);
  if (cfg && cfg.market === "stock" && tradesOvernight(cfg)) {
    if (!inStockSession(t) && !inStockSession(t + SWITCH_BACK_MINUTES * MIN)) return true;
    return noOvernightData && tradesOvernight(cfg) && inStockSession(t) && (p.minutes >= EXT_OPEN || p.minutes < 4 * 60);
  }
  if (p.weekday < 1 || p.weekday > 5) return true;
  return p.minutes < REG_OPEN - SWITCH_BACK_MINUTES || p.minutes >= REG_CLOSE;
}

/** The Crypto Fast rules and fees, applied to another account's money. */
export function shiftConfig(home: AccountConfig): AccountConfig {
  const base = ACCOUNTS.find((c) => c.id === "crypto-fast")!;
  return { ...base, id: home.id, name: home.name };
}

export async function stepCryptoShift(state: BotState, cfg: AccountConfig, now: number, noOvernightData = false): Promise<void> {
  const a = state.live[cfg.id]!;
  const hasCrypto = a.positions.some((p) => p.market === "crypto");
  const inWindow = (t: number) => cryptoShiftWindow(t, cfg, noOvernightData);
  if (!inWindow(now) && !hasCrypto) {
    a.lastProcessed[SHIFT_KEY] = now; // nothing to do; keep the cursor current for the next closed window
    return;
  }
  // No cursor yet (the account started inside a crypto window): start one check back instead of at "now",
  // which found no bars and never moved the cursor, so these accounts never traded crypto.
  let last = a.lastProcessed[SHIFT_KEY] ?? now - 15 * MIN;
  if (now - last > MAX_CATCHUP_MS) last = now - MAX_CATCHUP_MS;
  const base = ACCOUNTS.find((c) => c.id === "crypto-fast")!;
  const scfg = shiftConfig(cfg);
  const params = state.params[base.id]!;
  const v = version(state, base.id);
  const raw = await fetchRaw(base, Math.min(last, now - 15 * MIN), now);
  const failed = Object.keys(raw.failures);
  feed(state, `${cfg.id} crypto shift`, failed.length < base.universe.length, failed.length ? `${failed.length} coin(s) failed` : "Coinbase candles ok");
  const ctx = buildContext(base, raw, params, true);
  ctx.intel = state.intel ?? null;
  ctx.reviewer = reviewerVerdict(state, base.id, version(state, base.id));
  const times = stepTimes(ctx, last, now);
  ctx.diag = newDiag();
  for (const t of times) {
    if (inWindow(t)) {
      await stepAt(scfg, a, params, ctx, t, v);
      continue;
    }
    for (const pos of a.positions.filter((p) => p.market === "crypto")) {
      const sr = ctx.series[pos.symbol];
      const i = barAt(sr, t);
      if (!sr || i < 0) continue;
      closePosition(scfg, a, pos, sr.close[i]!, "market", t, cfg.market === "option" ? "Switching back: the options market opens at 9:30 AM New York, so the crypto trade was closed." : "Switching back: the stock market reopens, so the crypto trade was closed.", snapshot(sr, i), v);
    }
  }
  a.lastProcessed[SHIFT_KEY] = times.length ? times[times.length - 1]! : last;
  if (inWindow(now)) a.lastCheck = finishDiag(ctx.diag, now, "crypto shift", base.universe.length - failed.length, base.universe.length, times.length);
  delete ctx.diag;
  for (const pos of a.positions) {
    if (pos.market !== "crypto") continue;
    const sr = ctx.series[pos.symbol];
    const c = sr?.close[sr.close.length - 1];
    if (c != null && Number.isFinite(c)) markPrice(a, pos.symbol, c);
  }
  resolveMissed(a, ctx, now, missedWindowBars(base));
  recordEquity(a, now);
}

export async function tick(state: BotState, now: number, onCtx?: (cfg: AccountConfig, ctx: StepContext) => void): Promise<void> {
  const ctxs: StepContext[] = [];
  const before = snapshotBefore(state);
  let fastCtx: { cfg: AccountConfig; ctx: StepContext } | null = null;
  // News agent: free headlines and Fear & Greed, refreshed every 30 minutes.
  try {
    await refreshIntel(state, now);
    feed(state, "news", (state.intel?.headlines.length ?? 0) > 0, state.intel?.notes.join("; ") || `${state.intel?.headlines.length ?? 0} headlines`);
  } catch (e) {
    recordError(state, "news agent", e);
  }
  // Movers scanner: today's top stock gainers, losers and most-traded names (every 20 minutes while stocks trade).
  if (ACCOUNTS.some((c) => c.market === "stock" && stockFeedOpen(now, c))) {
    try {
      await refreshMovers(state, now);
      feed(state, "stock movers", (state.movers?.movers.length ?? 0) > 0, `${state.movers?.movers.length ?? 0} movers from ${state.movers?.source ?? "none"}${state.movers?.notes.length ? ` (${state.movers.notes.join("; ")})` : ""}`);
    } catch (e) {
      recordError(state, "movers", e);
    }
  }
  await Promise.all(
    ACCOUNTS.map(async (cfg) => {
      let fresh = false;
      if (cfg.market === "crypto" || stockFeedOpen(now, cfg)) {
        try {
          const ctx = await stepAccount(state, cfg, now);
          ctxs.push(ctx);
          if (cfg.id === "crypto-fast") fastCtx = { cfg, ctx };
          onCtx?.(cfg, ctx);
          fresh = Object.values(ctx.series).some((s) => (s.closeTimes[s.closeTimes.length - 1] ?? 0) >= now - 30 * MIN);
        } catch (e) {
          state.health.failedTicks++;
          recordError(state, cfg.id, e);
        }
      }
      // Same account, run after its own market step so the two never interleave.
      if (cfg.market !== "crypto") {
        const own = state.live[cfg.id]!;
        if (!stockFeedOpen(now, cfg) && !cryptoShiftWindow(now, cfg, !fresh)) {
          own.lastCheck = { at: now, mode: "closed", pricesOk: 0, pricesOf: 0, bars: 0, setups: 0, oneAway: 0, opened: 0, blocks: {}, coins: [], note: "Its market is closed and it is about to switch back from crypto." };
        }
        try {
          await stepCryptoShift(state, cfg, now, !fresh);
        } catch (e) {
          recordError(state, `${cfg.id} crypto shift`, e);
        }
      }
    }),
  );
  try {
    const accounts = [
      ...ACCOUNTS.map((cfg) => ({ cfg, a: state.live[cfg.id]! })),
      ...SHADOWS.filter((d) => state.shadow?.[d.id]).map((d) => ({ cfg: shadowCfg(d), a: state.shadow![d.id]! })),
    ];
    await updateBenchmarks(state, accounts, ctxs, now);
  } catch (e) {
    recordError(state, "benchmark", e);
  }
  try {
    const f = fastCtx as { cfg: AccountConfig; ctx: StepContext } | null;
    if (f) state.agentBoard = buildAgentBoard(state, f.cfg, f.ctx, now) ?? state.agentBoard ?? null;
  } catch (e) {
    recordError(state, "agent board", e);
  }
  try {
    const f = fastCtx as { cfg: AccountConfig; ctx: StepContext } | null;
    if (f) state.desk = runDesk(f.cfg, f.ctx.series[DESK_SYMBOL], now) ?? state.desk ?? null;
  } catch (e) {
    recordError(state, "hold/flat desk", e);
  }
  try {
    await stepNewCoins(state, now, dexGet);
    const fn = state.newcoins?.funnel;
    feed(state, "dexscreener", (fn?.scanned ?? 0) > 0, fn ? `${fn.scanned} new coins scanned, ${fn.survivors.length} passed${fn.notes.length ? ` (${fn.notes.join("; ").slice(0, 200)})` : ""}` : "no run");
  } catch (e) {
    recordError(state, "new-coin pipeline", e);
  }
  try {
    logCheck(state, before, ACCOUNTS, now);
  } catch (e) {
    recordError(state, "activity feed", e);
  }
  const h = state.health;
  h.ticks++;
  h.lastTickAt = now;
}

// ------------------------------------------------------------- daily jobs

/** Days of history each account's learning loop tests on (slow accounts need more days to see enough trades). */
function learnDays(cfg: AccountConfig): number {
  if (cfg.strategy === "vwap_trend_daily") return 365;
  if (cfg.strategy === "vwap_trend_6h") return 120;
  return 30;
}

/** Which daily jobs are due now: after the US close (4:30 PM New York), once per day; the backtest also runs if none exists yet. */
export function dueJobs(state: BotState, now: number): { backtest: boolean; learn: boolean } {
  const p = et(now);
  const today = dayKey(now);
  const afterClose = p.minutes >= 16 * 60 + 30;
  return {
    // Also runs right away when an account has no test yet (a new or renamed account).
    backtest: !state.backtest || !state.holdoutMeta || ACCOUNTS.some((c) => !state.backtest?.[c.id]) || (afterClose && state.jobs.backtest !== today),
    learn: afterClose && p.weekday >= 1 && p.weekday <= 5 && state.jobs.learn !== today,
  };
}

/** Fresh-weeks window: the 30 days just before the days today's settings were tuned on (Yahoo keeps 5-minute bars for 60 days only). */
export function holdoutWindow(cfg: AccountConfig, now: number): { from: number; to: number } {
  const to = now - learnDays(cfg) * DAY;
  const yahoo5m = cfg.market !== "crypto" && (cfg.strategy === "vwap_intraday" || cfg.strategy === "momentum_intraday" || cfg.strategy === "vwap_options");
  return { from: yahoo5m ? now - 57 * DAY : to - 30 * DAY, to };
}

/**
 * Daily: the last 30 days of real bars replayed with today's settings (the backtest), the same settings
 * replayed on fresh weeks they were never tuned on (the overfitting check), the lab on both, the
 * high-selectivity test accounts on both, and buy-and-hold returns for the same windows.
 */
export async function runBacktest(state: BotState, now: number): Promise<void> {
  state.jobs.backtest = dayKey(now);
  const to = now;
  const from = to - BACKTEST_DAYS * DAY;
  const out: Record<string, AccountState> = {};
  const hold: Record<string, AccountState> = {};
  const labOut: Record<string, AccountState> = {};
  const labHold: Record<string, AccountState> = {};
  const shadowOut: Record<string, AccountState> = {};
  const shadowHold: Record<string, AccountState> = {};
  const windows: Record<string, { from: number; to: number }> = {};
  const raws: Record<string, RawData> = {};
  const holdRaws: Record<string, RawData> = {};
  const notes: string[] = [];
  let labHoldWin: { from: number; to: number } | null = null;
  await Promise.all(
    ACCOUNTS.map(async (cfg) => {
      try {
        const raw = await fetchRaw(cfg, from, to);
        raws[cfg.id] = raw;
        if (Object.keys(raw.failures).length) notes.push(`${cfg.id}: missing ${Object.keys(raw.failures).join(", ")}`);
        out[cfg.id] = await replay(cfg, state.params[cfg.id]!, raw, from, to, version(state, cfg.id));
        const market = labMarketOf(cfg);
        if (market) {
          const ctx = labContext(market, raw, false, state.labRules);
          for (const lab of LAB) if (lab.market === market) labOut[lab.cfg.id] = replayLab(lab, ctx, from, to);
        }
        for (const def of SHADOWS) if (def.baseId === cfg.id) shadowOut[def.id] = await replay(shadowCfg(def), shadowParams(state.params[cfg.id]!), raw, from, to, version(state, cfg.id));
      } catch (e) {
        notes.push(`${cfg.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        const w = holdoutWindow(cfg, to);
        windows[cfg.id] = w;
        const raw = await fetchRaw(cfg, w.from, w.to);
        holdRaws[cfg.id] = raw;
        hold[cfg.id] = await replay(cfg, state.params[cfg.id]!, raw, w.from, w.to, version(state, cfg.id));
        const market = labMarketOf(cfg);
        if (market) {
          const ctx = labContext(market, raw, false, state.labRules);
          for (const lab of LAB) if (lab.market === market) labHold[lab.cfg.id] = replayLab(lab, ctx, w.from, w.to);
          labHoldWin = w;
        }
        for (const def of SHADOWS) {
          if (def.baseId !== cfg.id) continue;
          windows[def.id] = w;
          shadowHold[def.id] = await replay(shadowCfg(def), shadowParams(state.params[cfg.id]!), raw, w.from, w.to, version(state, cfg.id));
        }
      } catch (e) {
        notes.push(`${cfg.id} fresh weeks: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  // Buy-and-hold over the same windows, from whichever download has the benchmark's bars.
  const candlesFor = (pool: Record<string, RawData>, symbol: string, prefer: string) => {
    const order = [prefer, ...Object.keys(pool).filter((k) => k !== prefer)];
    for (const id of order) {
      const r = pool[id];
      const c = r?.primary[symbol] ?? r?.daily[symbol];
      if (c?.length) return c;
    }
    return undefined;
  };
  const btBench: Record<string, number | null> = {};
  const hoBench: Record<string, number | null> = {};
  for (const cfg of ACCOUNTS) {
    const sym = benchSymbolFor(cfg);
    btBench[cfg.id] = windowReturn(candlesFor(raws, sym, cfg.id), from, to);
    const w = windows[cfg.id];
    hoBench[cfg.id] = w ? windowReturn(candlesFor(holdRaws, sym, cfg.id), w.from, w.to) : null;
  }
  for (const def of SHADOWS) {
    btBench[def.id] = btBench[def.baseId] ?? null;
    hoBench[def.id] = hoBench[def.baseId] ?? null;
  }
  state.backtest = out;
  state.backtestMeta = {
    ranAt: Date.now(),
    from,
    to,
    bench: btBench,
    note:
      "BACKTEST: the last 30 days of real prices replayed through today's rules, with realistic fills (spread on every fill, slippage on stops and market exits). " +
      "Stock and crypto fills use real bars; option prices are MODELED (Black-Scholes from realized volatility plus a 5% spread) because free historical option quotes don't exist. " +
      "The fast accounts' backtest uses only their own VWAP rules: adding the top-ranked lab strategies here would use a ranking built from these same days." +
      (notes.length ? ` Gaps: ${notes.join("; ")}.` : ""),
  };
  state.holdout = hold;
  state.holdoutMeta = {
    ranAt: Date.now(),
    windows,
    bench: hoBench,
    note:
      "FRESH WEEKS: today's settings replayed on the 30 days just before the days they were tuned on, so a lucky streak in the tuning days can't earn a good grade. " +
      "Stock 5-minute data only goes back 60 days, so the stock and options windows are about 27 days.",
  };
  state.shadowBacktest = shadowOut;
  state.shadowHoldout = shadowHold;
  state.labBacktest = labOut;
  state.labHoldout = labHold;
  state.labRanking = rankLab(labOut, from, to, Date.now(), labHold, labHoldWin);
}

/** Walk-forward learning for every account; adopts at most one small change per account per day. */
export async function runLearning(state: BotState, now: number): Promise<string[]> {
  state.jobs.learn = dayKey(now);
  const log: string[] = [];
  for (const cfg of ACCOUNTS) {
    try {
      const to = Date.now();
      const from = to - learnDays(cfg) * DAY;
      const raw: RawData = await fetchRaw(cfg, from, to);
      const recent = [state.live[cfg.id], state.backtest?.[cfg.id]].filter((x): x is AccountState => x != null);
      const res = await learn(cfg, raw, state.params[cfg.id]!, version(state, cfg.id), from, to, recent, Date.now());
      log.push(`${cfg.name}: ${res.notes.join(" ")}`);
      if (res.change) {
        state.paramHistory.push(res.change);
        if (state.paramHistory.length > 1000) state.paramHistory.splice(0, state.paramHistory.length - 1000);
        if (res.change.adopted) {
          state.params[cfg.id] = res.params;
          state.live[cfg.id]!.paramsVersion = res.change.version;
        }
      }
    } catch (e) {
      recordError(state, `learning ${cfg.id}`, e);
      log.push(`${cfg.name}: learning failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return log;
}

// ------------------------------------------------------------- dashboard requests (queued, applied by the bot)

export interface DashboardRequest {
  kind: "withdraw" | "backtest" | "learn";
  at: number;
  accountId?: string;
  amount?: number;
  note?: string;
}

export function logRequest(state: BotState, kind: string, ok: boolean, message: string): void {
  state.requestLog.unshift({ at: Date.now(), kind, ok, message });
  state.requestLog.splice(50);
}

export function applyWithdraw(state: BotState, accountId: string, amount: number, note: string, now: number): { ok: boolean; message: string } {
  const a = state.live[accountId];
  if (!a) return { ok: false, message: "Unknown account." };
  return withdraw(a, round(amount, 2), now, note);
}

/** Queues a request from the dashboard. On Netlify the next check applies it, so only one writer ever changes the ledger. */
export async function queueRequest(storage: Storage, r: DashboardRequest): Promise<void> {
  const id = `${r.at}-${Math.random().toString(36).slice(2, 10)}`;
  await storage.setJSON(`requests/${id}`, r);
}

/** Applies queued requests; returns which jobs were asked for. */
export async function applyRequests(storage: Storage, state: BotState, now: number): Promise<{ backtest: boolean; learn: boolean }> {
  const want = { backtest: false, learn: false };
  for (const key of await storage.list("requests/")) {
    const r = await storage.getJSON<DashboardRequest>(key);
    await storage.delete(key);
    if (!r) continue;
    if (r.kind === "withdraw") {
      const res = applyWithdraw(state, String(r.accountId ?? ""), Number(r.amount), String(r.note ?? "").slice(0, 120), now);
      logRequest(state, "withdraw", res.ok, `${r.accountId}: ${res.message}`);
    } else if (r.kind === "backtest") want.backtest = true;
    else if (r.kind === "learn") want.learn = true;
  }
  return want;
}
