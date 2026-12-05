import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS } from "../src/config.ts";
import { newAccount, openPosition, closePosition, rawFee } from "../src/engine.ts";
import type { Readings } from "../src/types.ts";

const cfg = (id: string) => ACCOUNTS.find((a) => a.id === id)!;
const readings = {} as Readings;
const T = Date.UTC(2026, 11, 8, 15, 0); // Tue Dec 8 2026, 10:00 AM New York

test("crypto pays Alpaca Tier 1 fees: 0.15% maker, 0.25% taker", () => {
  for (const id of ["crypto-fast", "crypto-momentum"]) {
    const c = cfg(id);
    assert.equal(c.fees.makerPct, 0.0015);
    assert.equal(c.fees.takerPct, 0.0025);
    assert.ok(Math.abs(rawFee(c, 100, 1, "limit", "crypto", false) - 0.15) < 1e-9);
    assert.ok(Math.abs(rawFee(c, 100, 1, "market", "crypto", true) - 0.25) < 1e-9);
  }
});

test("stocks pay Alpaca pass-through fees: SEC on sells, CAT both sides, no commission", () => {
  const c = cfg("stocks-fast");
  // Buy 10 shares worth $50: CAT only = 10 x $0.000003
  assert.ok(Math.abs(rawFee(c, 50, 10, "market", "stock", false) - 0.00003) < 1e-12);
  // Sell the same: CAT + SEC $0.0000206 x $50
  assert.ok(Math.abs(rawFee(c, 50, 10, "market", "stock", true) - (0.00003 + 0.00103)) < 1e-12);
});

test("options pay $0.04 per contract plus CAT, and SEC on the sale", () => {
  const c = cfg("options");
  assert.ok(Math.abs(rawFee(c, 80, 1, "market", "option", false) - 0.0403) < 1e-12);
  assert.ok(Math.abs(rawFee(c, 120, 1, "market", "option", true) - (0.0403 + 120 * 0.0000206)) < 1e-12);
});

test("Alpaca rounds each day's fee total up to the next cent, charged once", () => {
  const c = cfg("stocks-fast");
  const a = newAccount(c, "live", T);
  const p = openPosition(a, { cfg: c, symbol: "SOFI", side: "long", qty: 2, price: 20, style: "market", time: T, stop: 19, target: 22, reason: "test", readings })!;
  assert.ok(p);
  assert.equal(p.feesPaid, 0.01, "a tiny CAT fee still costs one cent for the day");
  const tr = closePosition(c, a, p, 21, "market", T + 3_600_000, "test", readings, 1);
  assert.equal(tr.fees, 0.01, "sell fees that stay under today's rounded cent add nothing more");
  // Next trading day starts a new total.
  const p2 = openPosition(a, { cfg: c, symbol: "SOFI", side: "long", qty: 2, price: 20, style: "market", time: T + 86_400_000, stop: 19, target: 22, reason: "test", readings })!;
  assert.equal(p2.feesPaid, 0.01);
});

test("crypto fills are charged exactly, with no daily rounding", () => {
  const c = cfg("crypto-fast");
  const a = newAccount(c, "live", T);
  const p = openPosition(a, { cfg: c, symbol: "BTC-USD", side: "long", qty: 0.0001, price: 100000, style: "limit", time: T, stop: 99000, target: 102000, reason: "test", readings })!;
  assert.ok(p);
  // $10 x (1 + 0.06% half-spread) x 0.15%
  assert.ok(Math.abs(p.feesPaid - 10 * 1.0006 * 0.0015) < 1e-6);
});
