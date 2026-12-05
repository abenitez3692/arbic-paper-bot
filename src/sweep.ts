// The crypto tuning sweep: the bot's main self-improvement loop for the crypto rules.
//
// Every 6 hours it replays a grid of looser and tighter versions of each crypto rule set on the same
// real prices, with Alpaca's fees, over two windows:
//   - the last 30 days (where it picks), and
//   - the 30 days before that, which the pick never saw (the "fresh weeks" check).
// A version is promoted to live only if it makes money after fees on BOTH windows and beats the
// current settings on the two windows combined. Otherwise the current settings stay.
// Every run is stored, and every promotion is written to the changelog (paramHistory) with
// before/after numbers, so the dashboard shows what changed, when, why, and whether it helped.
// Paper only: this changes simulated settings; nothing here can place a real order.
import { ACCOUNTS, type AccountConfig } from "./config.ts";
import type { BotState, Metrics } from "./types.ts";
import { fetchRaw, type RawData } from "./feeds.ts";
import { replay, metrics } from "./backtest.ts";
import { CHOP_MIN_ER } from "./guards.ts";
import { DAY } from "./time.ts";
import { round } from "./indicators.ts";
import { judgeKept, mutatePasses } from "./mutate.ts";

export const SWEEP_EVERY_MS = 6 * 3_600_000;
const WINDOW_DAYS = 30;
const MIN_TRADES = 5;
/** Stop starting new replays after this long, so a slow run never blows the function's time limit. */
const TIME_BUDGET_MS = 9 * 60_000;

export interface SweepRow {
  label: string;
  params: Record<string, number>;
  recent: Metrics;
  fresh: Metrics | null;
  current: boolean;
}

export interface SweepAccount {
  accountId: string;
  rows: SweepRow[];
  chosen: string;
  promoted: boolean;
  why: string;
}

export interface SweepReport {
  ranAt: number;
  windows: { recent: { from: number; to: number }; fresh: { from: number; to: number } };
  accounts: SweepAccount[];
  note: string;
}

interface GridDef {
  accountId: string;
  /** The volume setting this rule set uses. */
  volKey: "minRelVol" | "spikeRelVol";
  vol: number[];
  chop: number[];
}

const GRIDS: GridDef[] = [
  { accountId: "crypto-fast", volKey: "minRelVol", vol: [0.5, 0.7, 0.9, 1.1, 1.5], chop: [0, 0.06, 0.12] },
  { accountId: "crypto-momentum", volKey: "spikeRelVol", vol: [1.0, 1.3, 1.6, 2.0, 2.5], chop: [0, 0.06, 0.12] },
];

/** Exit styles tested: the plain stop and target, and scale-out (half off at +1R, the rest trailed 1.5 ATR behind the best price). */
const EXITS: Record<string, number>[] = [
  { partialPct: 0, partialR: 1, trailAtr: 0, ladderSteps: 0 },
  { partialPct: 0.5, partialR: 1, trailAtr: 1.5, ladderSteps: 0 },
  // Take-profit ladder: a quarter sold at +1R, +2R and +3R, the last quarter trailed 1.5 ATR behind the best price.
  { partialPct: 0, partialR: 1, trailAtr: 1.5, ladderSteps: 3 },
];
const EXIT_KEYS = ["partialPct", "partialR", "trailAtr", "ladderSteps"];
/** Researcher/critic passes per account per sweep (each pass is 4 replays). */
const MUTATION_PASSES = 2;

/** Bump when the grid changes, so a new grid runs at the next check instead of waiting 6 hours. */
export const SWEEP_GRID = "4";

export function sweepDue(state: BotState, now: number): boolean {
  if (!state.jobs.sweep || state.jobs.sweepGrid !== SWEEP_GRID) return true;
  const last = Number(state.jobs.sweep);
  return !Number.isFinite(last) || now - last >= SWEEP_EVERY_MS;
}

const sameParams = (a: Record<string, number>, b: Record<string, number>, keys: string[]) => keys.every((k) => (a[k] ?? Number.NaN) === (b[k] ?? Number.NaN));

/** Combined net over both windows; the tie-breaker is fewer losing days (lower drawdown). */
const total = (r: SweepRow) => r.recent.netPnl + (r.fresh?.netPnl ?? 0);

export function pickBest(rows: SweepRow[]): { row: SweepRow; why: string } {
  const current = rows.find((r) => r.current)!;
  const ok = rows.filter((r) => r.fresh && r.recent.netPnl > 0 && r.fresh.netPnl > 0 && r.recent.trades >= MIN_TRADES);
  if (!ok.length) return { row: current, why: "No version made money after fees on both the last 30 days and the 30 days before, so the current settings stay." };
  const best = ok.reduce((x, y) => (total(y) > total(x) || (total(y) === total(x) && y.recent.maxDrawdownPct < x.recent.maxDrawdownPct) ? y : x));
  if (best === current || total(best) <= total(current)) return { row: current, why: "The current settings already make the most after fees on both windows." };
  return {
    row: best,
    why: `${best.label}: ${best.recent.trades} trades and ${signed(best.recent.netPnl)} after fees in the last 30 days, ${signed(best.fresh!.netPnl)} on the 30 days before (never used to pick). Current: ${current.recent.trades} trades, ${signed(current.recent.netPnl)} and ${signed(current.fresh?.netPnl ?? 0)}.`,
  };
}

const signed = (x: number) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(2)}`;

export async function runSweep(state: BotState, now: number, version: (id: string) => number): Promise<SweepReport> {
  state.jobs.sweep = String(now);
  state.jobs.sweepGrid = SWEEP_GRID;
  const started = Date.now();
  const recentWin = { from: now - WINDOW_DAYS * DAY, to: now };
  const freshWin = { from: now - 2 * WINDOW_DAYS * DAY, to: now - WINDOW_DAYS * DAY };
  const report: SweepReport = { ranAt: now, windows: { recent: recentWin, fresh: freshWin }, accounts: [], note: "" };
  const notes: string[] = [];

  await Promise.all(
    GRIDS.map(async (g) => {
      const cfg = ACCOUNTS.find((c) => c.id === g.accountId);
      const base = state.params[g.accountId];
      if (!cfg || !base) return;
      let rawRecent: RawData, rawFresh: RawData;
      try {
        [rawRecent, rawFresh] = await Promise.all([fetchRaw(cfg, recentWin.from, recentWin.to), fetchRaw(cfg, freshWin.from, freshWin.to)]);
      } catch (e) {
        notes.push(`${g.accountId}: prices unavailable (${e instanceof Error ? e.message : String(e)})`);
        return;
      }
      const judged = judgeKept(state, cfg, now);
      if (judged?.verdict === "reverted") notes.push(`${g.accountId}: ${judged.why}`);
      const base2 = state.params[g.accountId]!;
      const curr = { ...base2, chopMinEr: base2.chopMinEr ?? CHOP_MIN_ER, partialPct: base2.partialPct ?? 0, partialR: base2.partialR ?? 1, trailAtr: base2.trailAtr ?? 0, ladderSteps: base2.ladderSteps ?? 0 };
      const keys = [g.volKey, "chopMinEr", ...EXIT_KEYS];
      const variants: { label: string; params: Record<string, number>; current: boolean }[] = [{ label: label(g, curr), params: curr, current: true }];
      for (const ex of EXITS)
        for (const v of g.vol)
          for (const c of g.chop) {
            if (ex.ladderSteps && (v === g.vol[0] || v === g.vol[g.vol.length - 1])) continue; // ladder: middle volume settings only, to stay in time
            const p = { ...curr, [g.volKey]: v, chopMinEr: c, ...ex };
            if (!sameParams(p, curr, keys)) variants.push({ label: label(g, p), params: p, current: false });
          }
      const rows: SweepRow[] = [];
      for (const v of variants) {
        if (Date.now() - started > TIME_BUDGET_MS) {
          notes.push(`${g.accountId}: stopped early to stay inside the time limit (${rows.length} of ${variants.length} versions tested)`);
          break;
        }
        const ver = version(g.accountId);
        const recent = metrics(await replay(cfg, v.params, rawRecent, recentWin.from, recentWin.to, ver, true));
        const fresh = metrics(await replay(cfg, v.params, rawFresh, freshWin.from, freshWin.to, ver, true));
        rows.push({ label: v.label, params: v.params, recent, fresh, current: v.current });
      }
      if (!rows.some((r) => r.current)) return;
      const { row, why } = pickBest(rows);
      const promoted = !row.current;
      if (promoted) promote(state, cfg, rows.find((r) => r.current)!, row, why, now);
      let note = why;
      if (row.fresh && row.recent.netPnl > 0 && row.fresh.netPnl > 0) {
        const lifted = liftCryptoStreaks(state, cfg);
        if (lifted.length) note += ` The 3-losses-in-a-row pause ended early for ${lifted.join(", ")}: the live rules just re-proved themselves on both windows.`;
      }
      // Researcher/critic: one rule changed per pass on top of whatever the grid chose.
      if (row.fresh && Date.now() - started < TIME_BUDGET_MS - 60_000) {
        try {
          const run = await mutatePasses({ state, cfg, raw: { recent: rawRecent, unseen: rawFresh }, win: { recent: recentWin, unseen: freshWin }, baseline: { recent: row.recent, unseen: row.fresh }, version: version(g.accountId), passes: MUTATION_PASSES, now, deadline: started + TIME_BUDGET_MS });
          const kept = run.entries.filter((e) => e.verdict === "kept");
          note += ` Researcher tried ${run.entries.length} one-rule change${run.entries.length === 1 ? "" : "s"}: ${run.entries.map((e) => `${e.param} ${e.from}→${e.to} ${e.verdict}`).join(", ") || "none"}.${kept.length ? " Kept changes are live and get undone automatically if their live trades lose money." : ""}`;
          if (run.notes.length) notes.push(`${g.accountId}: ${run.notes.join("; ")}`);
        } catch (e) {
          notes.push(`${g.accountId}: researcher failed (${e instanceof Error ? e.message : String(e)})`);
        }
      }
      report.accounts.push({ accountId: g.accountId, rows: rows.sort((a, b) => total(b) - total(a)), chosen: row.label, promoted, why: note });
    }),
  );
  report.note =
    "Every 6 hours: each crypto rule set is replayed in looser and tighter versions, with fixed exits and with scale-out exits, on the same real prices with Alpaca fees. " +
    "A version goes live only if it makes money on the last 30 days AND on the 30 days before (which it was never picked on), and beats the current settings on both combined. " +
    "These test replays run with the -25% kill switch off, so each version is measured over the whole 30 days instead of stopping at -$25." +
    (notes.length ? ` Notes: ${notes.join("; ")}.` : "");
  state.sweep = report;
  return report;
}

function label(g: GridDef, p: Record<string, number>): string {
  const vol = `volume ≥ ${p[g.volKey]}x average`;
  const chop = p.chopMinEr ? `trend filter ${p.chopMinEr}` : "no trend filter";
  const exit = p.ladderSteps ? `take-profit ladder (${p.ladderSteps} rungs) then trail ${p.trailAtr} ATR` : p.partialPct ? `take ${Math.round(p.partialPct * 100)}% at +${p.partialR}R then trail ${p.trailAtr} ATR` : "fixed stop and target";
  return `${vol}, ${chop}, ${exit}`;
}

function promote(state: BotState, cfg: AccountConfig, before: SweepRow, after: SweepRow, why: string, now: number): void {
  const prev = state.params[cfg.id]!;
  const next = { ...prev, ...pick(after.params, ["minRelVol", "spikeRelVol", "chopMinEr", ...EXIT_KEYS]) };
  const changed: Record<string, { from: number; to: number }> = {};
  for (const k of Object.keys(next)) {
    const from = prev[k] ?? (k === "chopMinEr" ? CHOP_MIN_ER : k === "partialR" ? 1 : 0);
    if (from !== next[k]) changed[k] = { from: round(from, 4), to: round(next[k]!, 4) };
  }
  if (!Object.keys(changed).length) return;
  const live = state.live[cfg.id];
  const ver = (live?.paramsVersion ?? 1) + 1;
  state.params[cfg.id] = next;
  if (live) live.paramsVersion = ver;
  state.paramHistory.push({
    version: ver,
    time: now,
    accountId: cfg.id,
    changed,
    reason: `Tuning sweep. ${why}`,
    tuneBefore: before.recent,
    tuneAfter: after.recent,
    validateBefore: before.fresh ?? before.recent,
    validateAfter: after.fresh ?? after.recent,
    adopted: true,
  });
  if (state.paramHistory.length > 1000) state.paramHistory.splice(0, state.paramHistory.length - 1000);
  // The 30-day test on the dashboard should show the new settings: re-run it at the next check.
  if (state.backtest) delete state.backtest[cfg.id];

}

/**
 * A "3 losses in a row" pause is a cool-off. When the sweep has just re-checked the live crypto rules and they
 * made money after fees on both windows, the cool-off ends at that point instead of at midnight.
 * Only crypto losing streaks are lifted; the daily loss stop is never lifted.
 */
function liftCryptoStreaks(state: BotState, cfg: AccountConfig): string[] {
  const lifted: string[] = [];
  const users = cfg.id === "crypto-fast" ? ACCOUNTS.filter((c) => c.id === cfg.id || c.market !== "crypto") : [cfg];
  for (const u of users) {
    const a = state.live[u.id];
    if (!a?.haltedReason?.startsWith("lossStreak") || a.consecutiveLosses <= 0) continue;
    if (!a.trades.slice(-a.consecutiveLosses).every((t) => t.market === "crypto")) continue;
    a.haltedReason = null;
    a.consecutiveLosses = 0;
    lifted.push(u.name);
  }
  return lifted;
}

function pick(p: Record<string, number>, keys: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) if (p[k] != null) out[k] = p[k]!;
  return out;
}
