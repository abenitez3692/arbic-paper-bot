// The entry/exit rule test. Each candidate rule is replayed on real prices with Alpaca's fees, one at a time,
// on top of the live crypto settings, over two windows:
//   - the last 30 days ("recent"), and
//   - the 30 days before that ("unseen"), which the live settings were never picked on.
// A rule is switched on only if it makes MORE money on the unseen weeks (by at least $0.50), does not lose more
// than $0.50 of the recent result, and still leaves at least 5 trades in each window (a rule that simply stops
// all trading would otherwise "win" while every setting loses money). Rules are tried in order and build on the
// ones kept before them, so a kept rule is judged together with the others.
// Every run is stored for the dashboard, and every switch is written to the changelog.
// Paper only: this changes simulated settings; nothing here can place a real order.
import { ACCOUNTS, type AccountConfig } from "./config.ts";
import type { BotState, Metrics } from "./types.ts";
import { fetchRaw, type RawData } from "./feeds.ts";
import { replay, metrics } from "./backtest.ts";
import { LAB, labContext, replayLab } from "./lab.ts";
import { DAY } from "./time.ts";
import { round } from "./indicators.ts";

export const RULETEST_EVERY_MS = 24 * 3_600_000;
/** Bump when the rule list changes, so the new list runs at the next free check. */
export const RULETEST_VERSION = "2";
const WINDOW_DAYS = 30;
const MIN_TRADES = 5;
const MIN_GAIN = 0.5;
const MAX_GIVEBACK = 0.5;
const TIME_BUDGET_MS = 9 * 60_000;

export interface RuleDef {
  id: string;
  /** Short name for the dashboard. */
  label: string;
  /** What the rule does, in plain words. */
  what: string;
  /** The settings to test; null when the rule is already on in the live settings. */
  apply: (p: Record<string, number>) => Record<string, number> | null;
  /** Only tried when none of these rules was kept (a second setting of the same idea). */
  unless?: string[];
}

export const RULES: RuleDef[] = [
  { id: "noChase", label: "No chasing", what: "skip longs more than 1 ATR above the 20 EMA or with RSI over 70 (wait for a pullback)", apply: (p) => (p.noChaseAtr ? null : { noChaseAtr: 1, noChaseRsi: 70 }) },
  { id: "mtf", label: "1-hour trend + 15-minute trigger", what: "the 1-hour trend must agree and the last 15 minutes must move the trade's way", apply: (p) => (p.mtf ? null : { mtf: 1 }) },
  { id: "entryVol", label: "Entry volume 1.5x", what: "the entry candle needs at least 1.5x its average volume", apply: (p) => ((p.entryVolMin ?? 0) >= 1.5 ? null : { entryVolMin: 1.5 }) },
  { id: "limitEntry", label: "Limit entries (maker fee)", what: "rest a limit 0.1 ATR below the close for 15 minutes at the 0.15% maker fee, filled only if price trades through it", apply: (p) => (p.limitEntry ? null : { limitEntry: 1, limitAtr: 0.1, limitBars: 3 }) },
  { id: "limitDeep", label: "Limit entries on a deeper pullback", what: "rest a limit 0.25 ATR below the close for 30 minutes at the maker fee, filled only if price trades through it", apply: (p) => (p.limitEntry ? null : { limitEntry: 1, limitAtr: 0.25, limitBars: 6 }), unless: ["limitEntry"] },
  { id: "btcDump", label: "No buys while Bitcoin dumps", what: "no new longs while Bitcoin is down more than 1% over the last hour", apply: (p) => (p.btcDumpPct ? null : { btcDumpPct: 1 }) },
  { id: "stale30", label: "Early exit after 30 minutes", what: "close a trade that has not moved half its risk in its favor after 30 minutes", apply: (p) => (p.staleBars ? null : { staleBars: 6, staleR: 0.5 }) },
  { id: "stale60", label: "Early exit after 1 hour", what: "close a trade that has not moved half its risk in its favor after 1 hour", apply: (p) => (p.staleBars ? null : { staleBars: 12, staleR: 0.5 }), unless: ["stale30"] },
  { id: "volTrail", label: "Volatility trailing stop", what: "once at breakeven, the stop trails 2 ATRs (each coin's normal swing) behind the best price", apply: (p) => ((p.trailAtr ?? 0) > 0 ? null : { trailAtr: 2 }) },
];

/** Already built in before this test (reported, not re-tested): */
export const ALREADY_ON = [
  "Stops sized by each coin's normal swing: every stop is a set number of ATRs from VWAP or the breakout level.",
  "Break-even stop at +1R: the stop moves to the entry price once a trade is up one times its risk.",
  "Stops and targets checked against each 5-minute candle's high and low, so a hit between the 15-minute checks still counts.",
];

export interface RuleRow {
  rule: string;
  label: string;
  what: string;
  params: Record<string, number>;
  base: { recent: Metrics; unseen: Metrics };
  recent: Metrics | null;
  unseen: Metrics | null;
  verdict: "kept" | "rejected" | "already on" | "skipped";
  why: string;
}

export interface RuleTestAccount {
  accountId: string;
  start: { recent: Metrics; unseen: Metrics };
  end: { recent: Metrics; unseen: Metrics };
  rows: RuleRow[];
  kept: string[];
}

export interface RuleTestReport {
  ranAt: number;
  version: string;
  windows: { recent: { from: number; to: number }; unseen: { from: number; to: number } };
  accounts: RuleTestAccount[];
  /** Market mode for the lab: mean-reversion strategies only in choppy markets (crypto). */
  lab: RuleRow | null;
  alreadyOn: string[];
  note: string;
}

export function ruleTestDue(state: BotState, now: number): boolean {
  if (state.jobs.ruleTestVer !== RULETEST_VERSION) return true;
  const last = Number(state.jobs.ruleTest);
  return !Number.isFinite(last) || now - last >= RULETEST_EVERY_MS;
}

const money = (x: number) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(2)}`;

/** The verdict for one rule against the settings it was added to. */
export function judgeRule(base: { recent: Metrics; unseen: Metrics }, recent: Metrics, unseen: Metrics): { kept: boolean; why: string } {
  const du = round(unseen.netPnl - base.unseen.netPnl, 2);
  const dr = round(recent.netPnl - base.recent.netPnl, 2);
  const line = `unseen weeks ${money(unseen.netPnl)} (${money(du)} vs without), last 30 days ${money(recent.netPnl)} (${money(dr)}), ${unseen.trades} and ${recent.trades} trades`;
  if (unseen.trades < MIN_TRADES || recent.trades < MIN_TRADES) return { kept: false, why: `Too few trades left to judge (${unseen.trades} unseen, ${recent.trades} recent): ${line}.` };
  if (du < MIN_GAIN) return { kept: false, why: `Did not improve the unseen weeks: ${line}.` };
  if (dr < -MAX_GIVEBACK) return { kept: false, why: `Helped the unseen weeks but hurt the last 30 days: ${line}.` };
  return { kept: true, why: `Improved the unseen weeks: ${line}.` };
}

export async function runRuleTest(state: BotState, now: number, version: (id: string) => number): Promise<RuleTestReport> {
  state.jobs.ruleTest = String(now);
  state.jobs.ruleTestVer = RULETEST_VERSION;
  const started = Date.now();
  const recentWin = { from: now - WINDOW_DAYS * DAY, to: now };
  const unseenWin = { from: now - 2 * WINDOW_DAYS * DAY, to: now - WINDOW_DAYS * DAY };
  const report: RuleTestReport = { ranAt: now, version: RULETEST_VERSION, windows: { recent: recentWin, unseen: unseenWin }, accounts: [], lab: null, alreadyOn: ALREADY_ON, note: "" };
  const notes: string[] = [];
  const outOfTime = () => Date.now() - started > TIME_BUDGET_MS;
  const raws: Record<string, { recent: RawData; unseen: RawData }> = {};

  await Promise.all(
    ACCOUNTS.filter((c) => c.market === "crypto" && (c.strategy === "vwap_intraday" || c.strategy === "momentum_intraday")).map(async (cfg) => {
      const live = state.params[cfg.id];
      if (!live) return;
      let raw: { recent: RawData; unseen: RawData };
      try {
        const [r, u] = await Promise.all([fetchRaw(cfg, recentWin.from, recentWin.to), fetchRaw(cfg, unseenWin.from, unseenWin.to)]);
        raw = { recent: r, unseen: u };
        raws[cfg.id] = raw;
      } catch (e) {
        notes.push(`${cfg.id}: prices unavailable (${e instanceof Error ? e.message : String(e)})`);
        return;
      }
      const run = async (p: Record<string, number>) => ({
        recent: metrics(await replay(cfg, p, raw.recent, recentWin.from, recentWin.to, version(cfg.id), true)),
        unseen: metrics(await replay(cfg, p, raw.unseen, unseenWin.from, unseenWin.to, version(cfg.id), true)),
      });
      let params = { ...live };
      let base = await run(params);
      const start = base;
      const rows: RuleRow[] = [];
      const kept: string[] = [];
      for (const rule of RULES) {
        const add = rule.apply(params);
        const row: RuleRow = { rule: rule.id, label: rule.label, what: rule.what, params: add ?? {}, base, recent: null, unseen: null, verdict: "skipped", why: "" };
        rows.push(row);
        if (rule.unless?.some((u) => kept.includes(u))) { row.why = `Not tried: the first version of this rule was kept.`; continue; }
        if (!add) { row.verdict = "already on"; row.why = "Already on in the live settings."; continue; }
        if (outOfTime()) { row.why = "Not tried: out of time this run (tried next run)."; continue; }
        const next = { ...params, ...add };
        const res = await run(next);
        row.recent = res.recent;
        row.unseen = res.unseen;
        const v = judgeRule(base, res.recent, res.unseen);
        row.verdict = v.kept ? "kept" : "rejected";
        row.why = v.why;
        if (v.kept) {
          params = next;
          base = res;
          kept.push(rule.id);
        }
      }
      report.accounts.push({ accountId: cfg.id, start, end: base, rows, kept });
      if (kept.length) adopt(state, cfg, live, params, kept, start, base, now);
    }),
  );

  // Market mode for the lab: mean-reversion strategies trade only when the market is choppy.
  const raw = raws["crypto-fast"];
  if (raw && !outOfTime()) {
    const revert = LAB.filter((l) => l.market === "crypto" && l.sig.regime === "revert");
    const key = "revertGate_crypto";
    const on = (state.labRules?.[key] ?? 0) > 0;
    const sum = (rules: Record<string, number>) => {
      const one = (r: RawData, w: { from: number; to: number }) => {
        const ctx = labContext("crypto", r, false, rules);
        const ms = revert.map((l) => metrics(replayLab(l, ctx, w.from, w.to), w.from, w.to));
        const trades = ms.reduce((s, m) => s + m.trades, 0);
        const wins = ms.reduce((s, m) => s + m.wins, 0);
        return { trades, wins, netPnl: round(ms.reduce((s, m) => s + m.netPnl, 0), 2), winRate: trades ? round((wins / trades) * 100, 1) : 0, maxDrawdownPct: Math.max(0, ...ms.map((m) => m.maxDrawdownPct)), profitFactor: 0, score: 0 };
      };
      return { recent: one(raw.recent, recentWin), unseen: one(raw.unseen, unseenWin) };
    };
    const row: RuleRow = {
      rule: "marketMode",
      label: "Market mode for mean reversion",
      what: `${revert.map((l) => l.sig.name).join(" and ")} trade only when the market is choppy, instead of being blocked in choppy markets like the trend strategies`,
      params: { [key]: 1 },
      base: { recent: emptyM(), unseen: emptyM() },
      recent: null,
      unseen: null,
      verdict: "already on",
      why: "Already on.",
    };
    if (!on && revert.length) {
      try {
        const baseRules = { ...(state.labRules ?? {}) };
        row.base = sum(baseRules);
        const res = sum({ ...baseRules, [key]: 1 });
        row.recent = res.recent;
        row.unseen = res.unseen;
        const v = judgeRule(row.base, res.recent, res.unseen);
        row.verdict = v.kept ? "kept" : "rejected";
        row.why = v.why;
        if (v.kept) {
          state.labRules = { ...baseRules, [key]: 1 };
          for (const c of ACCOUNTS) if (c.market === "crypto" && state.backtest) delete state.backtest[c.id]; // re-rank the lab at the next check
        }
      } catch (e) {
        row.verdict = "skipped";
        row.why = `Lab replay failed (${e instanceof Error ? e.message : String(e)}).`;
      }
    }
    report.lab = row;
  }

  report.note =
    "Each rule was replayed on the live crypto settings with Alpaca's fees over the last 30 days and the 30 days before (unseen), with the -25% kill switch off so the whole window is measured. " +
    "A rule goes live only if it improves the unseen weeks by at least $0.50, gives back no more than $0.50 of the last 30 days, and leaves at least 5 trades in each window." +
    (notes.length ? ` Notes: ${notes.join("; ")}.` : "");
  state.ruleTest = report;
  return report;
}

const emptyM = (): Metrics => ({ trades: 0, wins: 0, netPnl: 0, winRate: 0, maxDrawdownPct: 0, profitFactor: 0, score: 0 });

function adopt(state: BotState, cfg: AccountConfig, before: Record<string, number>, after: Record<string, number>, kept: string[], start: { recent: Metrics; unseen: Metrics }, end: { recent: Metrics; unseen: Metrics }, now: number): void {
  const changed: Record<string, { from: number; to: number }> = {};
  for (const k of Object.keys(after)) {
    const from = before[k] ?? 0;
    if (from !== after[k]) changed[k] = { from: round(from, 4), to: round(after[k]!, 4) };
  }
  if (!Object.keys(changed).length) return;
  const live = state.live[cfg.id];
  const ver = (live?.paramsVersion ?? 1) + 1;
  state.params[cfg.id] = { ...state.params[cfg.id], ...after };
  if (live) live.paramsVersion = ver;
  const names = kept.map((id) => RULES.find((r) => r.id === id)?.label ?? id);
  state.paramHistory.push({
    version: ver,
    time: now,
    accountId: cfg.id,
    changed,
    reason: `Entry/exit rule test: switched on ${names.join(", ")}. Unseen weeks ${money(start.unseen.netPnl)} → ${money(end.unseen.netPnl)}, last 30 days ${money(start.recent.netPnl)} → ${money(end.recent.netPnl)}, after fees.`,
    tuneBefore: start.recent,
    tuneAfter: end.recent,
    validateBefore: start.unseen,
    validateAfter: end.unseen,
    adopted: true,
  });
  if (state.paramHistory.length > 1000) state.paramHistory.splice(0, state.paramHistory.length - 1000);
  if (state.backtest) delete state.backtest[cfg.id];
}
