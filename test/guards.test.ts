import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS } from "../src/config.ts";
import { newAccount, openPosition } from "../src/engine.ts";
import { efficiencyRatio, newsEvent, volScale, drawdownScale } from "../src/guards.ts";
import { exitIfHit } from "../src/strategies.ts";
import { windowReturn } from "../src/benchmark.ts";
import { buildSeries } from "../src/series.ts";
import type { Candle } from "../src/types.ts";

const cfg = (id: string) => ACCOUNTS.find((a) => a.id === id)!;
const MIN5 = 300_000;

function candles(closes: number[], range = 0.002): Candle[] {
  return closes.map((c, i) => ({ t: Date.UTC(2026, 11, 7, 15) + i * MIN5, o: c, h: c * (1 + range), l: c * (1 - range), c, v: 100 }));
}

test("news filter: CPI and Fed decision windows in New York time", () => {
  // Dec 10, 2026 CPI at 8:30 AM ET = 13:30 UTC.
  assert.equal(newsEvent(Date.UTC(2026, 11, 10, 13, 30)), "CPI inflation report");
  assert.equal(newsEvent(Date.UTC(2026, 11, 10, 16, 0)), null, "11 AM is after the CPI window");
  assert.equal(newsEvent(Date.UTC(2026, 11, 10, 16, 0), true), "CPI inflation report", "whole-day check for the daily account");
  // Dec 9, 2026 Fed decision at 2:00 PM ET = 19:00 UTC.
  assert.equal(newsEvent(Date.UTC(2026, 11, 9, 19, 0)), "Fed rate decision");
  assert.equal(newsEvent(Date.UTC(2026, 11, 9, 15, 0)), null, "10 AM on Fed day is before the window");
  assert.equal(newsEvent(Date.UTC(2026, 11, 8, 19, 0)), null, "the first meeting day has no decision");
});

test("chop filter: a straight climb scores near 1, back-and-forth scores near 0", () => {
  const up = buildSeries("X", candles(Array.from({ length: 40 }, (_, i) => 100 + i)), { barMs: MIN5 });
  assert.ok(efficiencyRatio(up, 39) > 0.95);
  const chop = buildSeries("Y", candles(Array.from({ length: 40 }, (_, i) => 100 + (i % 2 ? 1 : -1))), { barMs: MIN5 });
  assert.ok(efficiencyRatio(chop, 39) < 0.1);
});

test("volatility sizing: wild markets get smaller trades, never below half", () => {
  const calm = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 3) * 0.2);
  const s1 = buildSeries("C", candles(calm, 0.001), { barMs: MIN5 });
  assert.equal(volScale(s1, 119), 1);
  const wild = candles(calm, 0.001);
  for (let i = 100; i < 120; i++) wild[i] = { ...wild[i]!, h: wild[i]!.c * 1.02, l: wild[i]!.c * 0.98 };
  const s2 = buildSeries("W", wild, { barMs: MIN5 });
  const v = volScale(s2, 119);
  assert.ok(v >= 0.5 && v < 0.8, String(v));
});

test("drawdown brake: half size after a 10% drop from the high, quarter after 20%", () => {
  const a = newAccount(cfg("crypto-fast"), "live", 0);
  assert.equal(drawdownScale(a).scale, 1);
  a.equityCurve.push({ t: 1, equity: 120 });
  a.cash = 105;
  assert.equal(drawdownScale(a).scale, 0.5);
  a.cash = 90;
  assert.equal(drawdownScale(a).scale, 0.25);
});

test("realistic fills: a target only fills when price trades through it by the spread", () => {
  const c = cfg("crypto-fast");
  const a = newAccount(c, "live", 0);
  const pos = openPosition(a, { cfg: c, symbol: "BTC-USD", side: "long", qty: 0.5, price: 100, style: "limit", time: 1, stop: 95, target: 110, reason: "t", readings: {} })!;
  assert.ok(pos.entryPrice > 100, "the entry paid half the spread");
  const touch: Candle[] = [{ t: 0, o: 105, h: 110, l: 104, c: 109, v: 1 }];
  const s = buildSeries("BTC-USD", touch, { barMs: MIN5 });
  assert.equal(exitIfHit(c, a, pos, s, 0, MIN5, 1), false, "a touch is not a fill");
  const through: Candle[] = [{ t: 0, o: 105, h: 110.2, l: 104, c: 110, v: 1 }];
  const s2 = buildSeries("BTC-USD", through, { barMs: MIN5 });
  assert.equal(exitIfHit(c, a, pos, s2, 0, MIN5, 1), true);
});

test("buy-and-hold return over a window", () => {
  const c: Candle[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100, v: 1 },
    { t: 10, o: 101, h: 111, l: 101, c: 110, v: 1 },
    { t: 20, o: 110, h: 121, l: 110, c: 120, v: 1 },
  ];
  assert.equal(windowReturn(c, 0, 10), 10);
  assert.equal(windowReturn(c, 0, 20), 20);
  assert.equal(windowReturn(c, 30, 40), null);
});
