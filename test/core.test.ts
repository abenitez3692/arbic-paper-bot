import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ema, sma, rsi, sessionVwap } from "../src/indicators.ts";
import { ACCOUNTS } from "../src/config.ts";
import { newAccount, openPosition, closePosition, equity, withdraw, netProfit } from "../src/engine.ts";
import { FileStorage } from "../src/storage.ts";
import type { Candle } from "../src/types.ts";

const cfg = (id: string) => ACCOUNTS.find((a) => a.id === id)!;

test("sma and ema follow known values", () => {
  const s = sma([1, 2, 3, 4, 5], 3);
  assert.ok(Number.isNaN(s[1]));
  assert.equal(s[4], 4);
  const e = ema([10, 10, 10, 10], 3);
  assert.equal(e[3], 10);
});

test("rsi stays between 0 and 100 and is 100 on a straight climb", () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  const r = rsi(up, 14);
  assert.equal(r[29], 100);
  const mixed = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i) * 5);
  for (const v of rsi(mixed, 14)) if (Number.isFinite(v)) assert.ok(v >= 0 && v <= 100);
});

test("session VWAP only uses bars from the same session (no look-ahead)", () => {
  const c: Candle[] = [
    { t: 0, o: 10, h: 10, l: 10, c: 10, v: 1 },
    { t: 1, o: 20, h: 20, l: 20, c: 20, v: 1 },
    { t: 2, o: 30, h: 30, l: 30, c: 30, v: 1 },
  ];
  const v = sessionVwap(c, (t) => (t < 2 ? "a" : "b"));
  assert.equal(v[0], 10);
  assert.equal(v[1], 15);
  assert.equal(v[2], 30);
});

test("paper long trade: cash, fees and P&L add up", () => {
  const c = cfg("crypto-fast");
  const a = newAccount(c, "live", 0);
  const pos = openPosition(a, { cfg: c, symbol: "BTC-USD", side: "long", qty: 0.5, price: 100, style: "limit", time: 1, stop: 95, target: 110, reason: "test", readings: {} });
  assert.ok(pos);
  const t = closePosition(c, a, pos, 110, "limit", 2, "target", {}, 1);
  // Realistic fills: both sides pay half the spread, so the gain is a little under the raw $5.
  const sp = c.fees.spreadPct;
  assert.ok(Math.abs(t.grossPnl - 0.5 * (110 * (1 - sp) - 100 * (1 + sp))) < 1e-3, String(t.grossPnl));
  assert.ok(t.grossPnl < 5);
  assert.ok(t.fees > 0, "fees are charged");
  assert.ok(Math.abs(t.netPnl - (t.grossPnl - t.fees)) < 1e-3, "fees come off the profit");
  assert.ok(Math.abs(equity(a) - (100 + t.netPnl)) < 1e-3, "trade P&L is rounded to 4 decimals");
});

test("no leverage: a trade bigger than the account is refused", () => {
  const c = cfg("crypto-fast");
  const a = newAccount(c, "live", 0);
  const pos = openPosition(a, { cfg: c, symbol: "BTC-USD", side: "long", qty: 2, price: 100, style: "limit", time: 1, stop: 95, target: 110, reason: "too big", readings: {} });
  assert.equal(pos, null);
  assert.equal(a.cash, 100);
});

test("paper short makes money when price falls", () => {
  const c = cfg("crypto-fast");
  const a = newAccount(c, "live", 0);
  const pos = openPosition(a, { cfg: c, symbol: "ETH-USD", side: "short", qty: 0.5, price: 100, style: "limit", time: 1, stop: 105, target: 90, reason: "test", readings: {} });
  assert.ok(pos);
  const t = closePosition(c, a, pos, 90, "limit", 2, "target", {}, 1);
  assert.ok(t.grossPnl > 0);
  assert.equal(t.carriesToRobinhood, false, "crypto shorts are labeled paper-only");
});

test("simulated withdrawal lowers balance but not profit", () => {
  const c = cfg("crypto-fast");
  const a = newAccount(c, "live", 0);
  assert.equal(withdraw(a, 500, 1, "").ok, false);
  assert.equal(withdraw(a, 20, 1, "").ok, true);
  assert.equal(equity(a), 80);
  assert.equal(netProfit(a), 0);
});

test("file storage: round trip, create-once, bad keys refused", async () => {
  const s = new FileStorage(mkdtempSync(join(tmpdir(), "pt-")));
  await s.setJSON("a/b", { x: 1 });
  assert.deepEqual(await s.getJSON("a/b"), { x: 1 });
  assert.equal(await s.createJSON("once", 1), true);
  assert.equal(await s.createJSON("once", 2), false);
  assert.equal(await s.getJSON("once"), 1);
  await assert.rejects(() => s.setJSON("../escape", 1));
});
