import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, DEFAULT_PARAMS } from "../src/config.ts";
import { newAccount, openPosition } from "../src/engine.ts";
import { openingRange, stepAt, topMovers } from "../src/strategies.ts";
import { buildSeries } from "../src/series.ts";
import { cryptoSessionKey, stockSessionKey } from "../src/time.ts";
import { normalize, emptyState } from "../src/store.ts";
import type { Candle } from "../src/types.ts";

const MIN5 = 300_000;
const cfg = (id: string) => ACCOUNTS.find((a) => a.id === id)!;
const P = { ...DEFAULT_PARAMS.momentum_intraday };

/** Stock bars from 9:30 AM New York on Tue Dec 8, 2026 (14:30 UTC). */
function stockBars(closes: number[], vols?: number[], startUtc = Date.UTC(2026, 11, 8, 14, 30)): Candle[] {
  return closes.map((c, i) => ({ t: startUtc + i * MIN5, o: c, h: c * 1.002, l: c * 0.998, c, v: vols?.[i] ?? 1000 }));
}

test("there are four quick accounts and one Control, and the Control is the options account", () => {
  assert.equal(ACCOUNTS.filter((a) => a.role === "quick").length, 4);
  const control = ACCOUNTS.filter((a) => a.role === "control");
  assert.deepEqual(control.map((a) => a.id), ["options"]);
  assert.ok(!ACCOUNTS.some((a) => a.strategy === "vwap_trend_daily" || a.strategy === "vwap_trend_6h"), "nothing holds for days except the Control");
});

test("opening range is the high and low of 9:30 to 10:00 AM, ready only after 10:00", () => {
  const closes = [100, 101, 102, 101.5, 100.5, 101, 101.2, 103, 104];
  const s = buildSeries("TSLA", stockBars(closes), { barMs: MIN5, sessionKey: stockSessionKey });
  assert.equal(openingRange(s, 4, 30), null, "9:55 is still inside the range");
  const r = openingRange(s, 6, 30);
  assert.ok(r);
  assert.ok(Math.abs(r.high - 102 * 1.002) < 1e-9, "range high from the first 6 bars");
  assert.ok(Math.abs(r.low - 100 * 0.998) < 1e-9, "range low from the first 6 bars");
});

test("top movers are ranked by the size of the move since yesterday's close", () => {
  const prev = (c: number) => ({ t: Date.UTC(2026, 11, 7, 20, 55), o: c, h: c, l: c, c, v: 1000 }); // Monday 3:55 PM bar
  const mk = (sym: string, prevClose: number, now: number) =>
    buildSeries(sym, [prev(prevClose), ...stockBars([now])], { barMs: MIN5, sessionKey: stockSessionKey });
  const ctx = { series: { TSLA: mk("TSLA", 100, 105), NVDA: mk("NVDA", 100, 99), AMD: mk("AMD", 100, 92) }, live: false };
  const t = Date.UTC(2026, 11, 8, 14, 35);
  const m = topMovers(cfg("stocks-momentum"), ctx, t, 2);
  assert.deepEqual(m.map((x) => x.symbol), ["AMD", "TSLA"]);
  assert.equal(m[0]!.movePct, -8);
});

test("crypto momentum buys a breakout to a new 1-hour high on a volume spike", async () => {
  const c = cfg("crypto-momentum");
  const start = Date.UTC(2026, 11, 8, 0, 0);
  const closes: number[] = [];
  for (let i = 0; i < 80; i++) closes.push(100 + i * 0.03 + (i % 2 ? -0.06 : 0.06));
  const candles: Candle[] = closes.map((x, i) => ({ t: start + i * MIN5, o: x, h: x * 1.003, l: x * 0.997, c: x, v: 1000 }));
  const last = closes[closes.length - 1]!;
  candles.push({ t: start + 80 * MIN5, o: last, h: last * 1.006, l: last * 0.999, c: last * 1.005, v: 4000 });
  const s = buildSeries("SOL-USD", candles, { barMs: MIN5, sessionKey: cryptoSessionKey, channel: 12 });
  const a = newAccount(c, "live", start);
  const t = s.closeTimes[80]!;
  await stepAt(c, a, P, { series: { "SOL-USD": s }, live: false }, t, 1);
  assert.equal(a.positions.length, 1, `expected a trade; missed: ${JSON.stringify(a.missed.map((m) => m.blockedBy))}`);
  const pos = a.positions[0]!;
  assert.equal(pos.side, "long");
  assert.ok(pos.target != null && pos.target > pos.entryPrice && pos.stop < pos.entryPrice);
});

test("crypto momentum is out within 3 hours even if nothing else happens", async () => {
  const c = cfg("crypto-momentum");
  const start = Date.UTC(2026, 11, 8, 0, 0);
  const candles: Candle[] = Array.from({ length: 60 }, (_, i) => ({ t: start + i * MIN5, o: 100, h: 100.1, l: 99.9, c: 100, v: 1000 }));
  const s = buildSeries("ETH-USD", candles, { barMs: MIN5, sessionKey: cryptoSessionKey, channel: 12 });
  const a = newAccount(c, "live", start);
  openPosition(a, { cfg: c, symbol: "ETH-USD", side: "long", qty: 0.2, price: 100, style: "market", time: s.closeTimes[10]!, stop: 98, target: 104, reason: "test", readings: {} });
  await stepAt(c, a, P, { series: { "ETH-USD": s }, live: false }, s.closeTimes[45]!, 1);
  assert.equal(a.positions.length, 1, "2 hours 55 minutes: still open");
  await stepAt(c, a, P, { series: { "ETH-USD": s }, live: false }, s.closeTimes[46]!, 1);
  assert.equal(a.positions.length, 0, "3 hours: closed");
  assert.match(a.trades[0]!.exitReason, /Time stop/);
});

test("stocks momentum is always flat before the close: no overnight holds", async () => {
  const c = cfg("stocks-momentum");
  // Bars from 3:00 PM New York (20:00 UTC) to 3:55 PM.
  const s = buildSeries("NVDA", stockBars(Array(12).fill(100), undefined, Date.UTC(2026, 11, 8, 20, 0)), { barMs: MIN5, sessionKey: stockSessionKey, channel: 12 });
  const a = newAccount(c, "live", s.closeTimes[0]!);
  openPosition(a, { cfg: c, symbol: "NVDA", side: "long", qty: 0.3, price: 100, style: "market", time: s.closeTimes[0]!, stop: 98, target: 104, reason: "test", readings: {} });
  await stepAt(c, a, P, { series: { NVDA: s }, live: false }, s.closeTimes[9]!, 1); // 3:50 PM
  assert.equal(a.positions.length, 1);
  await stepAt(c, a, P, { series: { NVDA: s }, live: false }, s.closeTimes[10]!, 1); // 3:55 PM
  assert.equal(a.positions.length, 0);
  assert.match(a.trades[0]!.exitReason, /End of day/);
});

test("the replaced accounts move aside and the new quick accounts start fresh", () => {
  const now = Date.UTC(2026, 11, 5, 5);
  const old = emptyState(now);
  old.live["crypto-trend"] = newAccount({ ...cfg("crypto-momentum"), id: "crypto-trend" }, "live", now);
  old.live["stocks-swing"] = newAccount({ ...cfg("stocks-momentum"), id: "stocks-swing" }, "live", now);
  const s = normalize(old, now);
  assert.ok(!s.live["crypto-trend"] && !s.live["stocks-swing"]);
  assert.ok(s.retired?.["crypto-trend"] && s.retired?.["stocks-swing"]);
  assert.ok(s.live["crypto-momentum"] && s.live["stocks-momentum"]);
  assert.equal(s.live["stocks-momentum"]!.startingBalance, 100);
});
