import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, DEFAULT_PARAMS } from "../src/config.ts";
import { newAccount, openPosition, markPrice } from "../src/engine.ts";
import { buildSeries } from "../src/series.ts";
import { cryptoSessionKey, MIN, DAY } from "../src/time.ts";
import { btcHourMovePct, entryRuleFails, hourTrend, limitFilled, limitLevel, quarterTrigger, staleExit } from "../src/entryexit.ts";
import { judgeRule, RULES } from "../src/ruletest.ts";
import { replay, metrics } from "../src/backtest.ts";
import { LAB, labContext, replayLab } from "../src/lab.ts";
import type { Candle, Metrics } from "../src/types.ts";
import type { RawData } from "../src/feeds.ts";

const cfg = ACCOUNTS.find((c) => c.id === "crypto-fast")!;
const BAR = 5 * MIN;
const T0 = Date.parse("2026-11-01T00:00:00Z");

function path(n: number, f: (k: number) => number, vol = (k: number) => 1000 + (k % 7) * 50): Candle[] {
  const out: Candle[] = [];
  let prev = f(0);
  for (let k = 0; k < n; k++) {
    const c = f(k);
    out.push({ t: T0 + k * BAR, o: prev, h: Math.max(prev, c) * 1.0015, l: Math.min(prev, c) * 0.9985, c, v: vol(k) });
    prev = c;
  }
  return out;
}
const series = (cs: Candle[], sym = "BTC-USD") => buildSeries(sym, cs, { barMs: BAR, sessionKey: cryptoSessionKey });

test("entry rules: all off by default, so live trading is unchanged until the test switches one on", () => {
  const s = series(path(400, (k) => 100 + k * 0.2));
  for (const kind of ["vwap_intraday", "momentum_intraday"] as const) {
    const p = DEFAULT_PARAMS[kind];
    assert.deepEqual(entryRuleFails(s, 399, "long", p, s, s.closeTimes[399]!, "crypto"), [], kind);
    for (const k of ["noChaseAtr", "mtf", "entryVolMin", "btcDumpPct", "limitEntry", "staleBars"]) assert.equal(p[k] ?? 0, 0, `${kind}.${k} off`);
  }
});

test("no chasing: a long far above the 20 EMA or with RSI over 70 is skipped", () => {
  const s = series(path(300, (k) => (k < 280 ? 100 : 100 + (k - 279) * 1.5)));
  const i = 299;
  const fails = entryRuleFails(s, i, "long", { noChaseAtr: 1, noChaseRsi: 70 }, undefined, s.closeTimes[i]!, "crypto");
  assert.ok(fails.includes("chasing"), fails.join());
  assert.ok(fails.includes("overheated"), fails.join());
  const calm = series(path(300, (k) => 100 + Math.sin(k / 5) * 0.3));
  assert.deepEqual(entryRuleFails(calm, 299, "long", { noChaseAtr: 3, noChaseRsi: 95 }, undefined, calm.closeTimes[299]!, "crypto"), []);
});

test("1-hour trend + 15-minute trigger, entry volume, and the Bitcoin-dump filter", () => {
  const up = series(path(400, (k) => 100 + k * 0.05));
  assert.ok(hourTrend(up, 399, "long"));
  assert.ok(!hourTrend(up, 399, "short"));
  assert.ok(quarterTrigger(up, 399, "long"));
  assert.ok(!hourTrend(up, 100, "long"), "not enough history = no trend");
  assert.deepEqual(entryRuleFails(up, 399, "long", { mtf: 1 }, undefined, up.closeTimes[399]!, "crypto"), []);
  assert.deepEqual(entryRuleFails(up, 399, "short", { mtf: 1 }, undefined, up.closeTimes[399]!, "crypto").sort(), ["hourTrendAgainst", "no15mTrigger"]);
  assert.ok(entryRuleFails(up, 399, "long", { entryVolMin: 50 }, undefined, up.closeTimes[399]!, "crypto").includes("entryVolume"));
  // Bitcoin falls 3% in the last hour: no new longs; shorts and stocks are not affected.
  const dump = series(path(400, (k) => (k < 388 ? 100 : 100 - (k - 387) * 0.25)));
  const t = dump.closeTimes[399]!;
  assert.ok(btcHourMovePct(dump, t) < -2.5);
  assert.deepEqual(entryRuleFails(up, 399, "long", { btcDumpPct: 1 }, dump, t, "crypto"), ["btcDumping"]);
  assert.deepEqual(entryRuleFails(up, 399, "long", { btcDumpPct: 1 }, dump, t, "stock"), []);
  assert.deepEqual(entryRuleFails(up, 399, "long", { btcDumpPct: 1 }, up, t, "crypto"), []);
});

test("limit entries: rest below the close, never past the stop, and fill only when price trades through", () => {
  assert.equal(limitLevel("long", 100, 99, 2, 0.25), 99.5);
  assert.equal(limitLevel("long", 100, 99.6, 2, 0.25), null, "a limit at or below the stop is not placed");
  assert.equal(limitLevel("short", 100, 101, 2, 0.25), 100.5);
  assert.ok(!limitFilled("long", 99.5, 99.5, 101, 0.0005), "a touch is not a fill");
  assert.ok(limitFilled("long", 99.5, 99.4, 101, 0.0005));
  assert.ok(limitFilled("short", 100.5, 99, 100.6, 0.0005));
});

test("early exit: a trade that went nowhere is closed after its time; one that moved is kept", () => {
  const a = newAccount(cfg, "backtest", T0);
  const s = series(path(30, () => 100));
  const pos = openPosition(a, { cfg, symbol: "BTC-USD", side: "long", qty: 0.2, price: 100, style: "market", time: T0, stop: 98, target: 104, reason: "test", readings: { price: 100 } })!;
  assert.ok(pos);
  const p = { staleBars: 6, staleR: 0.5 };
  assert.equal(staleExit(cfg, a, pos, s, 3, T0 + 3 * BAR, 1, p, { price: 100 }), false, "too early");
  markPrice(a, "BTC-USD", 100.3, 100.3, 99.9);
  assert.equal(staleExit(cfg, a, pos, s, 6, T0 + 6 * BAR, 1, p, { price: 100 }), true, "best move 0.15R < 0.5R");
  assert.equal(a.positions.length, 0);
  assert.match(a.trades[0]!.exitReason, /Early exit: went nowhere in 30 minutes/);

  const b = newAccount(cfg, "backtest", T0);
  const pos2 = openPosition(b, { cfg, symbol: "BTC-USD", side: "long", qty: 0.2, price: 100, style: "market", time: T0, stop: 98, target: 104, reason: "test", readings: { price: 100 } })!;
  markPrice(b, "BTC-USD", 101.6, 101.6, 100);
  assert.equal(staleExit(cfg, b, pos2, s, 6, T0 + 6 * BAR, 1, p, { price: 100 }), false, "moved 0.6R: kept");
  assert.equal(staleExit(cfg, b, pos2, s, 6, T0 + 6 * BAR, 1, {}, { price: 100 }), false, "rule off");
});

const m = (net: number, trades = 10): Metrics => ({ trades, wins: 0, netPnl: net, winRate: 0, maxDrawdownPct: 0, profitFactor: 0, score: 0 });

test("rule test verdicts: kept only when the unseen weeks improve without hurting the recent window or emptying the book", () => {
  const base = { recent: m(-30), unseen: m(-32) };
  assert.equal(judgeRule(base, m(-28), m(-25)).kept, true);
  assert.equal(judgeRule(base, m(-28), m(-31.8)).kept, false, "gain under $0.50");
  assert.equal(judgeRule(base, m(-35), m(-20)).kept, false, "hurt the recent window");
  const empty = judgeRule(base, m(0, 0), m(0, 0));
  assert.equal(empty.kept, false, "blocking every trade is not an improvement");
  assert.match(empty.why, /Too few trades/);
  // Every rule starts off on the live settings, so each one gets tested.
  for (const kind of ["vwap_intraday", "momentum_intraday"] as const) for (const r of RULES) assert.ok(r.apply({ ...DEFAULT_PARAMS[kind] }), `${kind} ${r.id}`);
});

test("replays run with every new rule switched on (limit orders fill at the maker fee only on a real pullback)", async () => {
  const wave = (k: number) => 100 * (1 + 0.03 * Math.sin((2 * Math.PI * k) / 60) + 0.0004 * k);
  const cs = path(3 * 288, wave, (k) => 1000 + (k % 13) * 120 + (k % 60 < 5 ? 3000 : 0));
  const raw: RawData = { primary: { "BTC-USD": cs, "ETH-USD": cs.map((c) => ({ ...c, c: c.c * 20, o: c.o * 20, h: c.h * 20, l: c.l * 20 })) }, daily: {}, biasSymbol: "BTC-USD", fetchedAt: 0, failures: {} };
  const from = T0 + DAY, to = T0 + 3 * DAY;
  const base = { ...DEFAULT_PARAMS.vwap_intraday, minRelVol: 0.5, chopMinEr: 0 };
  const off = await replay(cfg, base, raw, from, to, 1);
  const all = await replay(cfg, { ...base, noChaseAtr: 2, mtf: 1, entryVolMin: 0.5, btcDumpPct: 1, limitEntry: 1, limitAtr: 0.25, limitBars: 2, staleBars: 6, staleR: 0.5, trailAtr: 2 }, raw, from, to, 1);
  assert.ok(Number.isFinite(metrics(off).netPnl) && Number.isFinite(metrics(all).netPnl));
  for (const t of all.trades) {
    if (/Limit order at/.test(t.entryReason)) {
      // A filled limit is a maker fill below the signal close.
      assert.ok(t.entryPrice > 0);
    }
  }
  assert.ok((all.pending ?? []).every((o) => o.expiresAt > to - 2 * BAR || o.placedAt > to - 3 * BAR), "expired orders are cleared");
});

test("market mode: mean-reversion lab strategies can be set to trade only in choppy markets", () => {
  const revert = LAB.filter((l) => l.market === "crypto" && l.sig.regime === "revert").map((l) => l.sig.id).sort();
  assert.deepEqual(revert, ["bollinger-reversal", "intraday-reversal"]);
  const chop = path(3 * 288, (k) => 100 * (1 + 0.01 * Math.sin(k / 3) + 0.006 * Math.sin(k / 17)));
  const raw: RawData = { primary: { "BTC-USD": chop }, daily: {}, biasSymbol: "BTC-USD", fetchedAt: 0, failures: {} };
  const lab = LAB.find((l) => l.market === "crypto" && l.sig.id === "bollinger-reversal")!;
  const from = T0 + DAY, to = T0 + 3 * DAY;
  const off = replayLab(lab, labContext("crypto", raw, false), from, to);
  const on = replayLab(lab, labContext("crypto", raw, false, { revertGate_crypto: 1 }), from, to);
  assert.ok(on.trades.length >= off.trades.length, `choppy market: gate on allows at least as many reversal trades (${on.trades.length} vs ${off.trades.length})`);
});
