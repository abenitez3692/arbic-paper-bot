// The paper ledger: one JSON document holding every account, setting and log.
// It is kept in a Storage backend (disk on a computer, Netlify Blobs on Netlify).
import type { BotState } from "./types.ts";
import type { Storage } from "./storage.ts";
import { DEFAULT_PARAMS, ACCOUNTS } from "./config.ts";
import { newAccount } from "./engine.ts";
import { enforceRisk } from "./risk.ts";
import { LAB } from "./lab.ts";
import { SHADOWS, shadowCfg } from "./selective.ts";

export const STATE_KEY = "state";

/** Crypto Trend (6-hour) and Stocks Swing (daily) held for days; replaced by Crypto Momentum and Stocks Momentum. */
export const RETIRED_IDS = ["crypto-trend", "stocks-swing"];

export function emptyState(now: number): BotState {
  const params: Record<string, Record<string, number>> = {};
  for (const a of ACCOUNTS) params[a.id] = { ...DEFAULT_PARAMS[a.strategy] };
  return {
    schema: 1,
    live: {},
    backtest: null,
    backtestMeta: null,
    params,
    paramHistory: [],
    jobs: {},
    lab: {},
    labBacktest: null,
    labRanking: null,
    requestLog: [],
    health: { startedAt: now, lastRestartAt: now, restarts: 0, lastTickAt: 0, ticks: 0, failedTicks: 0, lastErrors: [], feeds: {} },
  };
}

/** Fills in anything added to the code since the ledger was saved, and creates missing accounts (starting now). */
export function normalize(parsed: BotState, now: number): BotState {
  if (parsed.schema !== 1) throw new Error(`ledger has schema ${String(parsed.schema)}, expected 1`);
  parsed.jobs ??= {};
  parsed.lab ??= {};
  parsed.labBacktest ??= null;
  parsed.labRanking ??= null;
  parsed.requestLog ??= [];
  parsed.health.restarts ??= 0;
  parsed.health.lastRestartAt ??= now;
  // Accounts replaced on Dec 5, 2026 (quick trades only): their records move aside, untouched.
  parsed.retired ??= {};
  for (const id of RETIRED_IDS) {
    if (parsed.live[id]) {
      parsed.retired[id] = parsed.live[id]!;
      delete parsed.live[id];
    }
    delete parsed.backtest?.[id];
  }
  for (const a of ACCOUNTS) parsed.params[a.id] = { ...DEFAULT_PARAMS[a.strategy], ...(parsed.params[a.id] ?? {}) };
  // The risk file wins over anything a learning loop wrote: this runs on every load, so before every check.
  for (const a of ACCOUNTS) enforceRisk(a.strategy, parsed.params[a.id]!);
  for (const cfg of ACCOUNTS) {
    if (!parsed.live[cfg.id]) {
      const a = newAccount(cfg, "live", now);
      a.lastProcessed["_"] = now; // the live run starts now; history belongs to the backtest
      parsed.live[cfg.id] = a;
    }
  }
  parsed.shadow ??= {};
  for (const def of SHADOWS) {
    if (!parsed.shadow[def.id]) {
      const a = newAccount(shadowCfg(def), "live", now);
      a.lastProcessed["_"] = now;
      parsed.shadow[def.id] = a;
    }
  }
  for (const lab of LAB) {
    if (!parsed.lab[lab.cfg.id]) {
      const a = newAccount(lab.cfg, "live", now);
      a.lastProcessed["_"] = now;
      parsed.lab[lab.cfg.id] = a;
    }
  }
  return parsed;
}

export async function loadState(storage: Storage, now: number): Promise<BotState> {
  const saved = await storage.getJSON<BotState>(STATE_KEY);
  return normalize(saved ?? emptyState(now), now);
}

export async function saveState(storage: Storage, state: BotState): Promise<void> {
  await storage.setJSON(STATE_KEY, state);
}

/** One dated copy per day, so a bad change can be rolled back by hand. Keeps the last 14. */
export async function dailyBackup(storage: Storage, state: BotState, day: string): Promise<void> {
  if (await storage.createJSON(`backups/state-${day}`, state)) {
    const all = await storage.list("backups/");
    for (const k of all.slice(0, Math.max(0, all.length - 14))) await storage.delete(k);
  }
}
