import { test } from "node:test";
import assert from "node:assert/strict";
import { cryptoShiftWindow, shiftConfig } from "../src/core.ts";
import { ACCOUNTS } from "../src/config.ts";
import { newAccount, openPosition, equity } from "../src/engine.ts";
import { stepAt } from "../src/strategies.ts";
import { inStockSession, stockSessionKey } from "../src/time.ts";

// December: New York is UTC-5. 2026-12-08 is a Tuesday, 2026-12-12 a Saturday.
const ny = (iso: string) => Date.parse(iso + "-05:00");

test("the options account trades crypto only while its market is closed", () => {
  assert.equal(cryptoShiftWindow(ny("2026-12-12T12:00:00")), true, "Saturday");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T09:15:00")), true, "before 9:20");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T09:25:00")), false, "switching back before the open");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T10:00:00")), false, "market open");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T16:05:00")), true, "after the close");
});

test("Stocks Fast follows the 23/5 stock hours and switches to crypto only on weekends and in the daily pause", () => {
  const fast = ACCOUNTS.find((c) => c.id === "stocks-fast")!;
  assert.equal(cryptoShiftWindow(ny("2026-12-08T17:00:00"), fast), false, "after hours trades stocks");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T20:30:00"), fast), true, "8 to 9 PM pause");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T20:55:00"), fast), false, "switching back before the 9 PM open");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T23:00:00"), fast), false, "overnight trades stocks");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T23:00:00"), fast, true), true, "overnight falls back to crypto with no overnight prices");
  assert.equal(cryptoShiftWindow(ny("2026-12-11T21:00:00"), fast), true, "Friday night");
  assert.equal(cryptoShiftWindow(ny("2026-12-13T21:30:00"), fast), false, "Sunday after the 9 PM open");
  assert.equal(inStockSession(ny("2026-12-12T12:00:00")), false, "Saturday closed");
  assert.equal(stockSessionKey(ny("2026-12-08T22:00:00")), "2026-12-09", "overnight counts toward the next day");
});

test("Stocks Momentum trades stocks in regular hours only and crypto the rest of the time", () => {
  const mom = ACCOUNTS.find((c) => c.id === "stocks-momentum")!;
  assert.equal(cryptoShiftWindow(ny("2026-12-08T10:30:00"), mom), false, "regular hours");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T09:25:00"), mom), false, "switching back before the open");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T17:00:00"), mom), true, "after the close");
  assert.equal(cryptoShiftWindow(ny("2026-12-08T23:00:00"), mom), true, "overnight");
  assert.equal(cryptoShiftWindow(ny("2026-12-12T12:00:00"), mom), true, "Saturday");
});

test("crypto shift uses Crypto Fast rules on the stock account's own money", () => {
  const home = ACCOUNTS.find((c) => c.id === "options")!;
  const s = shiftConfig(home);
  assert.equal(s.id, "options");
  assert.equal(s.market, "crypto");
  assert.equal(s.strategy, "vwap_intraday");
});

test("an options account holding a crypto trade still runs its own rules without errors", async () => {
  const home = ACCOUNTS.find((c) => c.id === "options")!;
  const a = newAccount(home, "live", 0);
  const pos = openPosition(a, { cfg: shiftConfig(home), symbol: "BTC-USD", side: "long", qty: 0.0002, price: 90000, style: "limit", time: 1, stop: 89000, target: 92000, reason: "test", readings: {} });
  assert.ok(pos);
  const t = ny("2026-12-08T10:30:00");
  await stepAt(home, a, {}, { series: {}, live: true } as never, t, 1);
  assert.equal(a.positions.length, 1, "the options rules leave the crypto trade alone");
  assert.ok(equity(a) > 99);
});
