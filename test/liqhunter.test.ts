import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fitHawkes, intensity, sizeWeight, branchingRatio, type HawkesEvent, type HawkesParams } from "../src/hawkes.ts";
import { imbalance, microprice, microOffsetBps, mid, parseAlpacaBooks, parseCoinbaseBook, spreadBps, type Book } from "../src/orderbook.ts";
import { parseKraken } from "../src/liqfeeds.ts";
import {
  ROUND_TRIP_BPS, decide, fitRidge, forwardReturns, liqCfg, packSample, replay, stepLiq, unpackSample, walkForward,
  type LiqSample, type StepEnv,
} from "../src/liqhunter.ts";
import { buildSample, emptyMemory, fitCoin } from "../src/liqlive.ts";
import { diffPositions, snapshotPositions } from "../src/alpaca.ts";
import { newAccount } from "../src/engine.ts";
import { metrics } from "../src/backtest.ts";

// Small seeded random generator so every run sees the same numbers.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s + 0.5) / 4294967296;
  };
}

/** Simulates a power-law Hawkes process by thinning (the intensity only falls between events). */
function simulate(prm: HawkesParams, T: number, seed: number): HawkesEvent[] {
  const r = rng(seed);
  const ev: HawkesEvent[] = [];
  let t = 0;
  while (t < T) {
    const M = intensity(ev, t + 1e-9, prm) + 1e-12;
    t += -Math.log(r()) / M;
    if (t >= T) break;
    if (r() * M <= intensity(ev, t, prm)) ev.push({ t, w: 1 });
  }
  return ev;
}

test("Kraken: a forced sell is a long liquidation, a forced buy a short one; normal fills are ignored", () => {
  const sell = parseKraken({ feed: "trade", product_id: "PF_XBTUSD", uid: "u1", side: "sell", type: "liquidation", time: 1_700_000_000_000, qty: 0.5, price: 90000 });
  assert.equal(sell.length, 1);
  assert.equal(sell[0]!.coin, "BTC");
  assert.equal(sell[0]!.liq, "long");
  assert.equal(sell[0]!.usd, 45000);
  const buy = parseKraken({ feed: "trade", product_id: "PF_ETHUSD", uid: "u2", side: "buy", type: "liquidation", time: 1, qty: 2, price: 3000 });
  assert.equal(buy[0]!.liq, "short");
  assert.equal(parseKraken({ feed: "trade", product_id: "PF_XBTUSD", uid: "u3", side: "buy", type: "fill", time: 1, qty: 1, price: 1 }).length, 0);
  assert.equal(parseKraken({ feed: "trade", product_id: "PF_UNKNOWN", uid: "u4", side: "buy", type: "liquidation", time: 1, qty: 1, price: 1 }).length, 0);
  const snap = parseKraken({ feed: "trade_snapshot", product_id: "PF_SOLUSD", trades: [
    { uid: "a", side: "sell", type: "liquidation", time: 5, qty: 10, price: 200 },
    { uid: "b", side: "sell", type: "fill", time: 6, qty: 10, price: 200 },
  ] });
  assert.deepEqual(snap.map((e) => [e.coin, e.liq, e.usd]), [["SOL", "long", 2000]]);
});

test("Hawkes: intensity jumps after a liquidation and fades slowly (power law)", () => {
  const prm = { nu: 0.001, K: 0.5, c: 2, p: 1.5 };
  const ev = [{ t: 100, w: 1 }];
  const at = (t: number) => intensity(ev, t, prm);
  assert.equal(at(99), prm.nu); // nothing before the event
  assert.ok(at(101) > at(110) && at(110) > at(200) && at(200) > prm.nu);
  // A bigger liquidation kicks harder.
  assert.ok(intensity([{ t: 100, w: 3 }], 101, prm) > at(101));
});

test("Hawkes fit finds clustering in clustered data and none in calm random data", () => {
  const truth = { nu: 0.01, K: 0, c: 5, p: 1.7 };
  truth.K = 0.6 / branchingRatio(1, 1, truth.c, truth.p); // 60% of liquidations caused by earlier ones
  const T = 86400;
  const clustered = simulate(truth, T, 7);
  const f = fitHawkes(clustered, 0, T)!;
  assert.ok(f.events > 500);
  assert.ok(f.branching >= 0.4 && f.branching <= 0.8, `branching ${f.branching}`);
  assert.ok(f.logLik > f.poissonLogLik + 50, "a clustered process should beat a plain Poisson clearly");
  const r = rng(3);
  const calm: HawkesEvent[] = [];
  for (let t = 0; t < T; ) {
    t += -Math.log(r()) / 0.01;
    if (t < T) calm.push({ t, w: 1 });
  }
  const g = fitHawkes(calm, 0, T)!;
  assert.ok(g.branching <= 0.25, `calm data branching ${g.branching}`);
  assert.equal(fitHawkes(calm.slice(0, 10), 0, T), null, "too few events to fit");
});

test("size weights stay between 0.2 and 5", () => {
  assert.equal(sizeWeight(100, 100), 1);
  assert.equal(sizeWeight(1e9, 100), 5);
  assert.equal(sizeWeight(1, 1e6), 0.2);
  assert.equal(sizeWeight(0, 100), 1);
});

const book = (bidP: number, bidS: number, askP: number, askS: number, more: [number, number, number, number][] = []): Book => ({
  bids: [{ p: bidP, s: bidS }, ...more.map((m) => ({ p: m[0], s: m[1] }))],
  asks: [{ p: askP, s: askS }, ...more.map((m) => ({ p: m[2], s: m[3] }))],
  t: 0,
  source: "test",
});

test("microprice leans toward the thin side; imbalance reads several levels", () => {
  const b = book(99, 10, 101, 1);
  assert.equal(mid(b), 100);
  // (101*10 + 99*1) / 11 = 100.818..: a thick bid pulls the microprice up.
  assert.ok(Math.abs(microprice(b) - (101 * 10 + 99 * 1) / 11) < 1e-9);
  assert.ok(microOffsetBps(b) > 0);
  assert.ok(Math.abs(spreadBps(b) - 200) < 1e-9);
  // Top level even, deeper bids heavy: the top-of-book microprice says nothing, the 5-level imbalance sees it.
  const deep = book(99, 1, 101, 1, [[98, 50, 102, 1], [97, 50, 103, 1]]);
  assert.equal(microOffsetBps(deep), 0);
  assert.ok(imbalance(deep) > 0.5);
});

test("book parsers: Alpaca and Coinbase", () => {
  const a = parseAlpacaBooks({ orderbooks: { "BTC/USD": { a: [{ p: 101, s: 1 }, { p: 100.5, s: 2 }], b: [{ p: 99, s: 1 }, { p: 99.5, s: 3 }], t: "2026-12-09T00:00:00Z" } } }, 0);
  assert.equal(a["BTC/USD"]!.asks[0]!.p, 100.5, "asks sorted lowest first");
  assert.equal(a["BTC/USD"]!.bids[0]!.p, 99.5, "bids sorted highest first");
  const c = parseCoinbaseBook({ bids: [["99", "2", 1]], asks: [["101", "1", 1]] }, 5)!;
  assert.equal(mid(c), 100);
  assert.equal(parseCoinbaseBook({ message: "error" }, 0), null);
});

const S = (o: Partial<LiqSample>): LiqSample => ({ t: 0, coin: "BTC", mid: 100, spr: 2, mic: 0.5, imb: 0.3, ex: 1, ex0: 1, n2: 0, fl2: 0, fl10: 0, pk: 1, vol: 100, r5: 0, ...o });

test("as posted: buys a short squeeze the book agrees with, never a long flush (can't short)", () => {
  assert.equal(decide("original", S({ ex0: 6, n2: 5, fl2: 0.8, mic: 0.4 }), 4, null).enter, true);
  assert.equal(decide("original", S({ ex0: 6, n2: 5, fl2: -0.8, mic: 0.4 }), 4, null).enter, false);
  assert.equal(decide("original", S({ ex0: 6, n2: 5, fl2: 0.8, mic: -0.4 }), 4, null).enter, false);
  assert.equal(decide("original", S({ ex0: 2, n2: 5, fl2: 0.8, mic: 0.4 }), 4, null).enter, false);
});

test("improved: filters, rebound setup, and the fee gate", () => {
  const squeeze = S({ ex: 8, n2: 6, fl2: 0.7, mic: 0.6, imb: 0.4, vol: 120 });
  assert.equal(decide("improved", squeeze, 4, null).enter, true);
  assert.equal(decide("improved", { ...squeeze, spr: 12 }, 4, null).enter, false, "spread too wide");
  assert.equal(decide("improved", { ...squeeze, vol: 20 }, 4, null).enter, false, "too quiet to beat fees");
  assert.equal(decide("improved", { ...squeeze, imb: -0.1 }, 4, null).enter, false, "book must agree");
  const rebound = S({ ex: 2, pk: 9, fl10: -0.8, n2: 1, mic: 0.5, imb: 0.4, r5: -60, vol: 150 });
  assert.equal(decide("improved", rebound, 4, null).setup, "rebound");
  // A model that expects less than the round trip blocks the trade; one that expects more lets it through.
  const flat = { coef: [10, 0, 0, 0, 0, 0, 0, 0], trainedOn: 5000, at: 0 };
  const rich = { coef: [ROUND_TRIP_BPS + 40, 0, 0, 0, 0, 0, 0, 0], trainedOn: 5000, at: 0 };
  assert.equal(decide("improved", squeeze, 4, flat).enter, false);
  assert.equal(decide("improved", squeeze, 4, rich).enter, true);
  // Stronger signals get bigger stakes, never more than 60% of the account.
  const d = decide("improved", squeeze, 4, null);
  assert.ok(d.fraction > 0.2 && d.fraction <= 0.6);
  assert.ok(Math.abs(d.targetPct - 2 * d.stopPct) < 1e-12);
});

test("a paper trade pays the full round trip: a flat price loses about 0.8%", () => {
  const cfg = liqCfg("original");
  const acct = newAccount(cfg, "live", 0);
  const env: StepEnv = { v: "original", cfg, acct, theta: 4, model: null, cooldown: {}, version: 1 };
  const t0 = 1_800_000_000_000;
  assert.match(stepLiq(env, S({ t: t0, ex0: 6, n2: 5, fl2: 0.8, mic: 0.4 }))!, /Bought BTC-USD/);
  assert.equal(acct.positions.length, 1);
  assert.equal(stepLiq(env, S({ t: t0 + 5 * 60000 })), null, "still inside the 15-minute hold");
  assert.match(stepLiq(env, S({ t: t0 + 15 * 60000 }))!, /Time exit/);
  const tr = acct.trades[0]!;
  const lossPct = (-tr.netPnl / (tr.qty * 100)) * 100;
  assert.ok(lossPct > 0.7 && lossPct < 0.9, `round trip cost ${lossPct}%`);
});

test("stop and target exits", () => {
  const cfg = liqCfg("original");
  const acct = newAccount(cfg, "live", 0);
  const env: StepEnv = { v: "original", cfg, acct, theta: 4, model: null, cooldown: {}, version: 1 };
  stepLiq(env, S({ t: 1000, ex0: 6, n2: 5, fl2: 0.8, mic: 0.4 }));
  assert.match(stepLiq(env, S({ t: 2000, mid: 98.9 }))!, /Stop-loss/);
  stepLiq(env, S({ t: 3000, ex0: 6, n2: 5, fl2: 0.8, mic: 0.4 }));
  assert.match(stepLiq(env, S({ t: 4000, mid: 101.6 }))!, /Profit target/);
  assert.equal(acct.trades.length, 2);
  assert.ok(acct.trades[1]!.netPnl > 0);
});

test("forward returns use the same coin's later reading and skip gaps", () => {
  const m = 60000;
  const s = [S({ t: 0, mid: 100 }), S({ t: 0, coin: "ETH", mid: 50 }), S({ t: 30 * m, mid: 101 }), S({ t: 30 * m, coin: "ETH", mid: 49 }), S({ t: 120 * m, mid: 200 })];
  const y = forwardReturns(s, 30);
  assert.ok(Math.abs(y[0]! - 100) < 1e-9);
  assert.ok(Math.abs(y[1]! - -200) < 1e-9);
  assert.ok(Number.isNaN(y[2]!), "next reading is 90 minutes later: a gap, no label");
});

test("ridge regression recovers a known straight line", () => {
  const r = rng(11);
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const a = r() * 2 - 1;
    const b = r() * 2 - 1;
    X.push([1, a, b]);
    y.push(5 + 30 * a - 10 * b + (r() - 0.5));
  }
  const c = fitRidge(X, y, 1e-6)!;
  assert.ok(Math.abs(c[0]! - 5) < 0.2 && Math.abs(c[1]! - 30) < 0.5 && Math.abs(c[2]! + 10) < 0.5, c.join(","));
});

test("readings pack and unpack without loss", () => {
  const s = S({ t: 123, coin: "SOL", ex: 3.2, ex0: 2.9, fl10: -0.4 });
  assert.deepEqual(unpackSample(packSample(s)), s);
  assert.equal(unpackSample([1, 2]), null);
});

/** Synthetic recording: calm readings every 15 s, with squeezes that either do or don't move the price after. */
function synth(days: number, squeezeMoveBps: number, seed: number): LiqSample[] {
  const r = rng(seed);
  const out: LiqSample[] = [];
  const t0 = Date.UTC(2026, 10, 1);
  let mid = 100;
  let boost = 0; // bps per step still to come from a squeeze
  let left = 0;
  for (let t = t0; t < t0 + days * 86400_000; t += 15_000) {
    mid *= 1 + (r() - 0.5) * 0.0008;
    if (left > 0) {
      mid *= 1 + boost / 1e4;
      left--;
    }
    const squeeze = r() < 1 / 400 && left === 0;
    if (squeeze) {
      boost = squeezeMoveBps / 40;
      left = 40; // spread the move over the next 10 minutes
    }
    out.push(S({ t, mid, vol: 110, ...(squeeze ? { ex: 8, ex0: 8, n2: 6, fl2: 0.8, mic: 0.6, imb: 0.4 } : { ex: 1, ex0: 1, mic: (r() - 0.5) * 0.4, imb: (r() - 0.5) * 0.4 }) }));
  }
  return out;
}

test("walk-forward waits for enough recorded days", () => {
  const rep = walkForward(synth(1, 200, 1), Date.now());
  assert.equal(rep.ready, false);
  assert.equal(rep.promoted, null);
  assert.match(rep.note, /Still recording/);
});

test("walk-forward promotes a signal that beats fees on unseen days, and nothing when the signal is noise", () => {
  const good = walkForward(synth(6, 250, 2), Date.now());
  assert.equal(good.ready, true);
  assert.notEqual(good.promoted, null, JSON.stringify(good.rows.map((r) => [r.variant, r.why, r.unseen])));
  const noise = walkForward(synth(6, 0, 3), Date.now());
  assert.equal(noise.promoted, null, "a squeeze that doesn't move the price can't beat about 0.8% of costs");
  for (const r of noise.rows) assert.ok(!r.pass);
});

test("replay ends flat and charges fees", () => {
  const s = synth(1, 0, 5);
  const a = replay("original", s, 4, null, s[0]!.t, s[s.length - 1]!.t + 1);
  assert.equal(a.positions.length, 0);
  const m = metrics(a);
  assert.ok(m.trades > 0 && m.netPnl < 0, "with no real move, fees make it lose");
});

test("live readings: a burst of short liquidations shows as a squeeze cascade", () => {
  const now = Date.UTC(2026, 11, 9, 12);
  const mem = emptyMemory();
  // Two days of calm (one liquidation every ~10 minutes), then 12 in the last minute.
  const r = rng(9);
  for (let t = now - 48 * 3600_000; t < now - 120_000; t += 600_000 * (0.5 + r()))
    mem.events.push({ t, coin: "BTC", liq: r() < 0.5 ? "long" : "short", usd: 20000, venue: "Kraken", id: String(t) });
  for (let k = 0; k < 12; k++) mem.events.push({ t: now - 60_000 + k * 4000, coin: "BTC", liq: "short", usd: 50000, venue: "Kraken", id: `b${k}` });
  const fit = fitCoin(mem.events, now, true)!;
  const fit0 = fitCoin(mem.events, now, false)!;
  assert.ok(fit && fit0);
  const s = buildSample("BTC", now, book(99.9, 5, 100.1, 1), mem, fit, fit0);
  assert.equal(s.n2, 12);
  assert.ok(s.fl2 > 0.99);
  const calm = buildSample("BTC", now - 10 * 60_000, book(99.9, 1, 100.1, 1), mem, fit, fit0);
  assert.ok(s.ex > 3 && s.ex0 > 2.5, `cascade readings ${s.ex} ${s.ex0}`);
  assert.ok(s.ex > 2 * calm.ex && s.ex0 > 2 * calm.ex0, `cascade ${s.ex} vs calm ${calm.ex}`);
  assert.ok(s.mic > 0);
});

test("Liquidation Hunter trades reach the Alpaca copy only through the paper mirror", () => {
  // Its files call no trading host; the only order path stays alpaca.ts (paper host, PK keys, PA account).
  for (const f of ["../src/liqhunter.ts", "../src/liqlive.ts", "../src/liqfeeds.ts", "../src/hawkes.ts", "../src/orderbook.ts"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!src.includes("api.alpaca.markets/v2") && !src.includes("paper-api") && !/\/v2\/orders/.test(src), `${f} must not place orders`);
  }
  // The mirror's diff works on the shadow accounts just like on the regular ones.
  const cfg = liqCfg("improved");
  const acct = newAccount(cfg, "live", 0);
  const before = snapshotPositions({ [cfg.id]: acct });
  const env: StepEnv = { v: "improved", cfg, acct, theta: 4, model: null, cooldown: {}, version: 1 };
  stepLiq(env, S({ t: 1000, ex: 8, n2: 6, fl2: 0.7, mic: 0.6, imb: 0.4, vol: 120 }));
  const ch = diffPositions(before, { [cfg.id]: acct });
  assert.equal(ch.length, 1);
  assert.equal(ch[0]!.kind, "open");
  assert.equal(ch[0]!.position.symbol, "BTC-USD");
});
