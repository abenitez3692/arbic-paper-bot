// Recent price bars saved at every check, so the dashboard's account view can draw a price chart
// with the bot's entries and exits without asking any data source itself.
import type { StepContext } from "./strategies.ts";
import type { Storage } from "./storage.ts";

export interface ChartSeries {
  symbol: string;
  barMs: number;
  /** Bar open times (ms), then open, high, low, close and the VWAP the rules used. */
  t: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  vwap: (number | null)[];
  savedAt: number;
}
export type Charts = Record<string, ChartSeries>;

const KEEP_BARS = 300;
const round = (n: number): number => (Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : n);

/** One series per symbol from the contexts of this check; the finest bars win (5-minute over 6-hour over daily). */
export function collectCharts(ctxs: Iterable<StepContext>, now: number): Charts {
  const out: Charts = {};
  for (const ctx of ctxs) {
    for (const [sym, s] of Object.entries(ctx.series)) {
      if (!s.candles.length) continue;
      const have = out[sym];
      if (have && have.barMs <= s.barMs) continue;
      const from = Math.max(0, s.candles.length - KEEP_BARS);
      const cs = s.candles.slice(from);
      out[sym] = {
        symbol: sym,
        barMs: s.barMs,
        t: cs.map((x) => x.t),
        o: cs.map((x) => round(x.o)),
        h: cs.map((x) => round(x.h)),
        l: cs.map((x) => round(x.l)),
        c: cs.map((x) => round(x.c)),
        vwap: s.vwap.slice(from).map((v) => (Number.isFinite(v) ? round(v) : null)),
        savedAt: now,
      };
    }
  }
  return out;
}

/** Merges this check's bars over the saved ones, so symbols whose market is closed keep their last chart. */
export async function saveCharts(storage: Storage, fresh: Charts): Promise<void> {
  if (!Object.keys(fresh).length) return;
  const old = (await storage.getJSON<Charts>("charts")) ?? {};
  await storage.setJSON("charts", { ...old, ...fresh });
}

export async function loadChart(storage: Storage, symbol: string): Promise<ChartSeries | null> {
  const all = await storage.getJSON<Charts>("charts");
  return all?.[symbol] ?? null;
}
