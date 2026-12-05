import { test } from "node:test";
import assert from "node:assert/strict";
import { pickBest, sweepDue, SWEEP_EVERY_MS, SWEEP_GRID, type SweepRow } from "../src/sweep.ts";
import type { Metrics } from "../src/types.ts";

const m = (trades: number, netPnl: number, dd = 1): Metrics => ({ trades, wins: 0, netPnl, winRate: 50, maxDrawdownPct: dd, profitFactor: 1, score: 0 });
const row = (label: string, recent: Metrics, fresh: Metrics, current = false): SweepRow => ({ label, params: {}, recent, fresh, current });

test("sweep promotes the version with the most after fees on both windows", () => {
  const rows = [row("cur", m(10, 5), m(8, 2), true), row("loose", m(40, 30), m(35, 12)), row("looser", m(80, 60), m(70, -5))];
  const r = pickBest(rows);
  assert.equal(r.row.label, "loose"); // "looser" makes more on 30 days but loses on the unseen weeks
});

test("sweep keeps current settings when nothing makes money on both windows", () => {
  const rows = [row("cur", m(2, -1), m(1, -1), true), row("loose", m(40, 30), m(35, -12))];
  assert.equal(pickBest(rows).row.label, "cur");
});

test("sweep needs at least 5 trades to promote", () => {
  const rows = [row("cur", m(10, 1), m(10, 1), true), row("lucky", m(2, 50), m(1, 20))];
  assert.equal(pickBest(rows).row.label, "cur");
});

test("sweep runs every 6 hours", () => {
  const st = { jobs: {} } as never as Parameters<typeof sweepDue>[0];
  assert.equal(sweepDue(st, 1_000), true);
  st.jobs.sweep = String(1_000);
  st.jobs.sweepGrid = SWEEP_GRID;
  assert.equal(sweepDue(st, 1_000 + SWEEP_EVERY_MS - 1), false);
  assert.equal(sweepDue(st, 1_000 + SWEEP_EVERY_MS), true);
});

import { ACCOUNTS } from "../src/config.ts";
import { newAccount, openPosition, markPrice } from "../src/engine.ts";
import { scaleOutAndTrail } from "../src/strategies.ts";
import { buildSeries } from "../src/series.ts";

test("scale-out: half sold at +1R, stop to breakeven, rest trails behind the best price", () => {
  const c = ACCOUNTS.find((x) => x.id === "crypto-fast")!;
  const a = newAccount(c, "backtest", 0);
  const pos = openPosition(a, { cfg: c, symbol: "BTC-USD", side: "long", qty: 0.5, price: 100, style: "limit", time: 1, stop: 95, target: 115, reason: "t", readings: {} })!;
  const bars = Array.from({ length: 20 }, (_, k) => ({ t: k * 300_000, o: 100, h: 100.5, l: 99.5, c: 100, v: 1 }));
  bars.push({ t: 20 * 300_000, o: 104, h: 108, l: 103.5, c: 107, v: 1 });
  const s = buildSeries("BTC-USD", bars, { barMs: 300_000 });
  const i = bars.length - 1;
  markPrice(a, "BTC-USD", 107, 108, 103.5);
  const gone = scaleOutAndTrail(c, a, pos, s, i, bars[i]!.t, 1, { partialPct: 0.5, partialR: 1, trailAtr: 1.5 });
  assert.equal(gone, false);
  assert.ok(Math.abs(pos.qty - 0.25) < 1e-9, "half is left");
  assert.equal(a.trades.length, 1, "the sold half is its own trade");
  assert.ok(a.trades[0]!.netPnl > 0);
  assert.ok(pos.stop >= pos.entryPrice, "the rest can't lose before fees");
});
