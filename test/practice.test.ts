import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, DEFAULT_PARAMS } from "../src/config.ts";
import { newAccount } from "../src/engine.ts";
import { buildSeries } from "../src/series.ts";
import { cryptoSessionKey, MIN } from "../src/time.ts";
import { PRACTICE, PRACTICE_ID, liftLossStreak, practiceActive, practiceParams, stepPractice, type PracticeWindow } from "../src/practice.ts";
import type { Candle } from "../src/types.ts";
import type { StepContext } from "../src/strategies.ts";

const cfg = ACCOUNTS.find((c) => c.id === "crypto-fast")!;
const BAR = 5 * MIN;
const T0 = Date.parse("2026-12-05T00:00:00Z");

/** A steady slide (well under VWAP, low RSI) that ends on a green bar, then optionally a jump. */
function candles(n: number, jumpTo?: number): Candle[] {
  const out: Candle[] = [];
  let p = 100;
  for (let k = 0; k < n; k++) {
    const last = k === n - 1;
    const o = p;
    const c = last ? p * 1.002 : p * 0.998;
    out.push({ t: T0 + k * BAR, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: 1000 });
    p = c;
  }
  if (jumpTo != null) out.push({ t: T0 + n * BAR, o: p, h: jumpTo, l: p * 0.999, c: jumpTo * 0.999, v: 1000 });
  return out;
}
const seriesOf = (cs: Candle[]) => ({ "BTC-USD": buildSeries("BTC-USD", cs, { barMs: BAR, sessionKey: cryptoSessionKey }) });
const win = (from: number): PracticeWindow => ({ ...PRACTICE, from, until: from + 12 * 3_600_000 });

test("practice mode is on only for Crypto Fast and only inside its window", () => {
  assert.equal(practiceActive("crypto-fast", PRACTICE.from), true);
  assert.equal(practiceActive("crypto-fast", PRACTICE.until), false);
  assert.equal(practiceActive("crypto-momentum", PRACTICE.from), false);
  assert.ok(PRACTICE.until - PRACTICE.from <= 24 * 3_600_000, "a one-day window");
});

test("practice lifts a losing-streak pause but never the daily loss limit", () => {
  const a = newAccount(cfg, "live", T0);
  a.haltedReason = "lossStreak: 3 losses in a row, no new trades until tomorrow";
  a.consecutiveLosses = 3;
  assert.equal(liftLossStreak(a), true);
  assert.equal(a.haltedReason, null);
  assert.equal(a.consecutiveLosses, 0);
  a.haltedReason = "dailyLossLimit: down 4.0% today, no new trades until tomorrow";
  assert.equal(liftLossStreak(a), false);
  assert.match(a.haltedReason!, /dailyLossLimit/);
  const p = practiceParams(DEFAULT_PARAMS.vwap_intraday);
  assert.equal(p.maxConsecLosses, 0);
  assert.equal(p.dailyLossPct, DEFAULT_PARAMS.vwap_intraday.dailyLossPct, "daily loss limit unchanged");
});

test("practice opens one labeled long with a stop and target, then takes profit", () => {
  const cs = candles(120);
  const t = cs[cs.length - 1]!.t + BAR;
  const a = newAccount(cfg, "live", T0);
  const p = practiceParams(DEFAULT_PARAMS.vwap_intraday);
  const ctx: StepContext = { series: seriesOf(cs), live: true, practice: { entriesFrom: t - 20 * MIN, opened: 0 } };
  stepPractice(cfg, a, p, ctx, t, 1, win(T0));
  assert.equal(a.positions.length, 1);
  const pos = a.positions[0]!;
  assert.equal(pos.strategyId, PRACTICE_ID);
  assert.equal(pos.side, "long");
  assert.match(pos.entryReason, /^Practice mode \(opened on your request/);
  assert.ok(pos.stop <= pos.entryPrice * 0.99 + 1e-9, "stop at least 1% under the entry");
  assert.ok(pos.target! > pos.entryPrice);
  // A second call in the same check opens nothing more.
  stepPractice(cfg, a, p, ctx, t, 1, win(T0));
  assert.equal(a.positions.length, 1);
  // Next bar jumps through the target: the trade closes at a profit.
  const cs2 = candles(120, pos.target! * 1.01);
  const ctx2: StepContext = { series: seriesOf(cs2), live: true };
  stepPractice(cfg, a, p, ctx2, cs2[cs2.length - 1]!.t + BAR, 1, win(T0));
  assert.equal(a.positions.length, 0);
  const tr = a.trades.find((x) => x.strategyId === PRACTICE_ID)!;
  assert.ok(tr.netPnl > 0);
});

test("no practice trades outside the window, and none on old bars", () => {
  const cs = candles(120);
  const t = cs[cs.length - 1]!.t + BAR;
  const a = newAccount(cfg, "live", T0);
  const p = practiceParams(DEFAULT_PARAMS.vwap_intraday);
  stepPractice(cfg, a, p, { series: seriesOf(cs), live: true, practice: { entriesFrom: t - 20 * MIN, opened: 0 } }, t, 1, win(t + 1));
  stepPractice(cfg, a, p, { series: seriesOf(cs), live: true, practice: { entriesFrom: t + 1, opened: 0 } }, t, 1, win(T0));
  stepPractice(cfg, a, p, { series: seriesOf(cs), live: true }, t, 1, win(T0));
  assert.equal(a.positions.length, 0);
});
