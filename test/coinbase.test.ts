import { test } from "node:test";
import assert from "node:assert/strict";
import { coinbaseCandles, resetCoinbaseCache } from "../src/data.ts";

function fakeCoinbase(opts: { fail429First?: boolean } = {}) {
  const calls: string[] = [];
  let failed = false;
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url.search);
    if (opts.fail429First && !failed) {
      failed = true;
      return new Response("slow down", { status: 429 });
    }
    const g = Number(url.searchParams.get("granularity"));
    const s = Date.parse(url.searchParams.get("start")!) / 1000;
    const e = Date.parse(url.searchParams.get("end")!) / 1000;
    const rows: number[][] = [];
    for (let t = Math.ceil(s / g) * g; t < e; t += g) rows.unshift([t, 99, 101, 100, 100.5, 10]);
    return new Response(JSON.stringify(rows), { status: 200 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

test("coinbase: second check only fetches the newest bars, shared across callers", async () => {
  resetCoinbaseCache();
  const f = fakeCoinbase();
  try {
    const to = Math.floor(Date.now() / 60_000) * 60_000;
    const from = to - 3 * 86_400_000;
    const a = await coinbaseCandles("BTC-USD", 60, from, to);
    const first = f.calls.length;
    assert.equal(first, Math.ceil((3 * 1440) / 300));
    assert.equal(a.length, 3 * 1440);
    const b = await coinbaseCandles("BTC-USD", 60, from + 60_000, to + 60_000);
    assert.equal(f.calls.length, first + 1, "one small request for the new minute");
    assert.equal(b.length, 3 * 1440);
    const c = await coinbaseCandles("BTC-USD", 60, from, to);
    assert.equal(f.calls.length, first + 1, "an older window inside the cache needs no request");
    assert.equal(c.length, 3 * 1440);
  } finally {
    f.restore();
  }
});

test("coinbase: a 429 waits and retries instead of failing the check", async () => {
  resetCoinbaseCache();
  const f = fakeCoinbase({ fail429First: true });
  try {
    const to = Math.floor(Date.now() / 60_000) * 60_000;
    const bars = await coinbaseCandles("ETH-USD", 60, to - 60 * 60_000, to);
    assert.equal(bars.length, 60);
    assert.equal(f.calls.length, 2);
  } finally {
    f.restore();
  }
});
