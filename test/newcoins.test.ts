import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyState, normalize } from "../src/store.ts";
import { DEX_API, emptyBook, fillPrice, ncEquity, ncRiskRows, roundTripCost, runGates, stepNewCoins, type DexPair } from "../src/newcoins.ts";

const NOW = Date.parse("2026-12-05T18:00:00Z");
const H = 3_600_000;

function pair(o: Partial<DexPair> & { sym: string; addr: string; liq?: number; v5?: number; tx5?: number; m5?: number; h1?: number; age?: number; b1?: number; s1?: number; price?: number; chain?: string }): DexPair {
  return {
    chainId: o.chain ?? "solana",
    pairAddress: `pair-${o.addr}`,
    url: `https://dexscreener.com/solana/pair-${o.addr}`,
    baseToken: { address: o.addr, symbol: o.sym },
    priceUsd: String(o.price ?? 0.001),
    txns: { m5: { buys: Math.ceil((o.tx5 ?? 40) / 2), sells: Math.floor((o.tx5 ?? 40) / 2) }, h1: { buys: o.b1 ?? 200, sells: o.s1 ?? 150 } },
    volume: { m5: o.v5 ?? 8_000, h1: 60_000, h24: 400_000 },
    priceChange: { m5: o.m5 ?? 3, h1: o.h1 ?? 20 },
    liquidity: { usd: o.liq ?? 80_000 },
    pairCreatedAt: NOW - (o.age ?? 10) * H,
  };
}

const good = pair({ sym: "GOOD", addr: "g1" });
const pile: DexPair[] = [
  good,
  pair({ sym: "THIN", addr: "t1", liq: 5_000 }),
  pair({ sym: "QUIET", addr: "q1", v5: 500 }),
  pair({ sym: "WHALE", addr: "w1", v5: 60_000, tx5: 16, liq: 100_000 }),
  pair({ sym: "BUNDLE", addr: "b1", b1: 300, s1: 10 }),
  pair({ sym: "DUMP", addr: "d1", h1: -12 }),
  pair({ sym: "OLD", addr: "o1", age: 400 }),
  pair({ sym: "GAS", addr: "e1", chain: "ethereum" }),
];

test("gates kill each bad coin at the right agent with a reason, and pick the survivor", () => {
  const f = runGates(pile, emptyBook(), NOW) as ReturnType<typeof runGates> & { pickPair?: DexPair };
  const killedAt = (s: string) => f.candidates.find((c) => c.symbol === s)!.stage;
  assert.equal(f.scanned, 8);
  assert.equal(killedAt("OLD"), "scan");
  assert.equal(killedAt("THIN"), "liquidity");
  assert.equal(killedAt("QUIET"), "volume");
  assert.equal(killedAt("WHALE"), "holders");
  assert.equal(killedAt("BUNDLE"), "holders");
  assert.equal(killedAt("GAS"), "fees");
  assert.equal(killedAt("DUMP"), "trend");
  assert.deepEqual(f.survivors, ["GOOD"]);
  assert.equal(f.bought, "GOOD");
  // The pile only shrinks, and each gate's numbers add up.
  for (const g of f.gates) assert.equal(g.in, g.passed + g.killed);
  for (let i = 1; i < f.gates.length; i++) assert.equal(f.gates[i]!.in, f.gates[i - 1]!.passed);
  assert.ok(f.gates.find((g) => g.id === "smart")!.limit!.includes("Not checkable"));
  assert.ok(f.gates.find((g) => g.id === "liquidity")!.limit!.includes("locked"));
});

test("fills: bigger pieces move a shallow pool more; the round trip counts fees, impact and network", () => {
  const small = fillPrice(1, 10, 100_000, "buy");
  const big = fillPrice(1, 10_000, 100_000, "buy");
  assert.ok(big.impactPct > small.impactPct);
  assert.ok(fillPrice(1, 10, 100_000, "sell").price < 1);
  assert.ok(roundTripCost(6.67, 80_000, "ethereum") > 0.5);
  assert.ok(roundTripCost(6.67, 80_000, "solana") < 0.04);
});

function fetcher(rounds: { price: number; liq: number }[]) {
  let call = 0;
  return async (url: string): Promise<unknown> => {
    if (url.endsWith("/token-profiles/latest/v1")) return [{ chainId: "solana", tokenAddress: "g1" }, { chainId: "solana", tokenAddress: "t1" }];
    if (url.endsWith("/token-boosts/latest/v1")) return [];
    const r = rounds[Math.min(call, rounds.length - 1)]!;
    if (url.startsWith(`${DEX_API}/tokens/v1/solana/`)) {
      call++;
      return [pair({ sym: "GOOD", addr: "g1", price: r.price, liq: r.liq }), pair({ sym: "THIN", addr: "t1", liq: 5_000 })];
    }
    if (url.startsWith(`${DEX_API}/latest/dex/pairs/solana/`)) return { pairs: [pair({ sym: "GOOD", addr: "g1", price: r.price, liq: r.liq })] };
    throw new Error("unexpected " + url);
  };
}

test("buys in pieces, sells a ladder, then trails, all in its own $100 book", async () => {
  const state = normalize(emptyState(NOW), NOW);
  const get = fetcher([
    { price: 1, liq: 80_000 }, // check 1: gates pass, piece 1
    { price: 1.05, liq: 80_000 }, // check 2: still above entry, piece 2 (held, so no new buy)
    { price: 1.3, liq: 80_000 }, // check 3: +25% rung
    { price: 1.6, liq: 80_000 }, // check 4: +50% rung
    { price: 1.2, liq: 80_000 }, // check 5: trailing stop under 1.6*0.8 = 1.28
  ]);
  for (let i = 0; i < 5; i++) await stepNewCoins(state, NOW + i * 15 * 60_000, get);
  const b = state.newcoins!;
  assert.equal(b.positions.length, 0);
  assert.equal(b.trades.length, 1);
  const t = b.trades[0]!;
  assert.equal(t.pieces, 2);
  assert.ok(t.netPnl > 0, `net ${t.netPnl}`);
  assert.match(t.reason, /Trailing stop/);
  assert.ok(Math.abs(ncEquity(b) - (100 + t.netPnl)) < 1e-3);
  assert.ok((state.activity ?? []).some((e) => e.account === "New coins" && e.kind === "partial"), JSON.stringify((state.activity ?? []).map((e) => e.title)));
  assert.equal(b.funnel!.gates.length, 8);
});

test("rug guard sells at once when the pool's liquidity is pulled", async () => {
  const state = normalize(emptyState(NOW), NOW);
  const get = fetcher([{ price: 1, liq: 80_000 }, { price: 0.9, liq: 20_000 }]);
  await stepNewCoins(state, NOW, get);
  assert.equal(state.newcoins!.positions.length, 1);
  assert.equal(ncRiskRows(state.newcoins).length, 1);
  await stepNewCoins(state, NOW + 15 * 60_000, get);
  assert.equal(state.newcoins!.positions.length, 0);
  assert.match(state.newcoins!.trades[0]!.reason, /Rug guard/);
  assert.ok(state.newcoins!.trades[0]!.netPnl < 0);
});

test("a dead feed is noted, not fatal", async () => {
  const state = normalize(emptyState(NOW), NOW);
  await stepNewCoins(state, NOW, async () => {
    throw new Error("HTTP 429");
  });
  assert.equal(state.newcoins!.funnel!.scanned, 0);
  assert.ok(state.newcoins!.funnel!.notes.some((n) => n.includes("429")));
});
