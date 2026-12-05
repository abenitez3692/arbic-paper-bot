// The live activity feed and the agent board the dashboard streams.
// Built by comparing every account before and after a check, so it records exactly what the rules did
// (opens, closes, partial take-profits, setups one rule away) without touching the rules themselves.
// PAPER ONLY: this only describes simulated trades.
import type { AccountConfig } from "./config.ts";
import type { AccountState, BotState, Readings } from "./types.ts";
import type { StepContext } from "./strategies.ts";
import { barAt } from "./strategies.ts";
import { scanOrder, trendVerdict, reviewerVerdict } from "./agents.ts";
import { equity } from "./engine.ts";
import { round } from "./indicators.ts";

export type ActivityKind = "check" | "open" | "close" | "partial" | "near" | "news" | "tune";

export interface ActivityEvent {
  id: number;
  /** When the check recorded it. */
  at: number;
  /** The bar it happened on, when it came from a bar. */
  bar?: number;
  kind: ActivityKind;
  account?: string;
  symbol?: string;
  side?: string;
  title: string;
  detail?: string;
  pnl?: number;
  /** The agent team's one-line verdicts on this decision. */
  agents?: Record<string, string>;
  /** Check events: one line per account. */
  lines?: { account: string; text: string; opened: number; bars: number }[];
}

export interface AgentBoard {
  at: number;
  scanner: { symbol: string; why: string }[];
  trend: string;
  news: string;
  risk: string;
  reviewer: string;
}

export const MAX_ACTIVITY = 300;

export interface Before {
  positions: Record<string, Set<string>>;
  trades: Record<string, number>;
  missed: Record<string, number>;
  intelAt: number;
}

export function snapshotBefore(state: BotState): Before {
  const b: Before = { positions: {}, trades: {}, missed: {}, intelAt: state.intel?.at ?? 0 };
  for (const [id, a] of Object.entries(state.live)) {
    b.positions[id] = new Set(a.positions.map((p) => p.id));
    b.trades[id] = a.trades.length;
    b.missed[id] = a.missed.length;
  }
  return b;
}

const fmt = (n: number) => (!Number.isFinite(n) ? "?" : Math.abs(n) >= 100 ? n.toFixed(2) : Math.abs(n) >= 1 ? n.toFixed(3) : n.toPrecision(4));
const money = (n: number) => `${n < 0 ? "-" : "+"}$${Math.abs(n).toFixed(2)}`;

export function agentsOf(r: Readings | undefined): Record<string, string> | undefined {
  if (!r) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(r)) if (k.startsWith("agent: ")) out[k.slice(7)] = String(v);
  return Object.keys(out).length ? out : undefined;
}

export function push(state: BotState, e: Omit<ActivityEvent, "id">): void {
  const list = (state.activity ??= []);
  const id = (list[list.length - 1]?.id ?? 0) + 1;
  list.push({ id, ...e });
  if (list.length > MAX_ACTIVITY) list.splice(0, list.length - MAX_ACTIVITY);
}

const nameOf = (cfgs: AccountConfig[], id: string) => cfgs.find((c) => c.id === id)?.name.replace(/\s*\(.*\)$/, "") ?? id;

/** Records what this check did, oldest first, then a one-line summary of the check itself. */
export function logCheck(state: BotState, before: Before, cfgs: AccountConfig[], now: number): void {
  const events: Omit<ActivityEvent, "id">[] = [];
  for (const cfg of cfgs) {
    const a = state.live[cfg.id];
    if (!a) continue;
    const nm = nameOf(cfgs, cfg.id);
    const had = before.positions[cfg.id] ?? new Set<string>();
    for (const t of a.trades.slice(before.trades[cfg.id] ?? a.trades.length)) {
      const partial = /^Partial take-profit/.test(t.exitReason);
      events.push({
        at: now,
        bar: t.exitTime,
        kind: partial ? "partial" : "close",
        account: nm,
        symbol: t.symbol,
        side: t.side,
        title: `${partial ? "Took partial profit on" : "Closed"} ${t.side === "long" ? "long" : "short"} ${t.symbol} at ${fmt(t.exitPrice)} · ${money(t.netPnl)}`,
        detail: t.exitReason,
        pnl: round(t.netPnl, 2),
      });
    }
    for (const p of a.positions) {
      if (had.has(p.id)) continue;
      events.push({
        at: now,
        bar: p.entryTime,
        kind: "open",
        account: nm,
        symbol: p.symbol,
        side: p.side,
        title: `Opened ${p.side === "long" ? "long" : "short"} ${p.symbol} at ${fmt(p.entryPrice)} · stop ${fmt(p.stop)}${p.target != null ? ` · target ${fmt(p.target)}` : ""}`,
        detail: p.entryReason,
        ...(agentsOf(p.entryReadings) ? { agents: agentsOf(p.entryReadings)! } : {}),
      });
    }
    for (const m of a.missed.slice(before.missed[cfg.id] ?? a.missed.length)) {
      events.push({
        at: now,
        bar: m.time,
        kind: "near",
        account: nm,
        symbol: m.symbol,
        side: m.side,
        title: `${m.symbol} ${m.side} setup was one rule away: ${m.blockedBy}`,
        detail: String(m.readings.setup ?? ""),
        ...(agentsOf(m.readings) ? { agents: agentsOf(m.readings)! } : {}),
      });
    }
  }
  events.sort((x, y) => (x.bar ?? x.at) - (y.bar ?? y.at));
  for (const e of events) push(state, e);

  if (state.intel && state.intel.at !== before.intelAt) {
    const fg = state.intel.fearGreed;
    const severe = state.intel.headlines.filter((h) => h.severe).length;
    push(state, { at: now, kind: "news", title: `News agent read ${state.intel.headlines.length} headlines${fg ? ` · Fear & Greed ${fg.value} (${fg.label})` : ""}`, detail: severe ? `${severe} severe headline(s): new longs on those coins are blocked for 6 hours.` : state.intel.headlines[0] ? `Latest: "${state.intel.headlines[0].title}"` : undefined });
  }
  const seen = (state.activitySeen ??= { sweepAt: state.sweep?.ranAt ?? 0 });
  if (state.sweep && state.sweep.ranAt !== seen.sweepAt) {
    seen.sweepAt = state.sweep.ranAt;
    const promoted = state.sweep.accounts.filter((x) => x.promoted).length;
    push(state, { at: now, kind: "tune", title: promoted ? `Tuning sweep put new settings live on ${promoted} account(s)` : "Tuning sweep re-tested every version and kept the current settings", detail: state.sweep.accounts.map((x) => x.why).join(" ") });
  }

  const lines = cfgs
    .map((c) => ({ c, lc: state.live[c.id]?.lastCheck }))
    .filter((x) => x.lc && x.lc.at === now && x.lc.mode !== "closed")
    .map(({ c, lc }) => {
      const top = Object.entries(lc!.blocks).slice(0, 2).map(([k, n]) => `${k} ${n}`).join(", ");
      return { account: nameOf(cfgs, c.id), opened: lc!.opened, bars: lc!.bars, text: `${lc!.bars} coin-bars, ${lc!.setups} setups${lc!.oneAway ? `, ${lc!.oneAway} one rule away` : ""}${lc!.opened ? `, ${lc!.opened} opened` : top ? ` · mostly ${top}` : ""}` };
    });
  if (lines.length) {
    const bars = lines.reduce((s, l) => s + l.bars, 0);
    const opened = lines.reduce((s, l) => s + l.opened, 0);
    push(state, { at: now, kind: "check", title: `Check ${state.health.ticks + 1}: scanned ${bars} coin-bars across ${lines.length} accounts${opened ? ` · ${opened} trade(s) opened` : " · no trade"}`, lines });
  }
}

/** The agent team's current reading, from Crypto Fast's bars at the latest closed bar. */
export function buildAgentBoard(state: BotState, cfg: AccountConfig, ctx: StepContext, now: number): AgentBoard | null {
  const btc = ctx.series["BTC-USD"];
  if (!btc || !btc.closeTimes.length) return null;
  const t = btc.closeTimes[btc.closeTimes.length - 1]!;
  const scan = scanOrder(cfg.universe, ctx.series, (s) => barAt(s, t));
  const i = barAt(btc, t);
  const fg = state.intel?.fearGreed;
  const severe = state.intel?.headlines.filter((h) => h.severe) ?? [];
  let atRisk = 0, eq = 0;
  for (const a of Object.values(state.live) as AccountState[]) {
    eq += equity(a);
    for (const p of a.positions) atRisk += Math.max(0, (p.side === "long" ? p.entryPrice - p.stop : p.stop - p.entryPrice) * p.qty * (p.market === "option" ? 100 : 1));
  }
  const open = Object.values(state.live).reduce((s, a) => s + a.positions.length, 0);
  return {
    at: now,
    scanner: scan.order.slice(0, 5).map((s) => ({ symbol: s, why: scan.rank.get(s) ?? "" })),
    trend: i >= 0 ? trendVerdict(btc, i, btc, i).replace(/; this coin.*$/, ".") : "No Bitcoin bar yet.",
    news: `${state.intel ? `${state.intel.headlines.length} headlines read` : "No headlines read yet"}${fg ? `, Fear & Greed ${fg.value} (${fg.label})` : ""}. ${severe.length ? `Blocking new longs on ${[...new Set(severe.flatMap((h) => h.coins))].join(", ") || "the named coins"} after a severe headline.` : "Nothing severe, no coin blocked."}`,
    risk: `${open} open trade${open === 1 ? "" : "s"} across all accounts, $${atRisk.toFixed(2)} at risk to their stops (${eq > 0 ? ((atRisk / eq) * 100).toFixed(1) : "0"}% of the total).`,
    reviewer: reviewerVerdict(state, cfg.id, state.live[cfg.id]?.paramsVersion ?? 1),
  };
}
