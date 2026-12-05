// Daily stock movers: the stock accounts scan today's biggest gainers, losers and most-traded names,
// not just their fixed lists. Refreshed every 20 minutes while the stock market is open (23/5).
//
// Sources, free:
//   1. Alpaca's market-data screener (movers + most actives), when the Alpaca practice-account keys are set.
//      Read-only market data; it places nothing.
//   2. Yahoo Finance's public screeners (day gainers, day losers, most actives), with no key.
import type { BotState } from "./types.ts";
import { MIN } from "./time.ts";
import { alpacaKeys } from "./alpaca.ts";

export interface Mover {
  symbol: string;
  price: number | null;
  changePct: number | null;
  volume: number | null;
  list: "gainer" | "loser" | "active";
}

export interface MoversState {
  at: number;
  source: string;
  movers: Mover[];
  notes: string[];
}

export const MOVERS_EVERY_MS = 20 * MIN;
/** Extra names each stock account scans on top of its fixed list (each one is one more chart download per check). */
export const MAX_MOVERS = 15;
const MIN_PRICE = 2; // skip penny stocks: wide spreads and halts
const MIN_VOLUME = 500_000;

const UA = "Mozilla/5.0 (compatible; paper-trader/1.0)";

async function getJson(url: string, headers: Record<string, string> = {}, timeoutMs = 10_000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Plain US tickers only: no indexes (^), share classes with dots, warrants or units. */
export function cleanSymbol(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const u = s.trim().toUpperCase();
  return /^[A-Z]{1,5}$/.test(u) ? u : null;
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

async function fromAlpaca(keyId: string, secret: string): Promise<Mover[]> {
  const h = { "APCA-API-KEY-ID": keyId, "APCA-API-SECRET-KEY": secret };
  const [mv, act] = await Promise.all([
    getJson("https://data.alpaca.markets/v1beta1/screener/stocks/movers?top=20", h) as Promise<{ gainers?: unknown[]; losers?: unknown[] }>,
    getJson("https://data.alpaca.markets/v1beta1/screener/stocks/most-actives?by=volume&top=20", h) as Promise<{ most_actives?: unknown[] }>,
  ]);
  const out: Mover[] = [];
  const add = (rows: unknown[] | undefined, list: Mover["list"]) => {
    for (const r of rows ?? []) {
      const o = r as Record<string, unknown>;
      const symbol = cleanSymbol(o.symbol);
      if (symbol) out.push({ symbol, price: num(o.price), changePct: num(o.percent_change), volume: num(o.volume), list });
    }
  };
  add(mv.gainers, "gainer");
  add(mv.losers, "loser");
  add(act.most_actives, "active");
  return out;
}

async function fromYahoo(): Promise<Mover[]> {
  const out: Mover[] = [];
  const lists: [string, Mover["list"]][] = [
    ["day_gainers", "gainer"],
    ["day_losers", "loser"],
    ["most_actives", "active"],
  ];
  const errs: string[] = [];
  await Promise.all(
    lists.map(async ([id, list]) => {
      let got: unknown = null;
      for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
        try {
          got = await getJson(`https://${host}/v1/finance/screener/predefined/saved?scrIds=${id}&count=25`);
          break;
        } catch (e) {
          errs.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const quotes = ((got as { finance?: { result?: { quotes?: unknown[] }[] } } | null)?.finance?.result?.[0]?.quotes ?? []) as Record<string, unknown>[];
      for (const q of quotes) {
        const symbol = cleanSymbol(q.symbol);
        if (symbol) out.push({ symbol, price: num(q.regularMarketPrice), changePct: num(q.regularMarketChangePercent), volume: num(q.regularMarketVolume), list });
      }
    }),
  );
  if (!out.length && errs.length) throw new Error(errs.slice(0, 2).join("; "));
  return out;
}

/** Filter, de-duplicate and rank: biggest absolute move first, most actives fill the rest. */
export function pickMovers(rows: Mover[], max = MAX_MOVERS): Mover[] {
  const seen = new Set<string>();
  const ok = rows.filter((m) => (m.price == null || m.price >= MIN_PRICE) && (m.volume == null || m.volume >= MIN_VOLUME));
  const moved = ok.filter((m) => m.list !== "active").sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0));
  const active = ok.filter((m) => m.list === "active");
  const out: Mover[] = [];
  for (const m of [...moved, ...active]) {
    if (seen.has(m.symbol)) continue;
    seen.add(m.symbol);
    out.push(m);
    if (out.length >= max) break;
  }
  return out;
}

export function moversDue(state: BotState, now: number): boolean {
  const m = state.movers;
  return !m || now - m.at >= MOVERS_EVERY_MS;
}

export async function refreshMovers(state: BotState, now: number): Promise<void> {
  if (!moversDue(state, now)) return;
  const notes: string[] = [];
  const keys = alpacaKeys();
  let rows: Mover[] = [];
  let source = "";
  if (keys.ok) {
    try {
      rows = await fromAlpaca(keys.keyId, keys.secret);
      source = "Alpaca screener";
    } catch (e) {
      notes.push(`Alpaca screener failed (${e instanceof Error ? e.message : String(e)}), used Yahoo`);
    }
  }
  if (!rows.length) {
    try {
      rows = await fromYahoo();
      source = "Yahoo screeners";
    } catch (e) {
      notes.push(`Yahoo screeners failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const movers = pickMovers(rows);
  // Keep the last good list if this refresh found nothing.
  if (!movers.length && state.movers?.movers.length) {
    state.movers = { ...state.movers, at: now, notes: [...notes, "kept the previous list"] };
    return;
  }
  state.movers = { at: now, source: source || "none", movers, notes };
}

/** The symbols a stock account scans now: its fixed list, today's movers, and anything it still holds. */
export function scanUniverse(fixed: string[], state: BotState, held: string[]): string[] {
  const out = [...fixed];
  for (const s of [...(state.movers?.movers ?? []).map((m) => m.symbol), ...held]) if (!out.includes(s)) out.push(s);
  return out;
}
