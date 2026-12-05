import { test } from "node:test";
import assert from "node:assert/strict";
import { pickBest, sweepDue, SWEEP_EVERY_MS, type SweepRow } from "../src/sweep.ts";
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
  assert.equal(sweepDue(st, 1_000 + SWEEP_EVERY_MS - 1), false);
  assert.equal(sweepDue(st, 1_000 + SWEEP_EVERY_MS), true);
});
