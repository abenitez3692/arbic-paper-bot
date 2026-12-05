import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, DEFAULT_PARAMS } from "../src/config.ts";
import { newAccount, openPosition } from "../src/engine.ts";
import { buildSeries } from "../src/series.ts";
import { cryptoSessionKey, MIN, DAY } from "../src/time.ts";
import { emptyState, normalize } from "../src/store.ts";
import { RISK, RISK_BY_KIND, enforceRisk, killSwitch, riskMatrix } from "../src/risk.ts";
import { canEnter, scaleOutAndTrail, sizeByRisk } from "../src/strategies.ts";
import { candidateKeys, cutRaw, futureSafe, propose } from "../src/mutate.ts";
import { efficiency, runDesk, FLAT_AT } from "../src/desk.ts";
import type { Candle } from "../src/types.ts";
import type { RawData } from "../src/feeds.ts";

const cfg = ACCOUNTS.find((c) => c.id === "crypto-fast")!;
const BAR = 5 * MIN;
const T0 = Date.parse("2026-12-01T00:00:00Z");

function wave(n: number, amp = 0.02, period = 40, drift = 0): Candle[] {
  const out: Candle[] = [];
  let prev = 100;
  for (let k = 0; k < n; k++) {
    const c = 100 * (1 + amp * Math.sin((2 * Math.PI * k) / period) + drift * k);
    out.push({ t: T0 + k * BAR, o: prev, h: Math.max(prev, c) * 1.0008, l: Math.min(prev, c) * 0.9992, c, v: 1000 + (k % 7) * 50 });
    prev = c;
  }
  return out;
}
const series = (cs: Candle[], sym = "BTC-USD") => buildSeries(sym, cs, { barMs: BAR, sessionKey: cryptoSessionKey });

test("risk file: learning-loop edits to locked limits are undone on every load", () => {
  const s = normalize(emptyState(T0), T0);
  s.params["crypto-fast"]!.riskPct = 0.5;
  s.params["crypto-fast"]!.dailyLossPct = 0.9;
  s.params["crypto-fast"]!.minRelVol = 0.7; // an entry rule: allowed to change
  const again = normalize(JSON.parse(JSON.stringify(s)), T0);
  assert.equal(again.params["crypto-fast"]!.riskPct, RISK_BY_KIND.vwap_intraday.riskPct);
  assert.equal(again.params["crypto-fast"]!.dailyLossPct, RISK_BY_KIND.vwap_intraday.dailyLossPct);
  assert.equal(again.params["crypto-fast"]!.minRelVol, 0.7);
  assert.throws(() => { (RISK as { killSwitchLossPct: number }).killSwitchLossPct = 1; }, TypeError, "frozen at runtime");
  // The risk file matches the defaults, so nothing about today's trading changed.
  for (const [kind, lim] of Object.entries(RISK_BY_KIND)) for (const [k, v] of Object.entries(lim)) assert.equal(DEFAULT_PARAMS[kind as keyof typeof DEFAULT_PARAMS][k], v, `${kind}.${k}`);
  assert.deepEqual(enforceRisk("vwap_intraday", { riskPct: 0.01, maxPositionPct: 0.5, maxOpen: 2, dailyLossPct: 0.03, maxConsecLosses: 3 }), []);
});

test("risk file: sizing can't exceed the hard cap, and the kill switch stops new trades", () => {
  const a = newAccount(cfg, "live", T0);
  const big = sizeByRisk(a, cfg, 100, 99, 0.5, 5, T0);
  const capped = sizeByRisk(a, cfg, 100, 99, RISK.maxRiskPerTrade, RISK.maxPositionShare, T0);
  assert.equal(big, capped);
  assert.equal(killSwitch(a), null);
  a.cash = a.startingBalance * (1 - RISK.killSwitchLossPct) - 0.01;
  assert.match(killSwitch(a)!, /^killSwitch/);
  assert.match(canEnter(a, DEFAULT_PARAMS.vwap_intraday)!, /^killSwitch/);
});

test("take-profit ladder sells a piece at each rung, raises the stop, and trails the last piece", () => {
  const cs: Candle[] = [];
  for (let k = 0; k < 60; k++) { const c = 100 + k * 0.25; cs.push({ t: T0 + k * BAR, o: c - 0.2, h: c + 0.3, l: c - 0.3, c, v: 1000 }); }
  const s = series(cs);
  const a = newAccount(cfg, "live", T0);
  const pos = openPosition(a, { cfg, symbol: "BTC-USD", side: "long", qty: 0.4, price: 100, style: "limit", time: T0, stop: 99, target: null, reason: "test", readings: {} } as never)!;
  assert.ok(pos);
  const p = { ladderSteps: 3, trailAtr: 1.5 };
  for (let i = 1; i < s.close.length && a.positions.includes(pos); i++) scaleOutAndTrail(cfg, a, pos, s, i, s.closeTimes[i]!, 1, p);
  const rungs = a.trades.filter((t) => /Take-profit ladder rung/.test(t.exitReason));
  assert.equal(rungs.length, 3);
  assert.ok(Math.abs(pos.qty - 0.1) < 1e-9, "a quarter left after three rungs");
  assert.ok(pos.stop >= 101, "stop raised to at least +2R after the third rung");
});

test("researcher changes one unlocked rule at a time and never touches the risk file", () => {
  const p = { ...DEFAULT_PARAMS.vwap_intraday };
  const keys = candidateKeys(cfg, p);
  for (const k of Object.keys(RISK_BY_KIND.vwap_intraday)) assert.ok(!keys.includes(k), k);
  assert.ok(keys.includes("ladderSteps"));
  const seen = new Set<string>();
  for (let n = 0; n < keys.length * 2; n++) {
    const pr = propose(cfg, p, n)!;
    assert.notEqual(pr.from, pr.to);
    seen.add(pr.key);
  }
  assert.equal(seen.size, keys.length, "every rule gets its turn");
});

test("critic's future-price check: cutting the prices off changes nothing before the cut", async () => {
  const cs = wave(6 * 288, 0.03, 60);
  const raw: RawData = { primary: { "BTC-USD": cs, "ETH-USD": cs.map((c) => ({ ...c, c: c.c * 20, o: c.o * 20, h: c.h * 20, l: c.l * 20 })) }, daily: {}, biasSymbol: "BTC-USD", fetchedAt: 0, failures: {} };
  const from = T0 + 3 * DAY, to = T0 + 6 * DAY - BAR;
  assert.ok(cutRaw(raw, from).primary["BTC-USD"]!.every((c) => c.t < from));
  const solo = { ...cfg, universe: ["BTC-USD", "ETH-USD"] };
  assert.equal(await futureSafe(solo, { ...DEFAULT_PARAMS.vwap_intraday, minRelVol: 0.3 }, raw, from, to, 1), true);
});

test("HOLD/FLAT desk: both books on the same candles, FLAT when the trend is clean", () => {
  // Quiet chop with a sharp dip every 31 bars that snaps back: the stretches the rule fades.
  const cs = wave(500, 0.002, 24).map((c, k) => { const m = 1 - (k % 31 === 0 ? 0.012 : k % 31 === 1 ? 0.006 : 0); return { ...c, c: c.c * m, l: Math.min(c.l, c.c * m) * 0.999 }; });
  const choppy = series(cs);
  const d = runDesk(cfg, choppy, Date.now())!;
  assert.ok(d);
  assert.equal(d.holdRounds + d.flatRounds, 288);
  assert.ok(d.always.trades > 0, "the always-on book trades the stretches");
  assert.ok(d.gated.trades <= d.always.trades);
  assert.equal(d.histogram.counts.reduce((a, b) => a + b, 0), 288);
  assert.equal(d.volSurface.rv.length, d.volSurface.windows.length);
  assert.ok(d.volSurface.rv.every((row) => row.length === 24 && row.every((v) => Number.isFinite(v))));
  const trend = series(wave(500, 0, 24, 0.002));
  assert.ok(efficiency(trend.close, 400) >= FLAT_AT);
  const dt = runDesk(cfg, trend, Date.now())!;
  assert.equal(dt.flatRounds, 288);
  assert.equal(dt.gated.trades, 0);
});

test("exit guard matrix rates every open position on its four checks", () => {
  const s = normalize(emptyState(T0), T0);
  const a = s.live["crypto-fast"]!;
  openPosition(a, { cfg, symbol: "BTC-USD", side: "long", qty: 0.2, price: 100, style: "limit", time: T0, stop: 98, target: 104, reason: "test", readings: {} } as never);
  const rows = riskMatrix(s, () => 99);
  assert.equal(rows.length, 1);
  for (const k of ["stop", "loss", "size", "account_dd"] as const) assert.ok(rows[0]![k].used >= 0 && rows[0]![k].used <= 1, k);
  assert.ok(rows[0]!.stop.used >= 0.5, "halfway to the stop");
});
