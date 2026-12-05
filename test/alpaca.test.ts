import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { alpacaKeys, alpacaSymbol, diffPositions, snapshotPositions, slippage, syncAlpaca, PAPER_HOST, emptyAlpaca } from "../src/alpaca.ts";
import { pickMovers, cleanSymbol, scanUniverse } from "../src/movers.ts";
import type { AccountState, BotState, Position } from "../src/types.ts";

const env = (m: Record<string, string>) => (n: string) => m[n];

test("only Alpaca's paper host is ever called for trading", () => {
  assert.equal(PAPER_HOST, "https://paper-api.alpaca.markets");
  const src = readFileSync(new URL("../src/alpaca.ts", import.meta.url), "utf8");
  assert.ok(!/https:\/\/api\.alpaca\.markets/.test(src), "live trading host must not appear");
  for (const f of ["../src/movers.ts", "../src/core.ts", "../netlify/functions/work.mts", "../src/bot.ts"]) {
    const s = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!s.includes("api.alpaca.markets/v2"), `${f} must not call an Alpaca trading endpoint`);
  }
});

test("keys: missing keys do nothing, non-paper keys are refused", () => {
  assert.equal(alpacaKeys(env({})).ok, false);
  const live = alpacaKeys(env({ ALPACA_PAPER_KEY_ID: "AKLIVE123", ALPACA_PAPER_SECRET_KEY: "x" }));
  assert.equal(live.ok, false);
  assert.match((live as { why: string }).why, /Refused/);
  assert.equal(alpacaKeys(env({ ALPACA_PAPER_KEY_ID: "PKTEST123", ALPACA_PAPER_SECRET_KEY: "x" })).ok, true);
});

test("symbols map to Alpaca's format", () => {
  assert.equal(alpacaSymbol({ symbol: "BTC-USD", market: "crypto" }), "BTC/USD");
  assert.equal(alpacaSymbol({ symbol: "TSLA", market: "stock" }), "TSLA");
});

function pos(id: string, symbol: string, qty: number, market: Position["market"] = "crypto"): Position {
  return { id, symbol, market, side: "long", qty, entryPrice: 10, entryTime: 0, stop: 9, target: 12, initialRisk: 1, entryReason: "", entryReadings: {}, feesPaid: 0, borrowPaid: 0, lastBorrowAccrual: 0, breakevenArmed: false, bestPrice: 10, worstPrice: 10 };
}
function acct(positions: Position[]): AccountState {
  return { positions, lastPrices: { "BTC-USD": 11 }, trades: [] } as unknown as AccountState;
}

test("diff finds opens, partial sells and closes", () => {
  const before = snapshotPositions({ a: acct([pos("1", "BTC-USD", 2), pos("2", "BTC-USD", 1)]) });
  const after = { a: acct([pos("1", "BTC-USD", 1), pos("3", "BTC-USD", 0.5)]) };
  const ch = diffPositions(before, after);
  const kinds = ch.map((c) => `${c.kind}:${c.position.id}`).sort();
  assert.deepEqual(kinds, ["close:2", "open:3", "reduce:1"]);
  assert.equal(ch.find((c) => c.kind === "reduce")!.fraction, 0.5);
});

test("sync without keys sends nothing and says so", async () => {
  const state = { live: { a: acct([pos("1", "BTC-USD", 1)]) } } as unknown as BotState;
  let called = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => { called++; throw new Error("no"); }) as typeof fetch;
  try {
    await syncAlpaca(state, {}, Date.now(), env({}));
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(called, 0);
  assert.equal(state.alpaca!.connected, false);
});

test("sync refuses a non-paper account and places no order", async () => {
  const state = { live: { a: acct([pos("1", "BTC-USD", 1)]) } } as unknown as BotState;
  const urls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    urls.push(`${init?.method ?? "GET"} ${String(u)}`);
    return new Response(JSON.stringify({ account_number: "123LIVE", equity: "1", cash: "1", buying_power: "1", status: "ACTIVE" }), { status: 200 });
  }) as typeof fetch;
  try {
    await syncAlpaca(state, {}, Date.now(), env({ ALPACA_PAPER_KEY_ID: "PKX", ALPACA_PAPER_SECRET_KEY: "s" }));
  } finally {
    globalThis.fetch = orig;
  }
  assert.deepEqual(urls, ["GET https://paper-api.alpaca.markets/v2/account"]);
  assert.match(state.alpaca!.note, /Refused/);
});

test("sync copies a new crypto buy to the paper account", async () => {
  const state = { live: { "crypto-fast": acct([pos("9", "BTC-USD", 1)]) }, alpaca: emptyAlpaca() } as unknown as BotState;
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url: String(u), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (String(u).endsWith("/v2/account")) return new Response(JSON.stringify({ account_number: "PA123456", equity: "500", cash: "500", buying_power: "500", status: "ACTIVE" }));
    return new Response(JSON.stringify({ id: "o1", client_order_id: "c", status: "accepted", filled_qty: "0", filled_avg_price: null }));
  }) as typeof fetch;
  try {
    await syncAlpaca(state, {}, Date.now(), env({ ALPACA_PAPER_KEY_ID: "PKX", ALPACA_PAPER_SECRET_KEY: "s" }));
  } finally {
    globalThis.fetch = orig;
  }
  const order = calls.find((c) => c.method === "POST")!;
  assert.ok(order.url.startsWith("https://paper-api.alpaca.markets/v2/orders"));
  assert.equal(order.body!.symbol, "BTC/USD");
  assert.equal(order.body!.side, "buy");
  assert.equal(order.body!.notional, "11.00");
  assert.ok(calls.every((c) => c.url.startsWith("https://paper-api.alpaca.markets/")));
  assert.equal(state.alpaca!.orders.length, 1);
  assert.equal(slippage(state.alpaca).n, 0);
});

test("movers: clean tickers, skip penny stocks, biggest moves first", () => {
  assert.equal(cleanSymbol("BRK.B"), null);
  assert.equal(cleanSymbol("^GSPC"), null);
  assert.equal(cleanSymbol("tsla"), "TSLA");
  const out = pickMovers([
    { symbol: "AAA", price: 1.5, changePct: 50, volume: 9e6, list: "gainer" },
    { symbol: "BBB", price: 20, changePct: 8, volume: 2e6, list: "gainer" },
    { symbol: "CCC", price: 30, changePct: -15, volume: 3e6, list: "loser" },
    { symbol: "BBB", price: 20, changePct: 8, volume: 2e6, list: "active" },
    { symbol: "DDD", price: 50, changePct: 1, volume: 9e7, list: "active" },
  ]);
  assert.deepEqual(out.map((m) => m.symbol), ["CCC", "BBB", "DDD"]);
});

test("scan universe keeps the fixed list, adds movers and anything still held", () => {
  const state = { movers: { at: 0, source: "x", notes: [], movers: [{ symbol: "XYZ", price: 5, changePct: 9, volume: 1e6, list: "gainer" }, { symbol: "TSLA", price: 1, changePct: 1, volume: 1, list: "active" }] } } as unknown as BotState;
  assert.deepEqual(scanUniverse(["TSLA", "NVDA"], state, ["OLD"]), ["TSLA", "NVDA", "XYZ", "OLD"]);
});
